// Prices taken from the ledger itself. A custom asset has no feed, so its latest
// recorded price is its current price. A held class whose code was taken by a
// different fund has a series under an anchor-scoped key that may still be empty
// until the next fetch, so it gets a stand-in. Pure (client-safe), shared by the
// analytics, the holdings view and the charts so all value a holding the same way.

import { tickerKey } from "@/lib/market/sources";

/** One position valued at a stand-in price rather than its own NAV. */
export interface EstimatedPrice {
  ticker: string;
  basis: "recorded_price" | "average_cost";
}

/**
 * The last price recorded in the holding's ledger, else its average cost (cost
 * basis ÷ units). Null when neither is known, so the caller treats it as unpriced.
 */
export function retiredFallbackPrice(
  recordedPrice: number | null | undefined,
  costBasis: number | null | undefined,
  units: number,
): { price: number; basis: EstimatedPrice["basis"] } | null {
  if (recordedPrice != null && recordedPrice > 0)
    return { price: recordedPrice, basis: "recorded_price" };
  if (costBasis != null && costBasis > 0 && units > 0)
    return { price: costBasis / units, basis: "average_cost" };
  return null;
}

/** A ledger row's recorded price and the fields that order it. */
export interface RecordedPriceRow {
  tradeDate: string;
  id: number;
}

/**
 * Whether `a` is a later recorded price than `b`: a later trade date, then (on the
 * same date) the later entry. The holdings view's ledger query orders by the same
 * rule (`trade_date DESC, id DESC`), so both views pick the same price.
 */
export function isLaterRecordedPrice(a: RecordedPriceRow, b: RecordedPriceRow): boolean {
  return a.tradeDate > b.tradeDate || (a.tradeDate === b.tradeDate && a.id > b.id);
}

/** The fields of a ledger row that say which price it recorded, and for what. */
export interface PricedRow extends RecordedPriceRow {
  bucketId: string;
  ticker: string;
  marketPrice: number | null;
}

/**
 * The rows that price a custom asset in one portfolio: those recording a positive
 * market price (a Balance's current price, a trade's execution price) in its own
 * ledger, or, when it has none, in the user's other portfolios.
 */
export function customPriceRows<T extends PricedRow>(
  rows: readonly T[],
  position: { bucketId: string; ticker: string },
): T[] {
  const key = tickerKey(position.ticker);
  const any = rows.filter((r) => (r.marketPrice ?? 0) > 0 && tickerKey(r.ticker) === key);
  const own = any.filter((r) => r.bucketId === position.bucketId);
  return own.length > 0 ? own : any;
}

/** A custom asset's current price: the latest of its {@link customPriceRows}. */
export function customAssetPrice(
  rows: readonly PricedRow[],
  position: { bucketId: string; ticker: string },
): number | null {
  let latest: PricedRow | null = null;
  for (const r of customPriceRows(rows, position))
    if (!latest || isLaterRecordedPrice(r, latest)) latest = r;
  return latest?.marketPrice ?? null;
}
