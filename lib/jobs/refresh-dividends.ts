// Dividend refresh — each symbol's cash dividends and splits: US ones from Alpaca, SET
// ones (PTT.BK) from Yahoo. Stored for the detail page, the trailing yield and the
// missing-dividends check. Nightly for every stock in anyone's ledger, then a bounded
// popularity-first set of US ones; `ensureDividends` fills one on demand.

import "server-only";
import { eq } from "drizzle-orm";
import { appDb } from "../db/client";
import {
  getDividends,
  listSymbolsToRefreshDividends,
  setDividends,
} from "../db/queries/us-dividends";
import { currentUsListings } from "../db/queries/us-securities";
import { transactions } from "../db/schema";
import { type DividendFetch, fetchDividends } from "../market/corporate-actions";
import { fetchSetDividends } from "../market/providers/yahoo";
import { isSetTicker } from "../market/set-symbols";
import { tickerKey } from "../market/sources";
import { mapPool } from "./map-pool";

export interface RefreshDividendsResult {
  selected: number;
  withDividends: number;
  /** Symbols whose fetch failed / had no creds — left stale to retry. */
  errored: number;
}

export interface RefreshDividendsOptions {
  limit?: number;
  symbols?: string[];
  staleBefore?: string;
  fetchedAt?: string;
  concurrency?: number;
  /** Fetched ahead of, and beyond, the popular `limit`. Test seam; ignored when
   * `symbols` is given. Defaults to {@link listLedgerSecurities}. */
  listHeld?: () => string[];
  /** Test seam; defaults to the live fetch. */
  getDividendsFor?: (symbol: string) => Promise<DividendFetch>;
}

/** Yahoo refuses bursts, so SET stocks are asked for one at a time. */
const fetchFor = (symbol: string): Promise<DividendFetch> =>
  isSetTicker(symbol) ? fetchSetDividends(symbol) : fetchDividends(symbol);

/** Every stock and ETF in anyone's ledger, sold ones included: a dividend can be owed on
 * shares sold since. Read directly, as a batch job covers all users. */
export function listLedgerSecurities(): string[] {
  const held = appDb
    .selectDistinct({ ticker: transactions.ticker })
    .from(transactions)
    .where(eq(transactions.quoteSource, "market"))
    .all()
    .map((r) => tickerKey(r.ticker));
  // A renamed ticker's dividends are listed under its current symbol.
  const us = [...currentUsListings(held.filter((t) => !isSetTicker(t))).values()];
  return [...new Set([...held.filter(isSetTicker), ...us.map((u) => tickerKey(u.currentSymbol))])];
}

export async function refreshDividends(
  opts: RefreshDividendsOptions = {},
): Promise<RefreshDividendsResult> {
  const fetchedAt = opts.fetchedAt ?? new Date().toISOString();
  const limit = opts.limit ?? 50;
  const symbols = opts.symbols ?? [
    ...new Set([
      ...(opts.listHeld ?? listLedgerSecurities)(),
      ...listSymbolsToRefreshDividends(limit, { staleBefore: opts.staleBefore }).map(tickerKey),
    ]),
  ];
  if (symbols.length === 0) return { selected: 0, withDividends: 0, errored: 0 };

  const get = opts.getDividendsFor ?? fetchFor;
  let withDividends = 0;
  let errored = 0;
  const refreshOne = async (symbol: string) => {
    // Per-symbol isolation: `mapPool` propagates a throw, so before this an
    // unexpected error on ONE symbol aborted the entire nightly run and left every
    // symbol behind it unrefreshed. One bad symbol should cost one symbol.
    try {
      const res = await get(symbol);
      if (!res.fetched) {
        // No creds / transient failure — don't cache (an empty would wrongly read as
        // "no dividends"); leave it stale so the next run / JIT open retries.
        errored++;
        return;
      }
      // Yahoo sends a SET stock's whole history, so an empty one for a payer is a broken
      // answer. Alpaca is asked for a few years, which a former payer's can truly leave empty.
      if (
        isSetTicker(symbol) &&
        res.dividends.length === 0 &&
        getDividends(symbol).dividends.length > 0
      ) {
        errored++;
        return;
      }
      // A 2xx, even if empty (a genuine non-payer) → cache + stamp.
      setDividends(symbol, res.dividends, fetchedAt, res.splits);
      if (res.dividends.length > 0) withDividends++;
    } catch (err) {
      errored++;
      console.error(`refresh-dividends: ${symbol} failed —`, err);
    }
  };
  await Promise.all([
    mapPool(symbols.filter(isSetTicker), 1, refreshOne),
    mapPool(
      symbols.filter((s) => !isSetTicker(s)),
      opts.concurrency ?? 4,
      refreshOne,
    ),
  ]);
  return { selected: symbols.length, withDividends, errored };
}

/**
 * JIT fill on detail open: fetch now if the symbol's dividends are missing or
 * older than `maxAgeDays` (default 7 — dividends change more often than holdings),
 * else no-op.
 */
export async function ensureDividends(
  symbol: string,
  opts: {
    maxAgeDays?: number;
    fetchedAt?: string;
    getDividendsFor?: RefreshDividendsOptions["getDividendsFor"];
  } = {},
): Promise<void> {
  const cur = getDividends(symbol);
  const maxAgeMs = (opts.maxAgeDays ?? 7) * 86_400_000;
  const fetchedAtMs = cur.fetchedAt ? Date.parse(cur.fetchedAt) : Number.NaN;
  const fresh = Number.isFinite(fetchedAtMs) && Date.now() - fetchedAtMs < maxAgeMs;
  if (cur.fetchedAt && fresh) return;
  await refreshDividends({
    symbols: [symbol],
    fetchedAt: opts.fetchedAt,
    getDividendsFor: opts.getDividendsFor,
  });
}
