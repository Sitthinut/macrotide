// Dividend-history queries — the detail page's dividend list, the missing-dividends
// check, and the freshness used for bounded/JIT refresh. US rows come from Alpaca
// corporate actions under their symbol, SET rows from Yahoo under their ticker (PTT.BK).

import "server-only";
import { and, asc, eq, sql } from "drizzle-orm";
import type { StockSplit, UsDividend } from "../../market/corporate-actions";
import { isSetTicker, setCodeOf } from "../../market/set-symbols";
import { tickerKey } from "../../market/sources";
import { getMarketDb } from "../context";
import { setSecurities, stockSplits, usDividends, usSecurities } from "../schema";

export type UsDividendRow = typeof usDividends.$inferSelect;

export interface DividendHistory {
  fetchedAt: string | null;
  dividends: UsDividendRow[];
}

/**
 * The identity of a PAYMENT, used to collapse the feed's restatements without
 * losing genuine same-day pairs.
 *
 * Alpaca sometimes reports one dividend twice with a corrected payable date
 * (QQQ 2022-09-19: same rate, same record date, payable 09-23 and 10-31) — one
 * payment, counted twice, would inflate trailing yield. But a regular and a
 * supplemental dividend also share an ex-date and are two real payments. Ex-date
 * plus record date plus amount plus the special flag separates them: the
 * restatement matches on all four, the pair differs in amount or in `special`.
 * Payable date is deliberately excluded — it is the field that gets corrected.
 */
const paymentIdentity = (d: UsDividend) =>
  `${d.exDate}|${d.recordDate ?? ""}|${d.cashAmount}|${d.special ? 1 : 0}`;

/** Replace a symbol's dividend rows (and splits, when given) + stamp
 * `dividends_fetched_at`. Atomic. */
export function setDividends(
  symbol: string,
  dividends: UsDividend[],
  fetchedAt: string,
  splits?: StockSplit[],
): number {
  const key = tickerKey(symbol);
  if (!key) return 0;
  const db = getMarketDb();
  const seen = new Set<string>();
  const rows = dividends
    .filter((d) => {
      const id = paymentIdentity(d);
      if (seen.has(id)) return false;
      seen.add(id);
      return true;
    })
    .map((d) => ({
      symbol: key,
      exDate: d.exDate,
      payableDate: d.payableDate,
      recordDate: d.recordDate,
      cashAmount: d.cashAmount,
      special: d.special,
    }));
  db.transaction((tx) => {
    tx.delete(usDividends).where(eq(usDividends.symbol, key)).run();
    const CHUNK = 200;
    for (let i = 0; i < rows.length; i += CHUNK) {
      tx.insert(usDividends)
        .values(rows.slice(i, i + CHUNK))
        .run();
    }
    if (splits) {
      tx.delete(stockSplits).where(eq(stockSplits.symbol, key)).run();
      for (const s of splits)
        tx.insert(stockSplits)
          .values({ symbol: key, ...s })
          .onConflictDoNothing()
          .run();
    }
    if (isSetTicker(key))
      tx.update(setSecurities)
        .set({ dividendsFetchedAt: fetchedAt })
        .where(eq(setSecurities.code, setCodeOf(key)))
        .run();
    else
      tx.update(usSecurities)
        .set({ dividendsFetchedAt: fetchedAt })
        .where(sql`UPPER(${usSecurities.symbol}) = ${key}`)
        .run();
  });
  return rows.length;
}

/** A symbol's dividend history (newest ex-date first) + when it was fetched. */
export function getDividends(symbol: string): DividendHistory {
  const key = tickerKey(symbol);
  if (!key) return { fetchedAt: null, dividends: [] };
  const db = getMarketDb();
  const dividends = db
    .select()
    .from(usDividends)
    .where(eq(usDividends.symbol, key))
    .orderBy(sql`${usDividends.exDate} DESC`)
    .all();
  const meta = isSetTicker(key)
    ? db
        .select({ fetchedAt: setSecurities.dividendsFetchedAt })
        .from(setSecurities)
        .where(eq(setSecurities.code, setCodeOf(key)))
        .get()
    : db
        .select({ fetchedAt: usSecurities.dividendsFetchedAt })
        .from(usSecurities)
        .where(sql`UPPER(${usSecurities.symbol}) = ${key}`)
        .get();
  return { fetchedAt: meta?.fetchedAt ?? null, dividends };
}

/** A symbol's known splits, oldest first. */
export function getSplits(symbol: string): StockSplit[] {
  return getMarketDb()
    .select({ exDate: stockSplits.exDate, ratio: stockSplits.ratio })
    .from(stockSplits)
    .where(eq(stockSplits.symbol, tickerKey(symbol)))
    .orderBy(stockSplits.exDate)
    .all();
}

/** Active symbols whose dividends to refresh next — popularity/views, stalest first. */
export function listSymbolsToRefreshDividends(
  limit: number,
  opts: { staleBefore?: string } = {},
): string[] {
  const clauses = [eq(usSecurities.status, "active")];
  if (opts.staleBefore) {
    clauses.push(
      sql`(${usSecurities.dividendsFetchedAt} IS NULL OR ${usSecurities.dividendsFetchedAt} < ${opts.staleBefore})`,
    );
  }
  return getMarketDb()
    .select({ symbol: usSecurities.symbol })
    .from(usSecurities)
    .where(and(...clauses))
    .orderBy(
      sql`${usSecurities.popularityScore} DESC`,
      sql`${usSecurities.viewCount} DESC`,
      sql`${usSecurities.dividendsFetchedAt} IS NOT NULL`,
      asc(usSecurities.dividendsFetchedAt),
    )
    .limit(limit)
    .all()
    .map((r) => r.symbol);
}
