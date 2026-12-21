import "server-only";
// Which fund each Thai-fund ledger row is, derived on read (ADR 0007), and the
// position key it folds under. A row's position key is the ticker its fund's NAV is
// cached under (`navTickerFor`): the fund's current code, or a retired class's
// anchor-scoped ticker once another fund took its code. So two funds under one code
// fold as two positions, a renamed fund's rows under its old and new codes fold as
// one, and every fold prices a row under its own ticker. Nothing here is stored: the
// key follows the catalog and the ledger on every read.

import { tickerKey } from "@/lib/market/sources";
import { type FundFlag, type ResolvedBy, resolveFunds } from "@/lib/portfolio/fund-windows";
import { type FundUnderCode, listFundsUnderCode, navTickerFor } from "./funds";
import type { Transaction } from "./transactions";

/** What the fold read about a row's fund. */
export interface FundRead {
  /** The code the row was recorded under. */
  recordedTicker: string;
  /** The fund the row resolved to; null for a row no catalog fund covers. */
  projId: string | null;
  className: string | null;
  by: ResolvedBy | null;
  flag: FundFlag | null;
}

/** A ledger row whose `ticker` is its position key, with what was read about its fund. */
export type KeyedTransaction = Transaction & { fundRead?: FundRead };

const THAI = "thai_mutual_fund";

const foldOrder = (a: Transaction, b: Transaction) =>
  a.tradeDate.localeCompare(b.tradeDate) ||
  (a.createdAt ?? "").localeCompare(b.createdAt ?? "") ||
  a.id - b.id;

/** The position key of `fund` for rows recorded under `ticker`. */
export function positionKeyOf(ticker: string, fund: FundUnderCode): string {
  return navTickerFor({
    ticker,
    quoteSource: THAI,
    catalogProjId: fund.projId,
    catalogClassName: fund.className,
    catalogIsin: fund.symbol.isin,
  });
}

/**
 * Key every Thai-fund row by its fund: rows of one portfolio under one code are
 * resolved together, in date order, by ADR 0007's rule (a pick the data supports,
 * then the position a sell or payout acts on, then the date). Other rows pass
 * through. Returns a new array in the input order.
 */
export function keyByFund<T extends Transaction>(rows: readonly T[]): (T & KeyedTransaction)[] {
  const keyMemo = new Map<string, string>();
  const groups = new Map<string, T[]>();
  for (const r of rows) {
    // Already keyed (a caller keyed first to keep the read): never re-resolved.
    if (r.quoteSource !== THAI || (r as KeyedTransaction).fundRead) continue;
    const g = `${r.bucketId} ${tickerKey(r.ticker)}`;
    const list = groups.get(g);
    if (list) list.push(r);
    else groups.set(g, [r]);
  }
  const read = new Map<number, { key: string; fundRead: FundRead }>();
  for (const group of groups.values()) {
    const ticker = group[0].ticker;
    const funds = listFundsUnderCode(ticker);
    if (funds.length === 0) continue;
    const ordered = [...group].sort(foldOrder);
    const resolved = resolveFunds(funds, ordered);
    ordered.forEach((r, i) => {
      const { fund, by, flag } = resolved[i];
      const under = fund ? funds.find((f) => f.projId === fund.projId) : undefined;
      let key = r.ticker;
      if (under) {
        const memoKey = `${tickerKey(ticker)} ${under.projId}/${under.className}`;
        key = keyMemo.get(memoKey) ?? positionKeyOf(ticker, under);
        keyMemo.set(memoKey, key);
      }
      read.set(r.id, {
        key,
        fundRead: {
          recordedTicker: r.ticker,
          projId: under?.projId ?? null,
          className: under?.className ?? null,
          by: under ? by : null,
          flag,
        },
      });
    });
  }
  return rows.map((r) => {
    const got = read.get(r.id);
    return got ? { ...r, ticker: got.key, fundRead: got.fundRead } : r;
  });
}
