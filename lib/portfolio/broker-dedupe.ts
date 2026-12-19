import { tickerKey } from "@/lib/market/sources";

// A broker's id for an order (`sourceTag:account:ref`) only dedupes a re-sync while
// the broker keeps sending the order in the same shape. When it has no order ref
// the id is a hash of the order's date, fund, type and amount, and a broker that
// starts reporting a switch as one "switch" order instead of a sell plus a buy
// (the buy dated on allotment, days later) changes every id. Matched on the id
// alone, each such switch lands twice. This matches on what the order moved
// instead: the same kind, fund, units and amount, a few days apart at most, from
// the same broker account.

/** A buy can be dated on its order day in one shape and on allotment in another. */
export const SHAPE_DATE_WINDOW_DAYS = 14;

const UNITS_TOLERANCE = 1e-4; // brokers report units to 4 decimals
const AMOUNT_TOLERANCE = 0.005; // and amounts to the satang

export interface SyncedOrderRow {
  kind: string;
  ticker: string;
  tradeDate: string;
  units?: number | null;
  amount: number;
  externalId?: string | null;
}

/** `sourceTag:account:` of a broker id, or null for a row no broker sent. */
function accountPrefix(externalId: string | null | undefined): string | null {
  const m = externalId?.match(/^([^:]*:[^:]*:)/);
  return m ? m[1] : null;
}

function daysApart(a: string, b: string): number {
  return Math.abs(Date.parse(a) - Date.parse(b)) / 86_400_000;
}

/**
 * True when two broker rows record the same trade in different shapes: the same
 * broker account, kind (buy or sell), fund, units and amount, at most
 * {@link SHAPE_DATE_WINDOW_DAYS} apart. A row without units never matches this
 * way: an amount alone is too common to say two orders are one.
 */
export function sameBrokerOrder(a: SyncedOrderRow, b: SyncedOrderRow): boolean {
  const prefix = accountPrefix(a.externalId);
  if (prefix === null || prefix !== accountPrefix(b.externalId)) return false;
  if (a.kind !== b.kind || (a.kind !== "buy" && a.kind !== "sell")) return false;
  if (tickerKey(a.ticker) !== tickerKey(b.ticker)) return false;
  if (a.units == null || b.units == null) return false;
  if (Math.abs(a.units - b.units) > UNITS_TOLERANCE) return false;
  if (Math.abs(Math.abs(a.amount) - Math.abs(b.amount)) > AMOUNT_TOLERANCE) return false;
  return daysApart(a.tradeDate, b.tradeDate) <= SHAPE_DATE_WINDOW_DAYS;
}

/**
 * Drop the incoming broker rows the ledger already holds under another id. Each
 * ledger row stands for one order, so it absorbs at most one incoming row: two
 * genuinely identical orders in one sync still both land when the ledger has one.
 * Rows whose id the ledger already has are left to the id check (and reserve
 * their own ledger row first, so a look-alike can't take it). Rows no broker sent
 * pass through.
 */
export function dropReshapedDuplicates<T extends SyncedOrderRow>(
  incoming: readonly T[],
  ledger: readonly SyncedOrderRow[],
): { rows: T[]; skipped: number } {
  const ids = new Set(incoming.map((r) => r.externalId).filter(Boolean));
  const known = new Set(ledger.map((l) => l.externalId).filter(Boolean));
  // Ledger rows not claimed by their own id, by kind and fund, so a large sync
  // compares each row only with its own fund's trades.
  const key = (r: SyncedOrderRow) => `${r.kind} ${tickerKey(r.ticker)}`;
  const free = new Map<string, SyncedOrderRow[]>();
  for (const l of ledger) {
    if (!l.externalId || ids.has(l.externalId)) continue;
    const list = free.get(key(l));
    if (list) list.push(l);
    else free.set(key(l), [l]);
  }
  const rows: T[] = [];
  for (const r of incoming) {
    const candidates = free.get(key(r));
    if (!r.externalId || known.has(r.externalId) || !candidates) {
      rows.push(r);
      continue;
    }
    let best = -1;
    for (let i = 0; i < candidates.length; i++) {
      if (!sameBrokerOrder(r, candidates[i])) continue;
      const gap = daysApart(r.tradeDate, candidates[i].tradeDate);
      if (best < 0 || gap < daysApart(r.tradeDate, candidates[best].tradeDate)) best = i;
    }
    if (best < 0) rows.push(r);
    else candidates.splice(best, 1);
  }
  return { rows, skipped: incoming.length - rows.length };
}
