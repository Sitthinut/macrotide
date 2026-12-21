// The key ledger-side valuation reads use for a (portfolio, code) pair: rows keyed by
// fund (`keyByFund`) carry their NAV ticker as their ticker, so this only groups.

import "server-only";
import { tickerKey } from "@/lib/market/sources";

/** A (portfolio, code) lookup key, case-folded. */
export const navTickerKey = (bucketId: string, ticker: string): string =>
  `${bucketId} ${tickerKey(ticker)}`;
