// Stand-in pricing for a held class whose own NAV isn't cached yet: its code was
// taken by a different fund, so its series lives under an anchor-scoped key that
// may still be empty until the next fetch. Pure (client-safe), shared by the
// analytics and the holdings view so both value such a holding the same way.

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
