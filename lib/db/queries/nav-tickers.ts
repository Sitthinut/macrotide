// Ledger-side NAV addressing. The ledger keeps the code a position was recorded
// under, but its NAV can live under another ticker: a renamed fund's current code,
// or a retired class's anchor-scoped ticker after a different fund took its code.
// Valuation reads that start from ledger rows (the fold's derived units, the
// analytics terminal value, the value-over-time series) map each row's ticker
// through this, so they agree with the holdings view (`navTickerFor`).

import "server-only";
import { and, inArray, isNotNull } from "drizzle-orm";
import { tickerKey } from "@/lib/market/sources";
import { getDb } from "../context";
import { holdings } from "../schema";
import { navTickerFor } from "./funds";

/** Lookup key for {@link navTickersForBuckets}. */
export const navTickerKey = (bucketId: string, ticker: string): string =>
  `${bucketId} ${tickerKey(ticker)}`;

/**
 * For the holdings rows of these buckets, the NAV ticker of each one whose NAV is
 * NOT under its own ledger ticker, keyed by {@link navTickerKey}. Rows missing from
 * the map price under their ledger ticker. The bucket ids come from rows the caller
 * already scoped (a request's own ledger, or a batch job's), so this reads the
 * holdings' catalog anchors directly.
 */
export function navTickersForBuckets(bucketIds: Iterable<string>): Map<string, string> {
  const ids = [...new Set(bucketIds)];
  const out = new Map<string, string>();
  if (ids.length === 0) return out;
  for (const h of getDb()
    .select({
      bucketId: holdings.bucketId,
      ticker: holdings.ticker,
      quoteSource: holdings.quoteSource,
      catalogProjId: holdings.catalogProjId,
      catalogClassName: holdings.catalogClassName,
      catalogIsin: holdings.catalogIsin,
    })
    .from(holdings)
    // Only an anchored (cataloged Thai) holding can price under another ticker: an
    // unanchored one resolves, if at all, to its own code.
    .where(and(inArray(holdings.bucketId, ids), isNotNull(holdings.catalogProjId)))
    .all()) {
    const nav = navTickerFor(h);
    if (tickerKey(nav) !== tickerKey(h.ticker)) out.set(navTickerKey(h.bucketId, h.ticker), nav);
  }
  return out;
}
