import "server-only";
import { and, eq, gte, inArray, lt, sql } from "drizzle-orm";
import { nextTurn } from "@/lib/api/work-turns";
import { BASE_CURRENCY, inferHoldingCurrency } from "@/lib/market/currency";
import { buildFxConverter, fxRatesForHoldings } from "@/lib/market/fx";
import { parseRetiredClassTicker, quoteCacheKey, tickerKey } from "@/lib/market/sources";
import { demoHoldingSeries } from "@/lib/mock/demo-history-read";
import { cashAccountKey } from "@/lib/portfolio/earmarks";
import { customPriceRows } from "@/lib/portfolio/estimated-price";
import {
  type CostCoverage,
  type HeldPosition,
  isBalanceKind,
  type LedgerTxn,
  type PositionCheckpoint,
  type ReturnEntry,
  reduceLots,
} from "@/lib/portfolio/lots";
import {
  type CashPoint,
  foldSettlementCash,
  type SettlementCashResult,
  salesTakenInElsewhere,
} from "@/lib/portfolio/settlement-cash";
import { ledgerToday, toLedgerTxn } from "@/lib/portfolio/transaction-analytics";
import { isAnchorKind } from "@/lib/portfolio/txn-import";
import { getMarketDb, isDemoRequest, type MarketDb } from "../context";
import { fundCatalog, navHistory } from "../schema";
import { listBuckets } from "./buckets";
import { listHoldings } from "./holdings";
import { navTickerKey } from "./nav-tickers";
import { foldableEvents } from "./resolve-derived-units";
import { listTransactionsForBuckets, type Transaction } from "./transactions";

// One range vocabulary + window math app-wide (shared with the market cache).
export type { SeriesRange } from "@/lib/market/providers/types";

import { rangeStartDate, type SeriesRange } from "@/lib/market/providers/types";

export interface SeriesPoint {
  /** ISO YYYY-MM-DD */
  date: string;
  value: number;
}

/**
 * The cash slices needed to recompute the return for either contribution mode,
 * each a step series aligned to the scope's plotted dates.
 */
export interface CashDecomp {
  /** THB value of ALL cash (held cash accounts + in-transit settlement cash) per date. */
  cashValue: SeriesPoint[];
  /**
   * THB value of HELD cash accounts only per date — excludes in-transit settlement
   * cash (a fund switch's proceeds mid-flight). This is the slice "Funds only" removes:
   * idle cash drag comes out, but a sell→buy switch's pending proceeds stay invested,
   * so a routine rebalance draws no phantom dip in the return view. (`cashValue` keeps
   * the in-transit float for the Mix composition, where it really is cash.)
   */
  heldCashValue: SeriesPoint[];
  /** THB value of RESERVED held cash per date (always excluded from the return). */
  reservedCashValue: SeriesPoint[];
  /** Cumulative money into ALL cash accounts per date, sales that landed in them included. */
  cashContrib: SeriesPoint[];
  /** The same for RESERVED cash accounts only. */
  reservedCashContrib: SeriesPoint[];
}

export interface PortfolioSeriesResult {
  aggregate: SeriesPoint[];
  perBucket: Record<string, SeriesPoint[]>;
  /**
   * Cumulative EXTERNAL money in the book (inflows minus expired/withdrawn
   * proceeds) on the same dates as `aggregate` — the chart's contribution
   * line. Derived from the settlement-cash fold, NOT from
   * `reduceLots().netInvested`: that subtracts sale PROCEEDS (the right sign
   * convention for XIRR) and so would phantom-swing on every fund switch. A Balance
   * adds its increase in cost; a fund with no known cost is left out, so measure a
   * gain against `aggregate` less `noCostValue`.
   */
  netInvested: SeriesPoint[];
  netInvestedByBucket: Record<string, SeriesPoint[]>;
  /**
   * Contribution line for the TIME-WEIGHTED return, over every fund in `aggregate`.
   * Only its day-to-day changes mean anything. Like `netInvested`, except that what
   * enters or leaves counts at MARKET value: a walked-away (expired) sell lot at its
   * full proceeds, and a Balance at the value that day of the units it adds. A return
   * over time needs no cost, so funds without one are in it. Feeds `twrSeries` /
   * `periodTwr`. See settlement-cash `returnFlows`.
   */
  netInvestedForReturn: SeriesPoint[];
  netInvestedForReturnByBucket: Record<string, SeriesPoint[]>;
  /**
   * THB value of the positions in `aggregate` whose cost is unknown, per date. The
   * money-weighted views take it out; the balance and the time-weighted return don't.
   */
  noCostValue: SeriesPoint[];
  noCostValueByBucket: Record<string, SeriesPoint[]>;
  /** Which funds the money-weighted views cover, over the whole ledger. */
  costCoverage: CostCoverage;
  costCoverageByBucket: Record<string, CostCoverage>;
  /**
   * In-transit settlement cash included in `aggregate` per date (sell proceeds
   * not yet reinvested, within the settlement window). Lets the UI disclose
   * "incl. ฿X cash in transit" instead of baking it in silently.
   */
  cash: SeriesPoint[];
  /**
   * Cash decomposition for the contribution-mode pill (#149). Lets the client
   * compute the "Funds only" vs "Incl. cash" return WITHOUT a refetch: it
   * subtracts the right cash slice from the value + contribution lines. Reserved
   * cash is ALWAYS out of the return (both modes); the rest of the cash is out
   * only in "Funds only" (mode B). The hero BALANCE stays full net worth — this
   * only adjusts the return view. Aligned to `aggregate`'s dates.
   */
  cashDecomp: CashDecomp;
  cashDecompByBucket: Record<string, CashDecomp>;
  /** ISO timestamp of the most recent plotted date. */
  asOf: string | null;
  /**
   * The book's first transaction date (inception) — independent of the requested
   * window, so the client can tell total history length (e.g. to hide a 5Y range
   * that would just duplicate "All" on a younger book). Null when empty.
   */
  historyStart: string | null;
  /**
   * Currencies whose USD/THB (or cross) rate could not be resolved, so those
   * holdings were dropped from the totals this run. Empty = everything
   * converted cleanly. The UI surfaces this so a cold FX cache doesn't silently
   * undercount a mixed-currency book.
   */
  missingFx: string[];
  /**
   * True if any held holding is a fund whose `fund_catalog.distributionPolicy`
   * is "dividend" — i.e. it pays distributions out rather than accumulating
   * them. The balance line is price return (units × NAV) and never reinvests
   * those payouts, so when this is set the user's real total return is higher
   * than the line shown. Drives the performance-vs-index disclaimer copy.
   * Only `thai_mutual_fund` holdings can match the catalog (joined app-side on
   * the bare ticker = `fund_catalog.abbr_name`); non-Thai holdings never match
   * and correctly don't trigger it.
   */
  hasDistributingHolding: boolean;
  /** The portfolios that hold such a fund now. */
  distributingBuckets: string[];
  /**
   * Latest plotted date on which some position was valued from the ledger's own
   * trade-implied prices (or carried at cost) rather than a cached NAV — i.e.
   * history up to here is partly estimated. Null = every point is cache-priced.
   * Drives the chart's disclosure caption.
   */
  estimatedThrough: string | null;
  /** The same for each portfolio on its own. */
  estimatedThroughByBucket: Record<string, string | null>;
  /**
   * Tickers that had held-but-unpriceable dates with no cost basis to carry —
   * those positions contributed nothing on those dates. Rare (a derived-units
   * row with no NAV anywhere); surfaced rather than silently dropped.
   */
  unpriced: string[];
  /**
   * Today's rate into baht for each held foreign currency ("1 USD, in THB"); THB
   * omitted. The client's holdings snapshot values foreign holdings with it, at
   * the same rate the server-side readers use. Absent for an empty book.
   */
  fxRates?: Record<string, number>;
}

const EMPTY_CASH_DECOMP: CashDecomp = {
  cashValue: [],
  heldCashValue: [],
  reservedCashValue: [],
  cashContrib: [],
  reservedCashContrib: [],
};

const EMPTY_RESULT: Omit<PortfolioSeriesResult, "hasDistributingHolding" | "distributingBuckets"> =
  {
    aggregate: [],
    perBucket: {},
    netInvested: [],
    netInvestedByBucket: {},
    netInvestedForReturn: [],
    netInvestedForReturnByBucket: {},
    noCostValue: [],
    noCostValueByBucket: {},
    costCoverage: { noCostFunds: [], hasKnownCost: false },
    costCoverageByBucket: {},
    cash: [],
    cashDecomp: EMPTY_CASH_DECOMP,
    cashDecompByBucket: {},
    asOf: null,
    historyStart: null,
    missingFx: [],
    estimatedThrough: null,
    estimatedThroughByBucket: {},
    unpriced: [],
  };

const UNIT_EPSILON = 1e-9;

/**
 * Latest date where estimate-priced positions are a MATERIAL share (>2%) of the day's
 * value. Gating by share (not "any position") stops a tiny late-covered holding from
 * captioning the whole chart as estimated, while still flagging the genuine
 * pre-NAV-coverage era when major holdings were trade-priced.
 */
const ESTIMATE_MATERIALITY = 0.02;
function lastEstimated(
  series: readonly SeriesPoint[],
  estimatedByDate: ReadonlyMap<string, number>,
): string | null {
  let last: string | null = null;
  for (const { date, value } of series)
    if (value > 0 && (estimatedByDate.get(date) ?? 0) / value > ESTIMATE_MATERIALITY) last = date;
  return last;
}

/**
 * Demo-mode replacement for the market.db `nav_history` read. Builds the same
 * `{ ticker (cache key), date, nav }` rows the DB would, but from the committed
 * fixture: fixture points are the holding's per-unit NAV in THB, same shape as
 * a market.db row. Holdings with no fixture series (unmapped) are simply
 * omitted — graceful degradation, identical to a market.db cache miss.
 */
function demoNavRows(
  allHoldings: { quoteSource: string; ticker: string }[],
  since: string,
): { ticker: string; date: string; nav: number }[] {
  const seen = new Set<string>();
  const rows: { ticker: string; date: string; nav: number }[] = [];
  for (const h of allHoldings) {
    const key = quoteCacheKey(h.quoteSource, h.ticker);
    if (seen.has(key)) continue;
    seen.add(key);
    // demoHoldingSeries supplies the in-window points plus a carry-in dated to
    // `since`, so every holding has a value on the window's first date.
    const series = demoHoldingSeries(key, since);
    if (!series) continue;
    for (const p of series) rows.push({ ticker: key, date: p.date, nav: p.value });
  }
  return rows.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
}

/**
 * Owner-mode nav_history read with CARRY-IN. Returns the in-window rows
 * (`date >= since`) PLUS, for each cache key that has NO row exactly on `since`,
 * its most recent pre-window nav re-dated to `since`. That seeds the forward-fill
 * so the window's FIRST date is never partial (e.g. a window that opens on a
 * weekend/holiday still shows every holding). The carry-in date is `since`
 * itself, so it never widens the plotted timeline before the window start.
 */
function marketNavRows(
  marketDb: MarketDb,
  cacheKeys: string[],
  since: string,
): { ticker: string; date: string; nav: number }[] {
  const inWindow = marketDb
    .select({ ticker: navHistory.ticker, date: navHistory.date, nav: navHistory.nav })
    .from(navHistory)
    .where(and(inArray(navHistory.ticker, cacheKeys), gte(navHistory.date, since)))
    .orderBy(navHistory.date)
    .all();

  // Latest pre-window nav per cache key: group by ticker, take max(date) < since,
  // then the nav on that row. One grouped query, not a per-key scan. Relies on
  // SQLite's documented "bare column" rule: with max(date) in the SELECT, the
  // bare `nav` column comes from the row holding that max date.
  const carryIn = marketDb
    .select({
      ticker: navHistory.ticker,
      date: sql<string>`max(${navHistory.date})`.as("d"),
      nav: navHistory.nav,
    })
    .from(navHistory)
    .where(and(inArray(navHistory.ticker, cacheKeys), lt(navHistory.date, since)))
    .groupBy(navHistory.ticker)
    .all();

  // Only carry in keys that lack an exact `since` row, re-dating the carry to
  // `since` so it seeds the fill without adding a pre-window date.
  const hasSinceRow = new Set(inWindow.filter((r) => r.date === since).map((r) => r.ticker));
  const rows = [...inWindow];
  for (const c of carryIn) {
    if (!hasSinceRow.has(c.ticker)) rows.push({ ticker: c.ticker, date: since, nav: c.nav });
  }
  return rows.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
}

/**
 * True if any of the given holding tickers is a catalog fund with a "dividend"
 * distribution policy. The user-visible ticker is the fund's `abbr_name` in
 * `fund_catalog` (same bare-ticker mapping the fund-detail route uses), so we
 * match held tickers against `abbr_name` and keep those whose row pays dividends
 * out, as `tickerKey`s. One indexed query over the held tickers; works in demo mode
 * too since the catalog lives in the shared market.db.
 */
function distributingFunds(marketDb: MarketDb, tickers: string[]): Set<string> {
  if (tickers.length === 0) return new Set();
  // Case-fold (#235): held tickers are stored in catalog case but the catalog has
  // lowercase-coded funds (the ttb family), so compare upper() on both sides.
  const keys = tickers.map((t) => tickerKey(t));
  const rows = marketDb
    .select({ ticker: fundCatalog.abbrName })
    .from(fundCatalog)
    .where(
      and(
        inArray(sql`upper(${fundCatalog.abbrName})`, keys),
        eq(fundCatalog.distributionPolicy, "dividend"),
      ),
    )
    .all();
  return new Set(rows.flatMap((r) => (r.ticker ? [tickerKey(r.ticker)] : [])));
}

/**
 * Real prices the user transacted at, recovered from the ledger itself: a
 * trade's execution price (else |amount| ÷ units), and a Balance's
 * value ÷ units. These honestly price the era BEFORE a fund's cached NAV
 * coverage begins — and funds that never get coverage (e.g. liquidated ones).
 * An anchor's `pricePerUnit` is an avg COST, not a market price — never used.
 * THB-priced keys only: the ledger's money fields are THB, so an implied point
 * for a foreign-currency key would corrupt the per-date FX conversion.
 */
function tradeImpliedPrices(
  events: readonly Transaction[],
  currencyByKey: ReadonlyMap<string, string>,
  // The price key each row's position is valued under, so implied prices join the
  // same series as the cached NAV (a renamed or retired class's NAV lives under
  // another ticker than the ledger's code).
  keyOf: (r: Transaction) => string,
): Map<string, Map<string, number>> {
  const byKey = new Map<string, Map<string, number>>();
  const add = (key: string, date: string, price: number) => {
    const m = byKey.get(key) ?? new Map<string, number>();
    byKey.set(key, m.set(date, price));
  };
  for (const r of events) {
    if (r.units == null || r.units <= 0) continue;
    const key = keyOf(r);
    if (currencyByKey.get(key) !== BASE_CURRENCY) continue;
    let price: number | null = null;
    if (r.kind === "buy" || r.kind === "sell" || r.kind === "reinvest") {
      price =
        r.pricePerUnit && r.pricePerUnit > 0
          ? r.pricePerUnit
          : Math.abs(r.amount) > 0
            ? Math.abs(r.amount) / r.units
            : null;
    } else if (isAnchorKind(r.kind) && r.value != null && r.value > 0) {
      price = r.value / r.units;
    }
    if (price !== null && Number.isFinite(price)) {
      add(key, r.tradeDate, price);
      if (r.quoteSource === "manual") add(anyPortfolioKey(r), r.tradeDate, price);
    }
  }
  // A portfolio with no price of its own borrows the other portfolios'.
  for (const r of events) {
    const borrowed = byKey.get(anyPortfolioKey(r));
    if (r.quoteSource === "manual" && borrowed && !byKey.has(keyOf(r)))
      byKey.set(keyOf(r), new Map(borrowed));
  }
  return byKey;
}

const anyPortfolioKey = (r: Transaction): string => quoteCacheKey(r.quoteSource, r.ticker);

/**
 * The key a portfolio's position is priced under: the NAV cache key, except that a
 * custom asset has no shared feed, so each portfolio prices it from its own ledger
 * (the rule the analytics total follows too).
 */
function priceKey(bucketId: string, quoteSource: string, navTicker: string): string {
  const key = quoteCacheKey(quoteSource, navTicker);
  return quoteSource === "manual" ? `${key}\n${bucketId}` : key;
}

/**
 * Price each custom position from the prices recorded for it, the rule its headline
 * value and analytics total follow (`customPriceRows`). Implied prices keep only the
 * dates before the first recorded one, so the line ends on the current price.
 * `events` are date-ordered, so the later entry wins a date.
 */
function applyCustomPrices(
  byKey: Map<string, Map<string, number>>,
  events: readonly Transaction[],
  positions: Iterable<{ key: string; quoteSource: string; bucketId: string; ticker: string }>,
): void {
  for (const p of positions) {
    if (p.quoteSource !== "manual") continue;
    const recorded = customPriceRows(events, p);
    if (recorded.length === 0) continue;
    const first = recorded[0].tradeDate;
    const implied = [...(byKey.get(p.key) ?? [])].filter(([date]) => date < first);
    byKey.set(
      p.key,
      new Map([
        ...implied,
        ...recorded.map((r): [string, number] => [r.tradeDate, r.marketPrice as number]),
      ]),
    );
  }
}

/**
 * Pointer walker over a date-ascending point list: `at(d)` returns the last
 * point with date ≤ d. Queries MUST come in ascending date order (they do —
 * the axis is sorted); that makes the whole replay O(events + dates).
 */
function stepWalker<T extends { date: string }>(points: readonly T[]): (d: string) => T | null {
  let i = 0;
  let last: T | null = null;
  return (d: string) => {
    while (i < points.length && points[i].date <= d) {
      last = points[i];
      i++;
    }
    return last;
  };
}

/** The running total of date-ascending `flows`, as a `stepWalker`. */
function cumulative(
  flows: readonly { date: string; amount: number }[],
): (d: string) => { date: string; value: number } | null {
  let total = 0;
  return stepWalker(
    flows.map((f) => {
      total += f.amount;
      return { date: f.date, value: total };
    }),
  );
}

/**
 * Forward-fill one key's prices over the shared dates. Pre-window prices fold into
 * the seed value before the first axis date.
 */
function forwardFill(byDate: ReadonlyMap<string, number>, dates: string[]): Map<string, number> {
  const rows = Array.from(byDate.entries())
    .map(([date, nav]) => ({ date, nav }))
    .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  const navAt = stepWalker(rows);
  const out = new Map<string, number>();
  for (const d of dates) {
    const row = navAt(d);
    if (row) out.set(d, row.nav);
  }
  return out;
}

/**
 * Compose per-bucket and aggregate value series by REPLAYING THE LEDGER, plus a
 * contribution (net-invested) line, with every value FX-converted into the base
 * currency (THB) before it is summed.
 *
 * Per bucket, the lot fold (`reduceLots`) yields every position's units and
 * remaining cost basis after each event; the settlement-cash fold yields the
 * bucket's in-transit cash and external flows. On each chart date:
 *
 *   value = Σ units(position, date) × NAV(date) × fx(date) + cash(date)
 *
 * A position contributes 0 before its first ledger event — a Balance entered
 * today is a point today, never a back-projected multi-year curve (an anchor
 * asserts nothing about the past, ADR 0004). Exited positions keep
 * contributing over the dates they were held. NAV gaps are forward-filled per
 * holding so Thai funds (skip weekends) and US ETFs (skip TH holidays) share a
 * timeline; dates a fund was held before its cached NAV coverage are priced
 * from the ledger's own trade-implied prices (`tradeImpliedPrices`), falling
 * back to carrying the position at cost — both reported via
 * `estimatedThrough`. Each holding's native currency is inferred from its
 * routing key (lib/market/currency.ts) and converted at that date's USD/THB
 * (or cross) rate before summing — without this, a USD ETF and a THB fund were
 * added as if both were baht. FX rates come from the existing keyless
 * Frankfurter chain. Aggregate series is the per-bucket sum on each date.
 * Async because FX rates are fetched (cached) from the market layer.
 */
export async function getPortfolioSeries(
  range: SeriesRange = "6mo",
  opts: { reservedAccounts?: ReadonlySet<string> } = {},
): Promise<PortfolioSeriesResult> {
  // Reserved cash accounts, by `cashAccountKey` — always carved out of the RETURN view
  // (both contribution modes), never out of net worth.
  const reservedAccounts = opts.reservedAccounts;
  // Cross-domain read: the ledger lives in app.db, NAV series in market.db.
  // There is no SQL join — we read each side and join app-side on the soft
  // `${quoteSource}:${ticker}` cache key.
  const marketDb = getMarketDb();
  const since = rangeStartDate(range);

  const buckets = listBuckets();
  const ledger = listTransactionsForBuckets(buckets.map((b) => b.id));
  const today = ledgerToday(ledger, new Date().toISOString().slice(0, 10));
  // Holdings are NOT the basket (exited positions must chart) — they supply the
  // distributing-fund flag and the demo fixture mapping only.
  const allHoldings = listHoldings();

  const heldTickers = Array.from(new Set(allHoldings.map((h) => h.ticker)));
  const payers = distributingFunds(marketDb, heldTickers);
  const distributingBuckets = [
    ...new Set(allHoldings.filter((h) => payers.has(tickerKey(h.ticker))).map((h) => h.bucketId)),
  ];
  const distributing = { hasDistributingHolding: payers.size > 0, distributingBuckets };
  if (ledger.length === 0) return { ...EMPTY_RESULT, ...distributing };
  // Started now, awaited at the end: it overlaps the fold below.
  const fxRatesToday = fxRatesForHoldings(allHoldings);

  // Facts-only rows → fold-ready events (derive value-only Balance units at
  // tradeDate NAV; drop anchors that stay unresolved) — the same pre-pass the
  // holdings projection and analytics run, so the chart can't disagree with them.
  const events = foldableEvents(ledger);
  const byBucket = new Map<string, Transaction[]>();
  for (const r of events) {
    let arr = byBucket.get(r.bucketId);
    if (!arr) {
      arr = [];
      byBucket.set(r.bucketId, arr);
    }
    arr.push(r);
  }

  // One cache key + currency per (bucket, ledger ticker) — the last row's
  // quote_source wins, matching how the holdings projection routes a ticker.
  const keyByBucketTicker = new Map<string, string>();
  const keyMeta = new Map<string, { quoteSource: string; bucketId: string; ticker: string }>();
  for (const r of events) {
    // Rows are keyed by fund: a row's ticker is the one its NAV is cached under.
    const navTicker = r.ticker;
    const key = priceKey(r.bucketId, r.quoteSource, navTicker);
    keyByBucketTicker.set(`${r.bucketId} ${tickerKey(r.ticker)}`, key);
    keyMeta.set(key, { quoteSource: r.quoteSource, bucketId: r.bucketId, ticker: navTicker });
  }
  // The code shown for a position: a fund whose code another fund took is keyed apart.
  const codes = new Map(
    events.flatMap((r) =>
      r.fundRead && parseRetiredClassTicker(r.ticker)
        ? [[r.ticker, r.fundRead.recordedTicker] as const]
        : [],
    ),
  );
  const codeOf = (ticker: string): string => codes.get(ticker) ?? ticker;
  const cacheKeys = Array.from(keyMeta.keys());
  // Cash carries its currency on its rows (the ticker is the account name, not a
  // symbol). Per portfolio: two can each have a "Savings" in a different currency.
  const cashCurrency = new Map<string, string>();
  for (const r of events) {
    if (r.quoteSource === "cash")
      cashCurrency.set(
        navTickerKey(r.bucketId, r.ticker),
        inferHoldingCurrency(r.quoteSource, r.ticker, r.tradeCurrency),
      );
  }
  const currencyByKey = new Map<string, string>();
  for (const [key, m] of keyMeta)
    currencyByKey.set(key, inferHoldingCurrency(m.quoteSource, m.ticker));
  const currencies = new Set([...currencyByKey.values(), ...cashCurrency.values()]);

  // DEMO MODE: source NAV history from the committed fixture instead of
  // market.db. Both sources seed a carry-in on `since` so the window's first
  // date is never partial. See lib/mock/demo-history.ts.
  const navRows = isDemoRequest()
    ? demoNavRows(allHoldings, since)
    : marketNavRows(marketDb, cacheKeys, since);

  // Merge cached NAVs with trade-implied prices per key. Cached rows win on a
  // date collision (the provider's close beats a fee-skewed implied point).
  // Implied rows keep their PRE-WINDOW dates: they never join the axis, but
  // they seed the forward-fill so a window opening mid-gap is still priced.
  const firstCachedByKey = new Map<string, string>();
  const valuedUnder = (r: Transaction) =>
    keyByBucketTicker.get(navTickerKey(r.bucketId, r.ticker)) ??
    quoteCacheKey(r.quoteSource, r.ticker);
  const rowsByKey = tradeImpliedPrices(events, currencyByKey, valuedUnder);
  applyCustomPrices(
    rowsByKey,
    events,
    [...keyMeta].map(([key, m]) => ({ key, ...m })),
  );
  for (const r of navRows) {
    let m = rowsByKey.get(r.ticker);
    if (!m) {
      m = new Map();
      rowsByKey.set(r.ticker, m);
    }
    m.set(r.date, r.nav);
    const first = firstCachedByKey.get(r.ticker);
    if (first === undefined || r.date < first) firstCachedByKey.set(r.ticker, r.date);
  }

  // The shared timeline: every in-window date any key has data for, plus every
  // in-window ledger event date (cash and contribution step on event dates,
  // which need not be NAV dates).
  const dateSet = new Set<string>();
  for (const r of navRows) dateSet.add(r.date);
  for (const r of events) {
    if (r.tradeDate >= since && r.tradeDate <= today) dateSet.add(r.tradeDate);
  }
  const dates = Array.from(dateSet).sort();
  if (dates.length === 0) {
    return { ...EMPTY_RESULT, ...distributing, fxRates: await fxRatesToday };
  }

  // Native-currency → THB converter for the shared dates. THB-only books need
  // no rates; the converter degrades gracefully if a rate is cold (rateOn →
  // null) and reports which currencies failed via `missing`.
  const fx = await buildFxConverter(currencies, range, dates);
  await nextTurn();

  const filled = new Map<string, Map<string, number>>();
  for (const [key, byDate] of rowsByKey) filled.set(key, forwardFill(byDate, dates));

  const perBucket: Record<string, SeriesPoint[]> = {};
  const netInvestedByBucket: Record<string, SeriesPoint[]> = {};
  const netInvestedForReturnByBucket: Record<string, SeriesPoint[]> = {};
  const noCostValueByBucket: Record<string, SeriesPoint[]> = {};
  const costCoverageByBucket: Record<string, CostCoverage> = {};
  const cashDecompByBucket: Record<string, CashDecomp> = {};
  const aggregateByDate = new Map<string, number>();
  const investedByDate = new Map<string, number>();
  const investedForReturnByDate = new Map<string, number>();
  const noCostByDate = new Map<string, number>();
  const cashByDate = new Map<string, number>();
  // Cash decomposition for the return-mode pill (#149), summed across buckets.
  const cashValueByDate = new Map<string, number>();
  const heldCashValueByDate = new Map<string, number>();
  const reservedCashValueByDate = new Map<string, number>();
  const cashContribByDate = new Map<string, number>();
  const reservedCashContribByDate = new Map<string, number>();
  // THB value priced from trade-implied prices / cost-carry (not cached NAV) per
  // date — drives a MATERIALITY-gated `estimatedThrough` so one dust position
  // with shallow NAV coverage can't imply the whole history is estimated.
  const estimatedByDate = new Map<string, number>();
  const estimatedThroughByBucket: Record<string, string | null> = {};
  const emittedDates = new Set<string>();
  const unpriced = new Set<string>();
  const cashFolds: SettlementCashResult[] = [];

  for (const [bucketId, bucketEvents] of byBucket) {
    const ledgerTxns: LedgerTxn[] = bucketEvents.map(toLedgerTxn);
    const lots = reduceLots(ledgerTxns);
    const { positionTimeline, realized } = lots;
    costCoverageByBucket[bucketId] = {
      noCostFunds: lots.costCoverage.noCostFunds.map(codeOf),
      hasKnownCost: lots.costCoverage.hasKnownCost,
    };
    // Per-sell cost basis so a withdrawal removes capital, not realized gain —
    // otherwise cashing out at a profit drives the contribution line negative.
    const costBySellId = new Map<number, number>();
    for (const ev of realized) if (ev.id != null) costBySellId.set(ev.id, ev.costRemoved);
    const cashFold = foldSettlementCash(
      ledgerTxns,
      today,
      undefined,
      costBySellId,
      undefined,
      lots,
    );
    cashFolds.push(cashFold);
    const { cashTimeline, externalFlows, returnFlows } = cashFold;
    const balancesByTicker = new Map<string, ReturnEntry[]>();
    for (const e of lots.returnEntries) {
      if (!isBalanceKind(e.txn.kind)) continue;
      const list = balancesByTicker.get(e.txn.ticker);
      if (list) list.push(e);
      else balancesByTicker.set(e.txn.ticker, [e]);
    }

    // Everything about a position that doesn't change by date is looked up here, once.
    const walkers = [...positionTimeline].map(([ticker, checkpoints]) => {
      const key = keyByBucketTicker.get(navTickerKey(bucketId, ticker));
      const isCash = key !== undefined && keyMeta.get(key)?.quoteSource === "cash";
      return {
        ticker,
        at: stepWalker<PositionCheckpoint>(checkpoints),
        balances: balancesByTicker.get(ticker) ?? [],
        nextBalance: 0,
        // The position at the previous date, and what it was carried at if a Balance
        // brought it in before it had a price.
        held: null as PositionCheckpoint | null,
        carried: null as number | null,
        isCash,
        isReserved: isCash && !!reservedAccounts?.has(cashAccountKey(bucketId, ticker)),
        navs: key === undefined ? undefined : filled.get(key),
        firstCached: key === undefined ? undefined : firstCachedByKey.get(key),
        currency: isCash
          ? (cashCurrency.get(navTickerKey(bucketId, ticker)) ?? BASE_CURRENCY)
          : ((key === undefined ? undefined : currencyByKey.get(key)) ?? "USD"),
      };
    });
    type Walker = (typeof walkers)[number];
    /** A position's THB value on `d`: at its price, else carried at its cost. */
    const valueOn = (
      w: Walker,
      p: HeldPosition,
      d: string,
    ): { thb: number; basis: "price" | "cost" | "none" } => {
      // Cash: priced EXACTLY at 1.0 in its currency (no NAV), converted to THB.
      const nav = w.isCash ? 1 : w.navs?.get(d);
      if (nav !== undefined) {
        // Convert native value → THB at this date's rate. A null rate (cold FX cache)
        // drops the holding from the total rather than summing a raw foreign amount as
        // if it were baht, reported via missingFx below.
        const rate = fx.rateOn(w.currency, d);
        return rate === null
          ? { thb: 0, basis: "none" }
          : { thb: p.units * nav * rate, basis: "price" };
      }
      // Held but unpriceable on this date: carry at remaining cost (THB), since
      // contribution-without-growth beats vanishing from the chart.
      if (p.costBasis !== null && p.costBasis > 0) return { thb: p.costBasis, basis: "cost" };
      return { thb: 0, basis: "none" };
    };
    /**
     * What Balances bring into the time-weighted return on `d`, at market value: the
     * units each one adds or takes away, valued as the line values them. At cost, the
     * gain made before the Balance would read as one day's return. A position a Balance
     * brought in before it had a price enters in full on the day it gets one.
     */
    const balanceInflow = (w: Walker, cp: PositionCheckpoint, d: string): number => {
      let inflow = 0;
      const { basis, thb } = valueOn(w, cp, d);
      if (basis === "price" && w.carried !== null && w.held) {
        inflow += valueOn(w, w.held, d).thb - w.carried;
        w.carried = null;
      }
      let unpricedBalance = w.carried !== null;
      for (; w.balances[w.nextBalance]?.txn.tradeDate <= d; w.nextBalance++) {
        const { before, after, txn } = w.balances[w.nextBalance];
        if (txn.tradeDate === d) inflow += valueOn(w, after, d).thb - valueOn(w, before, d).thb;
        unpricedBalance = true;
      }
      w.carried = unpricedBalance && basis !== "price" && cp.units > UNIT_EPSILON ? thb : null;
      w.held = cp;
      return inflow;
    };
    const cashAt = stepWalker<CashPoint>(cashTimeline);
    let running = 0;
    const contributions = externalFlows.map((f) => {
      running += f.amount;
      return { date: f.date, value: running };
    });
    const contribAt = stepWalker(contributions);
    // Same cumulative on the TWR flows, feeding the time-weighted return only. The
    // Balances, which `returnFlows` leaves to us, join it in the loop below.
    let runningForReturn = 0;
    const returnContributions = returnFlows.map((f) => {
      runningForReturn += f.amount;
      return { date: f.date, value: runningForReturn };
    });
    const returnContribAt = stepWalker(returnContributions);
    let balancesIn = 0;

    // Money into the cash accounts, sales that landed in them included: the slice the
    // pill removes in "Funds only", and reserved-only for "Incl. cash". From the same
    // fold as the contribution line, so what comes off it is what it counted.
    const { accountFlows } = cashFold;
    const cashContribAt = cumulative(accountFlows);
    const reservedCashContribAt = reservedAccounts
      ? cumulative(
          accountFlows.filter((f) => reservedAccounts.has(cashAccountKey(bucketId, f.ticker))),
        )
      : null;

    // The bucket exists on the chart from its first ledger event — never before.
    const firstEvent = bucketEvents.reduce(
      (min, r) => (r.tradeDate < min ? r.tradeDate : min),
      bucketEvents[0].tradeDate,
    );

    const series: SeriesPoint[] = [];
    const invested: SeriesPoint[] = [];
    const investedForReturn: SeriesPoint[] = [];
    const bNoCostValue: SeriesPoint[] = [];
    const bEstimated = new Map<string, number>();
    const bCashValue: SeriesPoint[] = [];
    const bHeldCashValue: SeriesPoint[] = [];
    const bReservedCashValue: SeriesPoint[] = [];
    const bCashContrib: SeriesPoint[] = [];
    const bReservedCashContrib: SeriesPoint[] = [];
    for (const d of dates) {
      if (d < firstEvent) continue;
      const cash = cashAt(d)?.cash ?? 0;
      let value = cash;
      // Held cash-account value on this date (in-transit cash is added separately
      // below); reserved tracked apart so the pill can carve either slice.
      let heldCashThb = 0;
      let reservedCashThb = 0;
      let noCostThb = 0;
      for (const w of walkers) {
        const cp = w.at(d);
        if (!cp) continue;
        balancesIn += balanceInflow(w, cp, d);
        if (cp.units <= UNIT_EPSILON) continue;
        const { thb, basis } = valueOn(w, cp, d);
        value += thb;
        if (cp.costBasis === null) {
          noCostThb += thb;
        } else if (w.isCash) {
          heldCashThb += thb;
          if (w.isReserved) reservedCashThb += thb;
        }
        if (w.isCash) continue;
        if (basis === "none" && w.navs?.get(d) === undefined) unpriced.add(w.ticker);
        // Estimated until the first CACHED nav lands.
        if (
          basis === "cost" ||
          (basis === "price" && (w.firstCached === undefined || d < w.firstCached))
        )
          bEstimated.set(d, (bEstimated.get(d) ?? 0) + thb);
      }
      series.push({ date: d, value });
      const contributed = contribAt(d)?.value ?? 0;
      invested.push({ date: d, value: contributed });
      const contributedForReturn = (returnContribAt(d)?.value ?? 0) + balancesIn;
      investedForReturn.push({ date: d, value: contributedForReturn });
      bNoCostValue.push({ date: d, value: noCostThb });
      noCostByDate.set(d, (noCostByDate.get(d) ?? 0) + noCostThb);
      // Total cash value = held cash accounts + in-transit settlement cash
      // (in-transit cash is heuristic sell proceeds, never reserved). `heldCashThb`
      // alone is the "Funds only" exclusion slice — see CashDecomp.heldCashValue.
      const totalCashThb = heldCashThb + cash;
      const cashContributed = cashContribAt(d)?.value ?? 0;
      const reservedContributed = reservedCashContribAt?.(d)?.value ?? 0;
      bCashValue.push({ date: d, value: totalCashThb });
      bHeldCashValue.push({ date: d, value: heldCashThb });
      bReservedCashValue.push({ date: d, value: reservedCashThb });
      bCashContrib.push({ date: d, value: cashContributed });
      bReservedCashContrib.push({ date: d, value: reservedContributed });
      aggregateByDate.set(d, (aggregateByDate.get(d) ?? 0) + value);
      investedByDate.set(d, (investedByDate.get(d) ?? 0) + contributed);
      investedForReturnByDate.set(d, (investedForReturnByDate.get(d) ?? 0) + contributedForReturn);
      cashByDate.set(d, (cashByDate.get(d) ?? 0) + cash);
      cashValueByDate.set(d, (cashValueByDate.get(d) ?? 0) + totalCashThb);
      heldCashValueByDate.set(d, (heldCashValueByDate.get(d) ?? 0) + heldCashThb);
      reservedCashValueByDate.set(d, (reservedCashValueByDate.get(d) ?? 0) + reservedCashThb);
      cashContribByDate.set(d, (cashContribByDate.get(d) ?? 0) + cashContributed);
      reservedCashContribByDate.set(
        d,
        (reservedCashContribByDate.get(d) ?? 0) + reservedContributed,
      );
      emittedDates.add(d);
    }
    perBucket[bucketId] = series;
    estimatedThroughByBucket[bucketId] = lastEstimated(series, bEstimated);
    for (const [d, thb] of bEstimated) estimatedByDate.set(d, (estimatedByDate.get(d) ?? 0) + thb);
    netInvestedByBucket[bucketId] = invested;
    netInvestedForReturnByBucket[bucketId] = investedForReturn;
    noCostValueByBucket[bucketId] = bNoCostValue;
    cashDecompByBucket[bucketId] = {
      cashValue: bCashValue,
      heldCashValue: bHeldCashValue,
      reservedCashValue: bReservedCashValue,
      cashContrib: bCashContrib,
      reservedCashContrib: bReservedCashContrib,
    };
  }

  const plotted = dates.filter((d) => emittedDates.has(d));

  // Sale money that arrived in another portfolio. Until the sale expires it is in both:
  // count it once, off the value and off the money in, so the gain and the returns don't
  // move. Once expired it has left the first portfolio at cost. Together nothing was
  // taken out, so it leaves at face, as it came back: the gain stays what it was.
  for (const sale of salesTakenInElsewhere(cashFolds)) {
    const [from, amount, lines] = sale.waiting
      ? [
          sale.arrivedOn,
          sale.amount,
          [aggregateByDate, investedByDate, investedForReturnByDate, cashByDate, cashValueByDate],
        ]
      : [sale.date, sale.amount - sale.cost, [investedByDate]];
    for (const d of plotted) {
      if (d < from) continue;
      for (const byDate of lines) byDate.set(d, (byDate.get(d) ?? 0) - amount);
    }
  }

  const aggregate: SeriesPoint[] = plotted.map((d) => ({
    date: d,
    value: aggregateByDate.get(d) ?? 0,
  }));
  const netInvested: SeriesPoint[] = plotted.map((d) => ({
    date: d,
    value: investedByDate.get(d) ?? 0,
  }));
  const netInvestedForReturn: SeriesPoint[] = plotted.map((d) => ({
    date: d,
    value: investedForReturnByDate.get(d) ?? 0,
  }));
  const noCostValue: SeriesPoint[] = plotted.map((d) => ({
    date: d,
    value: noCostByDate.get(d) ?? 0,
  }));
  const coverage = Object.values(costCoverageByBucket);
  const costCoverage: CostCoverage = {
    noCostFunds: [...new Set(coverage.flatMap((c) => c.noCostFunds))].sort(),
    hasKnownCost: coverage.some((c) => c.hasKnownCost),
  };
  const cash: SeriesPoint[] = plotted.map((d) => ({ date: d, value: cashByDate.get(d) ?? 0 }));
  const cashDecomp: CashDecomp = {
    cashValue: plotted.map((d) => ({ date: d, value: cashValueByDate.get(d) ?? 0 })),
    heldCashValue: plotted.map((d) => ({ date: d, value: heldCashValueByDate.get(d) ?? 0 })),
    reservedCashValue: plotted.map((d) => ({
      date: d,
      value: reservedCashValueByDate.get(d) ?? 0,
    })),
    cashContrib: plotted.map((d) => ({ date: d, value: cashContribByDate.get(d) ?? 0 })),
    reservedCashContrib: plotted.map((d) => ({
      date: d,
      value: reservedCashContribByDate.get(d) ?? 0,
    })),
  };

  return {
    aggregate,
    perBucket,
    netInvested,
    netInvestedByBucket,
    netInvestedForReturn,
    netInvestedForReturnByBucket,
    noCostValue,
    noCostValueByBucket,
    costCoverage,
    costCoverageByBucket,
    cash,
    cashDecomp,
    cashDecompByBucket,
    asOf: plotted[plotted.length - 1] ?? null,
    // Inception = earliest ledger trade (the list is ordered oldest-first), so
    // it's the true history start regardless of the requested window.
    historyStart: ledger[0]?.tradeDate ?? null,
    missingFx: Array.from(fx.missing).sort(),
    ...distributing,
    estimatedThrough: lastEstimated(aggregate, estimatedByDate),
    estimatedThroughByBucket,
    unpriced: Array.from(unpriced).sort(),
    fxRates: await fxRatesToday,
  };
}

export interface HoldingValueSeriesResult {
  /** Market value of the position per date (units × NAV × fx), THB. */
  value: SeriesPoint[];
  /** Remaining cost basis per date (what you've put in, net of sells), THB. */
  costBasis: SeriesPoint[];
  /**
   * False when units with no known cost were held on any plotted date: `costBasis`
   * then misses them, and the gap to `value` is not a gain.
   */
  costKnown: boolean;
  /** Most recent plotted date, or null when the holding never charts. */
  asOf: string | null;
  /**
   * Latest plotted date valued from trade-implied prices / cost-carry rather
   * than a cached NAV — history up to here is partly estimated. Null = every
   * point is cache-priced. Drives the chart's disclosure caption.
   */
  estimatedThrough: string | null;
  /** Currency that couldn't be FX-converted (value degraded on those dates). */
  missingFx: string[];
}

const EMPTY_HOLDING_SERIES: HoldingValueSeriesResult = {
  value: [],
  costBasis: [],
  costKnown: true,
  asOf: null,
  estimatedThrough: null,
  missingFx: [],
};

/**
 * Value-over-time for a SINGLE holding — the per-position slice of the same
 * ledger replay `getPortfolioSeries` runs (ADR 0005), before it's summed into a
 * bucket. The instrument is folded and priced in each bucket it appears in, then
 * summed (matching the ticker-scoped analytics endpoint), so the position screen
 * shows the whole holding, not a per-bucket slice.
 *
 * On each chart date: `value = units(date) × NAV(date) × fx(date)` — 0 before
 * the first event, exited positions still charted over the dates held, history
 * before the fund's cached NAV coverage priced from the ledger's own
 * trade-implied prices (carried at cost as a last resort), and the native
 * currency converted to THB. The cost-basis line is the lot fold's remaining
 * basis over the same axis, so the gap to the value line reads as unrealized
 * gain. Reuses the same NAV/FX/forward-fill helpers as `getPortfolioSeries`.
 */
export async function getHoldingValueSeries(
  ticker: string,
  range: SeriesRange = "6mo",
): Promise<HoldingValueSeriesResult> {
  const marketDb = getMarketDb();
  const since = rangeStartDate(range);
  const today = new Date().toISOString().slice(0, 10);

  const buckets = listBuckets();
  const ledger = listTransactionsForBuckets(buckets.map((b) => b.id));
  if (ledger.length === 0) return EMPTY_HOLDING_SERIES;

  // One position across every bucket it appears in, by its key (ADR 0007): the ticker
  // its fund is priced under. The param may also be a code its rows were recorded
  // under (a renamed fund's old code, or the code shown for a fund whose code another
  // fund has taken), which names the position the latest such row folds into.
  // `foldableEvents` is the same pre-pass holdings/analytics run, so the chart can't
  // disagree with them.
  const want = tickerKey(ticker);
  const all = foldableEvents(ledger);
  const key = all.some((r) => tickerKey(r.ticker) === want)
    ? want
    : tickerKey(
        [...all].reverse().find((r) => tickerKey(r.fundRead?.recordedTicker ?? "") === want)
          ?.ticker ?? want,
      );
  const events = all.filter((r) => tickerKey(r.ticker) === key);
  if (events.length === 0) return EMPTY_HOLDING_SERIES;
  const ledgerTicker = events.at(-1)?.fundRead?.recordedTicker ?? ticker;

  const byBucket = new Map<string, Transaction[]>();
  for (const r of events) {
    const rows = byBucket.get(r.bucketId);
    if (rows) rows.push(r);
    else byBucket.set(r.bucketId, [r]);
  }
  const navTickerOf = (r: Transaction): string => r.ticker;
  const keyOf = (r: Transaction): string => priceKey(r.bucketId, r.quoteSource, navTickerOf(r));

  // Each bucket's own replay of the instrument. Its routing (source, NAV key,
  // currency) is the bucket's last row's, mirroring getPortfolioSeries.
  const parts = [...byBucket.values()].map((rows) => {
    const last = rows[rows.length - 1];
    const { positionTimeline, basisTimeline } = reduceLots(rows.map(toLedgerTxn));
    return {
      key: keyOf(last),
      bucketId: last.bucketId,
      isCash: last.quoteSource === "cash",
      // Cash carries its currency on the ledger (tradeCurrency); the ticker is the
      // account name, so it can't be inferred from the symbol.
      currency: inferHoldingCurrency(last.quoteSource, ledgerTicker, last.tradeCurrency),
      navRef: { quoteSource: last.quoteSource, ticker: navTickerOf(last) },
      unitsAt: stepWalker([...positionTimeline.values()][0] ?? []),
      basisAt: stepWalker(basisTimeline),
    };
  });
  const currencyByKey = new Map(parts.map((p) => [p.key, p.currency]));
  const keys = [...currencyByKey.keys()];

  // Cached NAV (demo fixture or market.db) merged with the ledger's trade-implied
  // prices under the same key. Cached rows win on a date collision.
  const navRows = (
    isDemoRequest()
      ? demoNavRows(
          parts.map((p) => p.navRef),
          since,
        )
      : marketNavRows(marketDb, keys, since)
  ).filter((r) => currencyByKey.has(r.ticker));

  const rowsByKey = tradeImpliedPrices(events, currencyByKey, keyOf);
  applyCustomPrices(
    rowsByKey,
    events,
    parts.map((p) => ({ key: p.key, bucketId: p.bucketId, ...p.navRef })),
  );
  const firstCached = new Map<string, string>();
  for (const r of navRows) {
    const m = rowsByKey.get(r.ticker) ?? new Map<string, number>();
    rowsByKey.set(r.ticker, m.set(r.date, r.nav));
    const first = firstCached.get(r.ticker);
    if (first === undefined || r.date < first) firstCached.set(r.ticker, r.date);
  }

  // Shared axis: every in-window NAV date + every in-window ledger event date
  // (cost-basis steps land on event dates, which need not be NAV dates).
  const dateSet = new Set<string>();
  for (const r of navRows) dateSet.add(r.date);
  for (const r of events) {
    if (r.tradeDate >= since && r.tradeDate <= today) dateSet.add(r.tradeDate);
  }
  const dates = Array.from(dateSet).sort();
  if (dates.length === 0) return EMPTY_HOLDING_SERIES;

  const fx = await buildFxConverter(new Set(parts.map((p) => p.currency)), range, dates);
  await nextTurn();
  const filled = new Map(keys.map((k) => [k, forwardFill(rowsByKey.get(k) ?? new Map(), dates)]));
  const isEstimated = (key: string, d: string): boolean => {
    const first = firstCached.get(key);
    return first === undefined || d < first;
  };

  const firstEvent = events.reduce(
    (min, r) => (r.tradeDate < min ? r.tradeDate : min),
    events[0].tradeDate,
  );

  const value: SeriesPoint[] = [];
  const costBasis: SeriesPoint[] = [];
  let costKnown = true;
  let estimatedThrough: string | null = null;

  for (const d of dates) {
    if (d < firstEvent) continue;
    let total = 0;
    let basis = 0;
    for (const p of parts) {
      basis += p.basisAt(d)?.costBasis ?? 0;
      const cp = p.unitsAt(d);
      if (!cp || cp.units <= UNIT_EPSILON) continue;
      if (cp.costBasis === null) costKnown = false;
      let v = 0;
      let estimated = false;
      const nav = p.isCash ? 1 : filled.get(p.key)?.get(d);
      if (nav !== undefined) {
        // Cash: priced EXACTLY at 1.0 in its currency. Not estimated.
        const rate = fx.rateOn(p.currency, d);
        if (rate !== null) {
          v = cp.units * nav * rate;
          estimated = !p.isCash && isEstimated(p.key, d);
        }
      } else if (cp.costBasis !== null && cp.costBasis > 0) {
        // Held but unpriceable on this date: carry at remaining cost.
        v = cp.costBasis;
        estimated = true;
      }
      if (estimated && v > 0) estimatedThrough = d;
      total += v;
    }
    value.push({ date: d, value: total });
    costBasis.push({ date: d, value: basis });
  }

  return {
    value,
    costBasis,
    costKnown,
    asOf: value[value.length - 1]?.date ?? null,
    estimatedThrough,
    missingFx: Array.from(fx.missing).sort(),
  };
}
