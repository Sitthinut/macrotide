import "server-only";
import { keyByFund } from "@/lib/db/queries/fund-positions";
import { navTickerKey } from "@/lib/db/queries/nav-tickers";
import { listFundQuotes } from "@/lib/db/queries/quotes";
import { foldableEvents } from "@/lib/db/queries/resolve-derived-units";
import type { Transaction } from "@/lib/db/queries/transactions";
import { inferHoldingCurrency } from "@/lib/market/currency";
import { buildFxConverter } from "@/lib/market/fx";
import { parseRetiredClassTicker, quoteCacheKey } from "@/lib/market/sources";
import { type ContributionSummary, summarizeContributions } from "./contributions";
import { cashAccountKey } from "./earmarks";
import {
  customAssetPrice,
  type EstimatedPrice,
  isLaterRecordedPrice,
  retiredFallbackPrice,
} from "./estimated-price";
import { addDays } from "./fund-windows";
import {
  type BasisPoint,
  type BucketPosition,
  type CostBasisMethod,
  type LedgerTxn,
  type PositionState,
  type RealizedEvent,
  reduceLots,
  type TxnKind,
} from "./lots";
import { ADD_COST_NOTE } from "./return-view";
import { foldSettlementCash, salesTakenInElsewhere } from "./settlement-cash";
import { isTxnKind } from "./txn-import";
import { type CashFlow, cashAccountFlows, txnsToCashFlows, xirr } from "./xirr";

// Server-side orchestrator for the Activity ledger's analytics.
//
// This is the ONLY place the two-DB join happens: transactions come from app.db
// (passed in by the route), the terminal market value is priced from market.db
// (fund_quotes) and FX-converted into THB at today's rate. The pure helpers
// (reduceLots / xirr / summarizeContributions) stay DB- and network-free — they
// receive fully assembled data. Keep that boundary: never read a DB inside a
// pure helper.

export interface TransactionAnalytics {
  method: CostBasisMethod;
  realized: RealizedEvent[];
  realizedTotal: number;
  incomeTotal: number;
  expenseTotal: number;
  positions: PositionState[];
  basisTimeline: BasisPoint[];
  contributions: ContributionSummary;
  /**
   * Σ remaining cost basis of still-held units in THB — the capital actually
   * still invested. Deducts the COST of sold units (via the lots fold), not
   * their proceeds, so it never double-counts realized gain (that's `realizedTotal`)
   * and can't go negative. Uncosted held units (cost_unknown) contribute 0; a fund
   * whose cost is known in only some portfolios contributes the known part.
   */
  costBasisTotal: number;
  /** Current market value of still-held units in THB, or null if unpriced. */
  marketValue: number | null;
  /**
   * Money-weighted (annualized) return as a decimal, or null when undefined. Leaves out
   * the funds in `noCostFunds`, both their value and their flows.
   */
  irr: number | null;
  /** Why IRR is null, for the UI empty state (null when irr is present). */
  irrUnavailable: string | null;
  /** Codes of the funds `irr` leaves out because their cost was never given. */
  noCostFunds: string[];
  /** Currencies whose FX rate couldn't be resolved (terminal value degraded). */
  missingFx: string[];
  /**
   * Held positions valued at an ESTIMATED price because their own NAV isn't
   * cached yet: a class whose code a different fund took, valued at its last
   * price recorded in the ledger, else its average cost. Empty when every
   * position has a real NAV. For a UI to flag; `marketValue` already includes them.
   */
  estimatedPrices: EstimatedPrice[];
}

// Day this analytics snapshot is "as of" (the terminal cash-flow date).
export interface AnalyticsOptions {
  method?: CostBasisMethod;
  /** ISO date for the terminal value; defaults handled by the caller (route). */
  asOf: string;
  /**
   * Contribution mode (D4b, #149). `true` (default, mode A): uninvested cash counts —
   * deposits/Set-balance raises are contributions and the cash value is in the return
   * terminal, so idle cash honestly drags the return. `false` (mode B, sidecar): cash is
   * excluded from the RETURN (no cash contribution flows, cash value out of the terminal)
   * while net worth (`marketValue`) still includes it. A user preference; caller passes it.
   */
  countUninvestedCash?: boolean;
  /**
   * Cash accounts marked `reserved`, by `cashAccountKey` (portfolio + name) — ALWAYS excluded from the return (their
   * contributions and terminal value), regardless of the mode, while still counted in net
   * worth (`marketValue`). The caller builds these with `reservedAccountKeys`.
   */
  reservedAccounts?: ReadonlySet<string>;
}

const MIN_IRR_DAYS = 28; // annualized XIRR over < ~1 month is meaningless

// Latest positive market_price per `keyOf` (latest trade date, then latest entry), straight
// from the ledger: a Balance's current-price field, or a trade's execution price.
function latestMarketPriceBy(
  rows: readonly Transaction[],
  keyOf: (r: Transaction) => string,
): Map<string, number> {
  const best = new Map<string, { tradeDate: string; id: number; price: number }>();
  for (const r of rows) {
    const price = r.marketPrice;
    if (price == null || price <= 0) continue;
    const cur = best.get(keyOf(r));
    if (!cur || isLaterRecordedPrice(r, cur))
      best.set(keyOf(r), { tradeDate: r.tradeDate, id: r.id, price });
  }
  const out = new Map<string, number>();
  for (const [key, v] of best) out.set(key, v.price);
  return out;
}

export async function computeTransactionAnalytics(
  ledger: readonly Transaction[],
  opts: AnalyticsOptions,
): Promise<TransactionAnalytics> {
  // Each row keyed by its fund (ADR 0007): its ticker is the ticker its fund is priced
  // under, so two funds that carried one code fold apart. A fund whose code another
  // fund has taken gets its code back (`codeOf`) in the result.
  const rows = keyByFund(ledger);
  const codes = new Map<string, string>();
  for (const r of rows)
    if (r.fundRead && parseRetiredClassTicker(r.ticker))
      codes.set(r.ticker, r.fundRead.recordedTicker);
  const codeOf = <T extends { ticker: string }>(x: T): T => ({
    ...x,
    ticker: codes.get(x.ticker) ?? x.ticker,
  });
  const method = opts.method ?? "average";
  // Facts-only ledger: derive the missing unit count (value-only Balances +
  // amount-only trades) from NAV(date) at read, so realized gains / IRR /
  // value-over-time always reflect the latest NAV — never a unit count frozen at
  // save (ADR 0004). An anchor still unpriceable is dropped (not folded as zero) so
  // it can't wipe a position — foldableEvents matches the holdings projection.
  const txns = foldableEvents(rows).map(toLedgerTxn);
  const countUninvestedCash = opts.countUninvestedCash ?? true;
  const reservedAccounts = opts.reservedAccounts;

  const lots = reduceLots(txns, method);
  const contributions = summarizeContributions(txns, {
    countUninvestedCash,
    excludeAccounts: reservedAccounts,
  });

  // Reserved accounts are always dropped; mode B drops the rest too.
  const cashFlows: CashFlow[] = countUninvestedCash ? cashAccountFlows(txns, reservedAccounts) : [];

  // Price still-held positions → THB, to form the terminal cash flow.
  // Each portfolio's position is priced on its own (two portfolios can give one name
  // a different source, currency or recorded price), so the totals are the sum of the
  // single-portfolio views.
  const held = lots.positionsByBucket.filter((p) => p.units > 0);
  const costBasisTotal = held.reduce((s, p) => s + (p.costBasis ?? 0), 0);
  const keyOf = (x: { bucketId: string; ticker: string }) => navTickerKey(x.bucketId, x.ticker);
  const sourceByKey = new Map<string, string>();
  const cashCurrencyByKey = new Map<string, string>();
  for (const r of rows) {
    sourceByKey.set(keyOf(r), r.quoteSource);
    // A cash account's currency rides on its rows (tradeCurrency); the ticker is
    // the account name, so currency can't be inferred from it.
    if (r.quoteSource === "cash" && r.tradeCurrency) {
      cashCurrencyByKey.set(keyOf(r), r.tradeCurrency);
    }
  }
  const sourceOf = (p: BucketPosition): string => sourceByKey.get(keyOf(p)) ?? "market";
  const currencyOf = (p: BucketPosition): string =>
    inferHoldingCurrency(sourceOf(p), p.ticker, cashCurrencyByKey.get(keyOf(p)));

  let marketValue: number | null = null;
  let irr: number | null = null;
  let irrUnavailable: string | null = null;
  const { noCostFunds, hasKnownCost } = lots.costCoverage;
  const nothingToMeasure = noCostFunds.length > 0 && !hasKnownCost;
  const missingFx: string[] = [];
  const estimatedPrices: EstimatedPrice[] = [];

  if (held.length === 0) {
    // Fully exited — no synthetic terminal flow needed; IRR rests on real flows
    // (incl. any cash deposits/withdrawals that netted the position to zero).
    marketValue = 0;
    ({ irr, irrUnavailable } = solveIrr(txns, null, opts.asOf, cashFlows));
  } else {
    const navKeyOf = (source: string, ticker: string) => quoteCacheKey(source, ticker);
    const cacheKeys = held.map((p) => navKeyOf(sourceOf(p), p.ticker));
    const navByKey = new Map<string, number>();
    for (const q of listFundQuotes(cacheKeys)) {
      if (q.nav > 0) navByKey.set(q.ticker, q.nav);
    }
    // A "manual" holding has no live provider — it's priced from the LATEST
    // market_price the user recorded in its own ledger (the current-price field on
    // a Balance, or a trade's execution price), else the latest from another of the
    // user's portfolios. Known funds never use this.
    const ownPrice = latestMarketPriceBy(rows, keyOf);

    const fx = await buildFxConverter(new Set(held.map(currencyOf)), "1mo", [opts.asOf]);
    for (const c of fx.missing) missingFx.push(c);

    let total = 0;
    let cashValue = 0; // THB value of ALL cash positions — dropped from the RETURN terminal in mode B
    let reservedCashValue = 0; // reserved cash — ALWAYS dropped from the return terminal
    let noCostValue = 0; // held at an unknown cost, ALWAYS dropped from the return terminal
    const unpriced = new Set<string>();
    const unpricedInReturn = new Set<string>();
    for (const p of held) {
      const source = sourceOf(p);
      // Cash is priced at 1.0 in its currency; manual uses the latest recorded
      // price; everything else uses the cached NAV.
      let nav =
        source === "cash"
          ? 1
          : source === "manual"
            ? (customAssetPrice(rows, p) ?? undefined)
            : navByKey.get(navKeyOf(source, p.ticker));
      // A class whose code a different fund took keeps its own NAV under its anchor
      // key, but until that series is fetched it may have none. Value it at its last
      // recorded price, then its average cost, and say so in `estimatedPrices`; with
      // neither it is unpriced like any other position, never silently dropped.
      if (nav === undefined && parseRetiredClassTicker(p.ticker)) {
        const fallback = retiredFallbackPrice(ownPrice.get(keyOf(p)), p.costBasis, p.units);
        if (fallback) {
          nav = fallback.price;
          const { basis } = fallback;
          if (!estimatedPrices.some((e) => e.ticker === p.ticker && e.basis === basis))
            estimatedPrices.push({ ticker: p.ticker, basis });
        }
      }
      const rate = fx.rateOn(currencyOf(p), opts.asOf);
      if (nav === undefined || rate === null) {
        unpriced.add(p.ticker);
        if (p.costBasis !== null) unpricedInReturn.add(p.ticker);
        continue;
      }
      const thb = p.units * nav * rate;
      total += thb;
      if (p.costBasis === null) {
        noCostValue += thb;
      } else if (source === "cash") {
        cashValue += thb;
        if (reservedAccounts?.has(cashAccountKey(p.bucketId, p.ticker))) reservedCashValue += thb;
      }
    }

    // Net worth always includes cash and the funds with no cost. A missing price must
    // NOT masquerade as a zero value (that would read as a total loss), so refuse to
    // compute rather than mislead.
    marketValue = unpriced.size > 0 ? null : total;
    if (unpricedInReturn.size > 0) {
      irrUnavailable =
        unpricedInReturn.size === 1
          ? "Waiting on a current price for 1 holding."
          : `Waiting on current prices for ${unpricedInReturn.size} holdings.`;
    } else {
      // The RETURN terminal drops reserved cash and funds with no cost always, and the
      // rest of the cash too in mode B (sidecar).
      const returnTerminal =
        total - noCostValue - (countUninvestedCash ? reservedCashValue : cashValue);
      ({ irr, irrUnavailable } = solveIrr(
        txns,
        { date: opts.asOf, amount: returnTerminal },
        opts.asOf,
        cashFlows,
      ));
    }
  }

  // Cash alone has no return worth stating, so without one fund of known cost there is none.
  if (nothingToMeasure) {
    irr = null;
    irrUnavailable = `${ADD_COST_NOTE}.`;
  }

  return {
    method,
    realized: lots.realized.map(codeOf),
    realizedTotal: lots.realizedTotal,
    incomeTotal: lots.incomeTotal,
    expenseTotal: lots.expenseTotal,
    positions: lots.positions.map(codeOf),
    basisTimeline: lots.basisTimeline,
    contributions,
    costBasisTotal,
    marketValue,
    irr,
    irrUnavailable,
    noCostFunds: [...new Set(noCostFunds.map((ticker) => codeOf({ ticker }).ticker))],
    missingFx,
    estimatedPrices: estimatedPrices.map(codeOf),
  };
}

/**
 * The day to value a ledger on. Trades carry their user's own date, which east of UTC is a
 * day ahead of the server's for some hours. A trade dated then is already in the holdings,
 * so stopping at the server's day would count the money that paid for it twice.
 */
export function ledgerToday(ledger: readonly { tradeDate: string }[], utcToday: string): string {
  const next = addDays(utcToday, 1);
  return ledger.some((r) => r.tradeDate === next) ? next : utcToday;
}

/**
 * Sale money no holding has yet, in THB, for each portfolio in `ledger` and for all of
 * them together: what the chart carries today, worked out without any prices.
 */
export function saleMoneyWaiting(
  ledger: readonly Transaction[],
  utcToday: string,
): { total: number; byBucket: ReadonlyMap<string, number> } {
  const today = ledgerToday(ledger, utcToday);
  const rows = new Map<string, LedgerTxn[]>();
  for (const r of foldableEvents(keyByFund(ledger))) {
    const list = rows.get(r.bucketId);
    if (list) list.push(toLedgerTxn(r));
    else rows.set(r.bucketId, [toLedgerTxn(r)]);
  }
  const folds = new Map([...rows].map(([id, txns]) => [id, foldSettlementCash(txns, today)]));
  const all = [...folds.values()];
  const waiting = all.reduce((s, f) => s + f.terminalCash, 0);
  const elsewhere = salesTakenInElsewhere(all).reduce((s, f) => s + (f.waiting ? f.amount : 0), 0);
  return {
    total: Math.max(0, waiting - elsewhere),
    byBucket: new Map([...folds].map(([id, f]) => [id, f.terminalCash])),
  };
}

function solveIrr(
  txns: LedgerTxn[],
  terminal: { date: string; amount: number } | null,
  asOf: string,
  cashFlows: CashFlow[],
): { irr: number | null; irrUnavailable: string | null } {
  // Fund flows (buys/sells/dividends) + the cash account flows + the terminal value.
  const flows = [...txnsToCashFlows(txns), ...cashFlows];
  if (terminal) flows.push(terminal);
  if (flows.length < 2)
    return { irr: null, irrUnavailable: "Not enough activity to compute a return yet." };

  // Gate on elapsed history: annualizing a sub-month window explodes the rate.
  const first = flows.reduce((min, f) => (f.date < min ? f.date : min), flows[0].date);
  const days = (Date.parse(asOf) - Date.parse(first)) / 86_400_000;
  if (days < MIN_IRR_DAYS) {
    return { irr: null, irrUnavailable: "Not enough activity to compute a return yet." };
  }

  const rate = xirr(flows);
  if (rate === null) {
    return { irr: null, irrUnavailable: "Not enough activity to compute a return yet." };
  }
  return { irr: rate, irrUnavailable: null };
}

/** Narrow a stored row to the pure-engine shape, defaulting an unknown kind to "buy". */
export function toLedgerTxn(r: Transaction): LedgerTxn {
  const kind: TxnKind = isTxnKind(r.kind) ? r.kind : "buy";
  return {
    id: r.id,
    bucketId: r.bucketId,
    ticker: r.ticker,
    kind,
    tradeDate: r.tradeDate,
    units: r.units,
    // Anchors (opening/snapshot) carry their asserted avg cost here; the engine
    // ignores it for deltas.
    pricePerUnit: r.pricePerUnit,
    amount: r.amount,
    // Cash-fold inputs (#149): FX to value a cash_balance in THB; the reconcile override.
    fxToThb: r.fxToThb,
    reconcile: r.reconcile,
    createdAt: r.createdAt,
  };
}
