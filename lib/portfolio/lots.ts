// Cost-basis lot engine — pure, deterministic, DB- and network-free.
//
// Folds a transaction ledger into per-position state (running units + remaining
// cost basis + derived average cost), a realized-CAPITAL-gain log, and the
// separate income (cash dividends) / expense (standalone fees) lines. It is the
// math behind the Activity ledger's realized gains, the cost-basis-vs-value
// timeline, AND the derived `holdings` projection (positions are computed from
// the ledger, never typed directly — see ADR 0004).
//
// Design rules baked in (see
// docs/explanation/decisions/0004-unified-ledger-positions-derived.md):
//
//   • Everything is in THB. The SIGNED `amount` on each txn is the authoritative
//     money field — it already folds in fees and trade-date FX. This engine uses
//     its MAGNITUDE for basis/proceeds and never re-applies any FX rate, so the
//     mixed-currency double-count cannot creep back in. (XIRR consumes the signed
//     value directly; see xirr.ts.)
//   • Basis on a sell is removed PROPORTIONALLY (avgCost × unitsSold for average,
//     oldest-lot cost for FIFO) — NEVER by sale proceeds. This is the single most
//     important invariant; getting it wrong corrupts every later realized gain.
//   • Rows are ALWAYS folded in (tradeDate, createdAt, id) order, never import
//     order — moving-average basis at a sell depends on the running average at
//     that moment, so a backfilled/out-of-order buy must still land before a
//     later sell.
//   • A full exit resets the position (next buy starts a fresh average, never a
//     stale blend). An oversell is flagged, never allowed to go negative.
//   • A position belongs to ONE portfolio: state is kept per (bucketId, ticker), so
//     an anchor, split or sell recorded in one portfolio never touches another's
//     units or cost. Folding several portfolios' rows together therefore equals the
//     sum of folding each alone; only the output is grouped back by ticker.
//
// Two event categories (ADR 0004): DELTAS (buy/sell/dividend/fee/split/reinvest)
// move the position relatively; ANCHORS (opening/snapshot) assert an absolute
// position at a date and DISCARD accumulated drift before them:
//   • `opening`  — opening balance: absolute units at an optional avg cost. The
//     "start from where I am, then track forward" flow. Counts toward
//     net-invested when costed.
//   • `snapshot` — point-in-time restatement: absolute units (+ optional avg
//     cost). Resets the position; never a realized event, never a cash flow. If
//     no avg cost is given, the prior per-unit cost is CARRIED FORWARD (units
//     snap to the anchor, cost basis is preserved) — a value-only restatement
//     never destroys cost basis.
//
// Cost and market value are kept ORTHOGONAL: a position can be held with cost
// UNKNOWN (an uncosted opening/snapshot, or a buy onto an already-unknown
// position). Unknown cost surfaces as `costBasis: null` / `avgCost: null` while
// `units > 0`; gain-based analytics then return null rather than fabricate a
// basis. A ticker is cost-known only while ALL its contributing units are
// costed.

export type TxnKind =
  | "buy"
  | "sell"
  | "dividend"
  | "fee"
  | "split"
  | "reinvest"
  | "opening"
  | "snapshot"
  // Explicit cash events (issue #149), scoped to a named cash account (the ticker).
  // They fold into a held-cash POSITION at face value (1 ฿ = 1 unit, avg cost 1) so
  // bank balances show up alongside funds, but never touch fund net-invested /
  // realized gains. The bucket-level contribution + in-transit override lives in the
  // settlement-cash fold; here they only move the cash position.
  | "deposit"
  | "withdraw"
  | "cash_balance";

export type CostBasisMethod = "average" | "fifo";

/** The pure subset of a transaction row the lot engine needs. */
export interface LedgerTxn {
  /** Stable tie-breaker for same-date ordering (the DB row id). */
  id?: number;
  /** Owning portfolio. Positions and in-transit cash are folded per bucket when a
   * caller passes several buckets' rows together (the analytics path); rows without
   * one fold as a single portfolio. */
  bucketId?: string;
  ticker: string;
  kind: TxnKind;
  /** ISO-8601 economic event date — the ordering + discounting key. */
  tradeDate: string;
  /**
   * Units moved. For `buy`/`sell`/`reinvest` the share count. For `split` this is
   * the RATIO (2 = 2-for-1, 0.5 = 1-for-2 reverse). For an `opening`/`snapshot`
   * anchor it is the ABSOLUTE units held as of the date. `null`/absent for a cash
   * `dividend` or standalone `fee`.
   */
  units?: number | null;
  /**
   * Per-unit cost in THB. Only read for `opening`/`snapshot` anchors, where it is
   * the avg cost being asserted (null/absent → cost unknown). Deltas derive their
   * cost from `amount`; this is ignored for them.
   */
  pricePerUnit?: number | null;
  /** Signed THB cash flow; magnitude is the basis (buy) or proceeds (sell). */
  amount: number;
  /**
   * Trade-date FX rate (native → THB); 1 for THB. Read only for cash rows: the
   * settlement-cash fold values a `cash_balance` assertion in THB (`units × fxToThb`),
   * and this fold carries a cash account's basis in THB at that rate. Trades ignore
   * it (their THB `amount` already folds in the rate).
   */
  fxToThb?: number | null;
  /**
   * `cash_balance` only: the "no money moved" override (#149). When true, the Set
   * balance is a pure reconciliation — no contribution flow, and it clears the bucket's
   * in-transit settlement lots. When false/absent, the change vs the prior asserted
   * balance is a contribution/withdrawal. See lib/portfolio/settlement-cash.ts.
   */
  reconcile?: boolean | null;
  /** Secondary tie-breaker when ids are absent. */
  createdAt?: string;
}

/** Per-position state after folding the whole ledger. */
export interface PositionState {
  ticker: string;
  /** Units still held. */
  units: number;
  /** Remaining cost basis in THB, or null when the cost is unknown. */
  costBasis: number | null;
  /** Derived average cost per unit in THB; null when nothing is held OR cost is unknown. */
  avgCost: number | null;
}

/** One portfolio's own position — a part of the ticker's {@link PositionState}. */
export interface BucketPosition extends PositionState {
  bucketId: string;
}

/** Several positions read as one; the cost is unknown as soon as one part's is. */
export function sumPositions(positions: readonly PositionState[]): PositionState {
  const units = positions.reduce((s, p) => s + p.units, 0);
  const costBasis = positions.some((p) => p.costBasis === null)
    ? null
    : positions.reduce((s, p) => s + (p.costBasis ?? 0), 0);
  const avgCost = costBasis !== null && units > 0 ? costBasis / units : null;
  return { ticker: positions[0]?.ticker ?? "", units, costBasis, avgCost };
}

/** One realized CAPITAL gain — produced only by `sell` rows on cost-known positions. */
export interface RealizedEvent {
  /** The originating sell txn's id (when present) — lets callers map a sell to its cost basis. */
  id?: number;
  ticker: string;
  tradeDate: string;
  unitsSold: number;
  /** THB received (the sell `amount` magnitude, already net of fee). */
  proceeds: number;
  /** THB cost basis removed for the sold units. */
  costRemoved: number;
  /** proceeds − costRemoved (negative = a realized loss). */
  realizedGain: number;
}

/** A cash dividend received (income) or a standalone fee paid (expense). */
export interface CashEvent {
  ticker: string;
  tradeDate: string;
  /** THB magnitude. */
  amount: number;
}

export type LotWarningCode = "oversell" | "missing_units" | "missing_ratio" | "cost_unknown";

export interface LotWarning {
  code: LotWarningCode;
  ticker: string;
  tradeDate: string;
  detail: string;
}

/** A snapshot of aggregate cost basis after an event — drives the timeline chart. */
export interface BasisPoint {
  date: string;
  /** Total remaining KNOWN cost basis across all positions, THB (unknown-cost positions contribute 0). */
  costBasis: number;
  /** Cumulative net invested (Σ buys + costed openings − Σ sells) to date, THB. */
  netInvested: number;
}

/**
 * One per-ticker position checkpoint, pushed after EVERY folded event (even a
 * no-op dividend/fee) — the point-in-time replay the value-over-time chart walks.
 * Same-date checkpoints are valid; the last one for a date is the end-of-day state.
 */
export interface PositionCheckpoint {
  date: string;
  /** Units held after the event. */
  units: number;
  /** Remaining cost basis in THB after the event, or null while cost is unknown. */
  costBasis: number | null;
}

/** Units held and their cost in THB (null while the cost is unknown). */
export type HeldPosition = Omit<PositionCheckpoint, "date">;

/**
 * One folded event and its part in a return measured on cost: the headline, the
 * contribution line and the money-weighted return. Every reader of those takes its
 * answer from here, so they can't disagree about what a Balance put in.
 */
export interface ReturnEntry {
  txn: LedgerTxn;
  /** The position in its own portfolio just before and just after the event. */
  before: HeldPosition;
  after: HeldPosition;
  /**
   * The event belongs to a position held at an unknown cost, so the return leaves it
   * out. A position joins the return on the day a Balance gives its cost. Once it is
   * sold in full at an unknown cost, its sale and later dividends stay out too.
   */
  leftOut: boolean;
  /**
   * `opening`/`snapshot` only, 0 for the rest: the cost this Balance adds to the
   * return, in THB (negative when the basis fell). The INCREASE in cost basis, or the
   * whole basis for a position that joins the return here.
   */
  costAdded: number;
  /**
   * `opening`/`snapshot` only, 0 for the rest: this Balance's step in
   * {@link BasisPoint.netInvested}. Differs from `costAdded` only where a position
   * joins the return: buys made before its cost was known were counted at the time.
   */
  netInvestedChange: number;
}

/** Which funds a return measured on cost covers. Cash accounts are in neither count. */
export interface CostCoverage {
  /** Funds left out, in whole or for one of several portfolios, because their cost was never given. */
  noCostFunds: string[];
  /** True when any fund, still held or sold, has a known cost. */
  hasKnownCost: boolean;
}

export interface LotEngineResult {
  method: CostBasisMethod;
  /** One position per ticker, summed over the portfolios that hold it. */
  positions: PositionState[];
  /** The same positions before that sum: one per (portfolio, ticker). */
  positionsByBucket: BucketPosition[];
  realized: RealizedEvent[];
  realizedTotal: number;
  income: CashEvent[];
  incomeTotal: number;
  expenses: CashEvent[];
  expenseTotal: number;
  warnings: LotWarning[];
  /** Aggregate cost-basis timeline, one point per event in date order. */
  basisTimeline: BasisPoint[];
  /** Per-ticker point-in-time replay, one checkpoint per event in date order. */
  positionTimeline: Map<string, PositionCheckpoint[]>;
  /** Every event in fold order, with its part in a return measured on cost. */
  returnEntries: ReturnEntry[];
  costCoverage: CostCoverage;
}

/** True for a fund Balance: it asserts the position instead of trading it. */
export const isBalanceKind = (k: TxnKind): boolean => k === "opening" || k === "snapshot";
const isCashEvent = (k: TxnKind): boolean =>
  k === "deposit" || k === "withdraw" || k === "cash_balance";

/**
 * Units at or below this are float dust, not a holding, for a position that has held
 * `peak` units. Rounding error grows with the units held, and a sale leaves it behind,
 * so the limit follows the peak, not what is left. One part in 10^14 is dozens of times
 * the rounding of one trade, and under a satang even on a trillion-baht position.
 */
export function unitDust(peak: number): number {
  // Infinite units stand for "held, count not known yet", which no sale closes.
  return Number.isFinite(peak) ? Math.max(1e-9, peak * 1e-14) : 1e-9;
}

/**
 * Collapse case-variant tickers to ONE display case before folding (#235). Two
 * ledger rows that differ only in case (a custom symbol free-typed as "voo" then
 * "VOO") are the SAME holding, so they must fold to one position — not silently
 * fork. The most-recent (by trade date, then input order) non-empty case wins as
 * the display case — the explicit input-index tiebreak keeps the winner
 * deterministic on a same-date tie without relying on sort stability. For a
 * cataloged fund the ledger already carries one canonical (catalog) case, so this
 * is a no-op there; it only changes the very mixed-case rows it fixes.
 */
export function foldTickerCase<T extends { ticker: string; tradeDate: string }>(
  rows: readonly T[],
): T[] {
  const display = new Map<string, string>();
  for (const { r } of rows
    .map((r, i) => ({ r, i }))
    .sort((a, b) =>
      a.r.tradeDate < b.r.tradeDate ? -1 : a.r.tradeDate > b.r.tradeDate ? 1 : a.i - b.i,
    ))
    if (r.ticker) display.set(r.ticker.trim().toUpperCase(), r.ticker);
  return rows.map((r) => {
    const d = display.get(r.ticker.trim().toUpperCase());
    return d && d !== r.ticker ? { ...r, ticker: d } : r;
  });
}

interface AverageState {
  units: number;
  basis: number;
}

interface Lot {
  units: number;
  costPerUnit: number;
}

/**
 * Fold a transaction ledger into realized gains + position state.
 *
 * @param txns  the ledger rows (any order — sorted internally by trade date)
 * @param method "average" (default) or "fifo"
 */
export function reduceLots(
  txns: readonly LedgerTxn[],
  method: CostBasisMethod = "average",
): LotEngineResult {
  const sorted = [...foldTickerCase(txns)].sort(compareTxns);

  // Per-position state, keyed by (portfolio, ticker). Average tracks {units, basis};
  // FIFO tracks a lot queue.
  const avg = new Map<string, AverageState>();
  const fifo = new Map<string, Lot[]>();
  const owners = new Map<string, { bucketId: string; ticker: string }>();
  const keysByTicker = new Map<string, string[]>();
  // A position is cost-known until an uncosted anchor (or a buy onto an already-
  // unknown position) makes its basis unblendable. Default true; absence = true.
  const costKnown = new Map<string, boolean>();
  const isKnown = (key: string): boolean => costKnown.get(key) ?? true;
  // The most units each position has held since it was last empty or restated.
  const peaks = new Map<string, number>();
  const dustOf = (key: string): number => unitDust(peaks.get(key) ?? 0);

  const realized: RealizedEvent[] = [];
  const income: CashEvent[] = [];
  const expenses: CashEvent[] = [];
  const warnings: LotWarning[] = [];
  const basisTimeline: BasisPoint[] = [];
  const positionTimeline = new Map<string, PositionCheckpoint[]>();

  let netInvested = 0;

  const returnEntries: ReturnEntry[] = [];
  const noCostFunds = new Set<string>();
  let hasKnownCost = false;
  // Whether each position's current holding period, from empty to empty, is left out
  // of the return. Events between two periods belong to the earlier one; those before
  // the first (a dividend dated ahead of the starting balance) wait for it.
  const periodLeftOut = new Map<string, boolean>();
  const beforeFirstPeriod = new Map<string, ReturnEntry[]>();

  const aggregateBasis = (): number => {
    let total = 0;
    if (method === "fifo") {
      for (const [key, lots] of fifo) {
        if (!isKnown(key)) continue;
        for (const lot of lots) total += lot.units * lot.costPerUnit;
      }
      return total;
    }
    for (const [key, s] of avg) {
      if (!isKnown(key)) continue;
      total += s.basis;
    }
    return total;
  };

  // One position's current cost basis (units × avg cost). While the cost is unknown,
  // only the part net-invested has counted: the buys still held. Drives the anchor
  // basis-delta below.
  const positionBasis = (key: string): number => {
    if (method === "fifo") {
      let total = 0;
      for (const lot of fifo.get(key) ?? []) total += lot.units * lot.costPerUnit;
      return total;
    }
    return avg.get(key)?.basis ?? 0;
  };

  const heldPosition = (key: string): HeldPosition => ({
    units: positionUnits(method, avg, fifo, key),
    costBasis: isKnown(key) ? positionBasis(key) : null,
  });

  for (const txn of sorted) {
    const { ticker, kind, tradeDate } = txn;
    const magnitude = Math.abs(txn.amount);
    const bucketId = txn.bucketId ?? "";
    const key = `${bucketId}\n${ticker}`;
    let tickerKeys = keysByTicker.get(ticker);
    if (!tickerKeys) {
      tickerKeys = [];
      keysByTicker.set(ticker, tickerKeys);
    }
    if (!owners.has(key)) {
      owners.set(key, { bucketId, ticker });
      tickerKeys.push(key);
    }
    const before = heldPosition(key);
    const netInvestedBefore = netInvested;

    switch (kind) {
      case "buy":
      case "reinvest": {
        const units = txn.units ?? 0;
        if (units <= 0) {
          warnings.push({
            code: "missing_units",
            ticker,
            tradeDate,
            detail: `${kind} has no positive units`,
          });
          break;
        }
        applyBuy(method, avg, fifo, key, units, magnitude);
        // A reinvested (accumulating) dividend adds basis but is NOT external
        // cash — XIRR excludes it. A cash buy IS external. Either way it adds to
        // net-invested for the cost-basis timeline.
        netInvested += magnitude;
        break;
      }
      case "sell": {
        const units = txn.units ?? 0;
        if (units <= 0) {
          warnings.push({
            code: "missing_units",
            ticker,
            tradeDate,
            detail: "sell has no positive units",
          });
          break;
        }
        const ev = applySell(
          method,
          avg,
          fifo,
          key,
          ticker,
          units,
          magnitude,
          tradeDate,
          isKnown(key),
          dustOf(key),
          warnings,
        );
        // A full exit resets the position to a fresh, cost-known slate.
        if (positionUnits(method, avg, fifo, key) === 0) costKnown.set(key, true);
        if (ev) {
          ev.id = txn.id;
          realized.push(ev);
        }
        netInvested -= magnitude;
        break;
      }
      case "split": {
        const ratio = txn.units ?? 0;
        if (ratio <= 0) {
          warnings.push({
            code: "missing_ratio",
            ticker,
            tradeDate,
            detail: "split has no positive ratio (set units = post:pre ratio)",
          });
          break;
        }
        applySplit(method, avg, fifo, key, ratio);
        peaks.set(key, (peaks.get(key) ?? 0) * ratio);
        break;
      }
      case "opening":
      case "snapshot": {
        const units = txn.units ?? 0;
        // Cost basis (units × avg cost) already counted into net-invested for this
        // position. Its CHANGE across this anchor is the money added or
        // removed this period: market-immune, because avg cost only moves when you
        // buy or sell, never when the price changes.
        const priorBasis = positionBasis(key);
        if (units <= 0) {
          // A zero-unit anchor clears the position; its basis leaves net-invested.
          applyAnchor(method, avg, fifo, key, 0, null);
          costKnown.set(key, true);
          netInvested -= priorBasis;
          break;
        }
        // Avg cost: explicit pricePerUnit, else carry the prior per-unit cost
        // forward (a value-only restatement keeps its basis). A fresh anchor with
        // no price is a genuinely uncosted balance.
        const hasPriorPosition = positionUnits(method, avg, fifo, key) > dustOf(key);
        const explicit = txn.pricePerUnit ?? null;
        const prior =
          hasPriorPosition && isKnown(key) ? priorAvgCost(method, avg, fifo, key) : null;
        const perUnit = explicit !== null && explicit > 0 ? explicit : prior;
        const known = perUnit !== null;
        // An uncosted balance keeps what was already counted, so a cost given later
        // adds only the rest.
        applyAnchor(method, avg, fifo, key, units, perUnit, priorBasis);
        costKnown.set(key, known);
        if (!known) {
          warnings.push({
            code: "cost_unknown",
            ticker,
            tradeDate,
            detail: `${kind} has no average cost — gains and return are unavailable until you add one`,
          });
        }
        // Contribution = the INCREASE in cost basis. A fresh opening counts its full
        // basis (prior 0); a re-statement counts only what changed — zero on a pure
        // market move, positive when money was added (more units and/or a higher avg
        // cost), negative if the basis fell. A snapshot can't see sale proceeds, so a
        // basis drop reads as an at-cost withdrawal (realized gain isn't recoverable).
        const newBasis = known ? units * perUnit : priorBasis;
        netInvested += newBasis - priorBasis;
        break;
      }
      case "dividend": {
        // Cash dividend paid out — income, not a capital gain. No basis effect.
        income.push({ ticker, tradeDate, amount: magnitude });
        break;
      }
      case "fee": {
        // Standalone account fee — expense, no basis effect, no realized gain.
        expenses.push({ ticker, tradeDate, amount: magnitude });
        break;
      }
      case "deposit": {
        // Cash into a bank account — a position add at face: `units` is the amount
        // in the account's NATIVE currency (e.g. 100 for $100), so the value series
        // prices it units × 1 × FX. Its basis is that amount in THB at the
        // trade-date rate (`cashFx`), so a foreign account's cost is baht like every
        // other position's and an FX move reads as gain. NOT added to net-invested:
        // cash contribution rides the settlement-cash external-flow fold (in THB),
        // not the fund cost-basis timeline.
        const units = txn.units ?? 0;
        // An unknown cost holds only what net-invested counted, so cash adds none.
        const basis = isKnown(key) ? units * cashFx(txn) : 0;
        if (units > 0) applyBuy(method, avg, fifo, key, units, basis);
        break;
      }
      case "withdraw": {
        // Cash out of a bank account — removes position at face (native units). No
        // realized event (cash gains nothing); over-withdraw is flagged like an oversell.
        const units = txn.units ?? 0;
        if (units > 0) {
          applySell(
            method,
            avg,
            fifo,
            key,
            ticker,
            units,
            units,
            tradeDate,
            true,
            dustOf(key),
            warnings,
          );
        }
        break;
      }
      case "cash_balance": {
        // Absolute restatement of a cash balance (the cash analogue of a fund
        // Balance): units = the asserted NATIVE balance (resolved upstream for a
        // value-only row), at a THB basis of the trade-date rate per unit. Resets the
        // position; never touches net-invested.
        const units = txn.units ?? 0;
        applyAnchor(method, avg, fifo, key, units, cashFx(txn));
        costKnown.set(key, true);
        break;
      }
    }

    const held = positionUnits(method, avg, fifo, key);
    const restated = kind === "opening" || kind === "snapshot" || kind === "cash_balance";
    peaks.set(key, restated || held === 0 ? held : Math.max(peaks.get(key) ?? 0, held));

    basisTimeline.push({ date: tradeDate, costBasis: aggregateBasis(), netInvested });

    // The event's part in a return measured on cost.
    const wasLeftOut = periodLeftOut.get(key) ?? false;
    const entry: ReturnEntry = {
      txn,
      before,
      after: heldPosition(key),
      leftOut: wasLeftOut,
      costAdded: 0,
      netInvestedChange: 0,
    };
    returnEntries.push(entry);
    if (!isCashEvent(kind)) {
      if (held > 0 && (before.units === 0 || isBalanceKind(kind))) {
        // A holding period starts, or a Balance settles whether this one's cost is known.
        entry.leftOut = !isKnown(key);
        periodLeftOut.set(key, entry.leftOut);
        for (const e of beforeFirstPeriod.get(key) ?? []) e.leftOut = entry.leftOut;
        beforeFirstPeriod.delete(key);
        if (!entry.leftOut) hasKnownCost = true;
      } else if (!periodLeftOut.has(key)) {
        const waiting = beforeFirstPeriod.get(key);
        if (waiting) waiting.push(entry);
        else beforeFirstPeriod.set(key, [entry]);
      }
      if (isBalanceKind(kind)) {
        entry.netInvestedChange = netInvested - netInvestedBefore;
        if (!entry.leftOut)
          entry.costAdded = wasLeftOut ? positionBasis(key) : entry.netInvestedChange;
      }
      // Sold or restated to nothing at an unknown cost: that period stays left out.
      if (held === 0 && before.units > 0 && entry.leftOut) noCostFunds.add(ticker);
    }

    // Point-in-time checkpoint from the same state the terminal fold reports —
    // the replay can never disagree with `positions`. Summed over the ticker's
    // portfolios by the same rule: one unknown cost makes the sum unknown.
    let checkpoints = positionTimeline.get(ticker);
    if (!checkpoints) {
      checkpoints = [];
      positionTimeline.set(ticker, checkpoints);
    }
    checkpoints.push({
      date: tradeDate,
      units: tickerKeys.reduce((s, k) => s + positionUnits(method, avg, fifo, k), 0),
      costBasis: tickerKeys.every(isKnown)
        ? tickerKeys.reduce((s, k) => s + positionBasis(k), 0)
        : null,
    });
  }

  const positionsByBucket = collectPositions(method, avg, fifo, owners, isKnown, dustOf);
  const byTicker = new Map<string, BucketPosition[]>();
  for (const p of positionsByBucket) {
    if (p.costBasis === null) noCostFunds.add(p.ticker);
    const parts = byTicker.get(p.ticker);
    if (parts) parts.push(p);
    else byTicker.set(p.ticker, [p]);
  }
  const positions = [...byTicker.values()].map(sumPositions);
  const realizedTotal = realized.reduce((s, e) => s + e.realizedGain, 0);
  const incomeTotal = income.reduce((s, e) => s + e.amount, 0);
  const expenseTotal = expenses.reduce((s, e) => s + e.amount, 0);

  return {
    method,
    positions,
    positionsByBucket,
    realized,
    realizedTotal,
    income,
    incomeTotal,
    expenses,
    expenseTotal,
    warnings,
    basisTimeline,
    positionTimeline,
    returnEntries,
    costCoverage: { noCostFunds: [...noCostFunds].sort(), hasKnownCost },
  };
}

/** Stable chronological order: trade date, then createdAt, then id. */
export function compareTxns(a: LedgerTxn, b: LedgerTxn): number {
  if (a.tradeDate !== b.tradeDate) return a.tradeDate < b.tradeDate ? -1 : 1;
  const ac = a.createdAt ?? "";
  const bc = b.createdAt ?? "";
  if (ac !== bc) return ac < bc ? -1 : 1;
  return (a.id ?? 0) - (b.id ?? 0);
}

/** Current held units of a position (method-aware). */
function positionUnits(
  method: CostBasisMethod,
  avg: Map<string, AverageState>,
  fifo: Map<string, Lot[]>,
  key: string,
): number {
  if (method === "fifo") return (fifo.get(key) ?? []).reduce((s, l) => s + l.units, 0);
  return avg.get(key)?.units ?? 0;
}

/** Per-unit cost of the current position (for carrying forward across a snapshot). */
function priorAvgCost(
  method: CostBasisMethod,
  avg: Map<string, AverageState>,
  fifo: Map<string, Lot[]>,
  key: string,
): number | null {
  if (method === "fifo") {
    const lots = fifo.get(key) ?? [];
    const units = lots.reduce((s, l) => s + l.units, 0);
    if (units <= 0) return null;
    const basis = lots.reduce((s, l) => s + l.units * l.costPerUnit, 0);
    return basis / units;
  }
  const s = avg.get(key);
  if (!s || s.units <= 0) return null;
  return s.basis / s.units;
}

/** A cash row's trade-date rate (native → THB); 1 for THB or a missing/invalid rate. */
function cashFx(txn: LedgerTxn): number {
  const fx = txn.fxToThb;
  return fx != null && Number.isFinite(fx) && fx > 0 ? fx : 1;
}

function applyBuy(
  method: CostBasisMethod,
  avg: Map<string, AverageState>,
  fifo: Map<string, Lot[]>,
  key: string,
  units: number,
  costThb: number,
): void {
  if (method === "fifo") {
    const lots = fifo.get(key) ?? [];
    lots.push({ units, costPerUnit: costThb / units });
    fifo.set(key, lots);
    return;
  }
  const s = avg.get(key) ?? { units: 0, basis: 0 };
  s.units += units;
  s.basis += costThb;
  avg.set(key, s);
}

function applySell(
  method: CostBasisMethod,
  avg: Map<string, AverageState>,
  fifo: Map<string, Lot[]>,
  key: string,
  ticker: string,
  unitsSold: number,
  proceeds: number,
  tradeDate: string,
  known: boolean,
  dust: number,
  warnings: LotWarning[],
): RealizedEvent | null {
  if (method === "fifo") {
    const lots = fifo.get(key) ?? [];
    const held = lots.reduce((s, l) => s + l.units, 0);
    let remaining = unitsSold;
    let costRemoved = 0;
    while (remaining > dust && lots.length > 0) {
      const lot = lots[0];
      const take = Math.min(lot.units, remaining);
      costRemoved += take * lot.costPerUnit;
      lot.units -= take;
      remaining -= take;
      if (lot.units <= dust) lots.shift();
    }
    if (remaining > dust) {
      warnings.push({
        code: "oversell",
        ticker,
        tradeDate,
        detail: `sold ${unitsSold} units but only ${held} held`,
      });
    }
    // Full exit: a tiny last lot can outlive the loop above.
    const left = lots.reduce((s, l) => s + l.units, 0);
    fifo.set(key, left <= dust ? [] : lots);
    // Cost unknown → no computable capital gain; units still leave the position.
    if (!known) return null;
    return {
      ticker,
      tradeDate,
      unitsSold,
      proceeds,
      costRemoved,
      realizedGain: proceeds - costRemoved,
    };
  }

  const s = avg.get(key) ?? { units: 0, basis: 0 };
  const avgCost = s.units > dust ? s.basis / s.units : 0;
  const sellable = Math.min(unitsSold, s.units);
  if (unitsSold > s.units + dust) {
    warnings.push({
      code: "oversell",
      ticker,
      tradeDate,
      detail: `sold ${unitsSold} units but only ${s.units} held`,
    });
  }
  const costRemoved = avgCost * sellable;
  s.units -= sellable;
  s.basis -= costRemoved;
  // Full exit: snap to zero so the next buy starts a fresh average (no dust).
  if (s.units <= dust) {
    s.units = 0;
    s.basis = 0;
  }
  avg.set(key, s);
  if (!known) return null;
  return {
    ticker,
    tradeDate,
    unitsSold,
    proceeds,
    costRemoved,
    realizedGain: proceeds - costRemoved,
  };
}

function applySplit(
  method: CostBasisMethod,
  avg: Map<string, AverageState>,
  fifo: Map<string, Lot[]>,
  key: string,
  ratio: number,
): void {
  // Total dollar basis is unchanged; units scale by the ratio, so per-unit cost
  // scales by 1/ratio. With average cost we derive avgCost = basis/units on
  // demand, so only `units` needs scaling. With FIFO each lot's per-unit cost
  // must be rescaled explicitly.
  if (method === "fifo") {
    const lots = fifo.get(key);
    if (!lots) return;
    for (const lot of lots) {
      lot.units *= ratio;
      lot.costPerUnit /= ratio;
    }
    return;
  }
  const s = avg.get(key);
  if (!s) return;
  s.units *= ratio;
}

/**
 * Apply an anchor: discard any prior drift and SET the position to `units` (at
 * `perUnit` cost, or holding `carriedBasis` in total while the cost is unknown).
 * `units <= 0` clears the position entirely.
 */
function applyAnchor(
  method: CostBasisMethod,
  avg: Map<string, AverageState>,
  fifo: Map<string, Lot[]>,
  key: string,
  units: number,
  perUnit: number | null,
  carriedBasis = 0,
): void {
  if (units <= unitDust(units)) {
    if (method === "fifo") fifo.set(key, []);
    else avg.set(key, { units: 0, basis: 0 });
    return;
  }
  if (method === "fifo") {
    fifo.set(key, [{ units, costPerUnit: perUnit ?? carriedBasis / units }]);
    return;
  }
  avg.set(key, { units, basis: perUnit !== null ? units * perUnit : carriedBasis });
}

function collectPositions(
  method: CostBasisMethod,
  avg: Map<string, AverageState>,
  fifo: Map<string, Lot[]>,
  owners: ReadonlyMap<string, { bucketId: string; ticker: string }>,
  isKnown: (key: string) => boolean,
  dustOf: (key: string) => number,
): BucketPosition[] {
  const out: BucketPosition[] = [];
  for (const [key, owner] of owners) {
    const units = positionUnits(method, avg, fifo, key);
    if (units <= dustOf(key)) continue;
    if (!isKnown(key)) {
      out.push({ ...owner, units, costBasis: null, avgCost: null });
      continue;
    }
    const costBasis =
      method === "fifo"
        ? (fifo.get(key) ?? []).reduce((s, l) => s + l.units * l.costPerUnit, 0)
        : (avg.get(key)?.basis ?? 0);
    out.push({ ...owner, units, costBasis, avgCost: costBasis / units });
  }
  out.sort((a, b) => (a.ticker < b.ticker ? -1 : a.ticker > b.ticker ? 1 : 0));
  return out;
}
