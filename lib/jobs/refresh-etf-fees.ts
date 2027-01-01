// US ETF fee refresh: each ETF's expense ratio from its SEC prospectus.
//
// Kept apart from the holdings refresh, which waits on a different filing: an ETF too new
// to have published its holdings, or whose holdings can't be read, still has a fee. ETFs
// that Thai feeder funds invest in go first, since a feeder has no all-in cost without it.

import "server-only";
import { feederMasterSymbols } from "../db/queries/fund-facts";
import {
  getUsSecurity,
  listEtfsToRefreshFees,
  setUsSecurityTer,
} from "../db/queries/us-securities";
import { type EtfFeeResult, etfFeeReader } from "../market/etf-expense";
import { mapPool } from "./map-pool";

/** A prospectus is yearly, but a supplement can change the fee at any time. */
const STALE_DAYS = 30;
const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();

type ReadFee = (symbol: string) => Promise<EtfFeeResult>;

export interface RefreshEtfFeesOptions {
  /** Max ETFs this run (default 150). */
  limit?: number;
  /** Explicit symbols (overrides the selection). */
  symbols?: string[];
  /** SEC reads are spaced out process-wide, so this bounds memory, not the rate. */
  concurrency?: number;
  /** Test seam; defaults to the live SEC reader. */
  readFee?: ReadFee;
}

export interface RefreshEtfFeesResult {
  selected: number;
  withFee: number;
  /** SEC was read and gives no fee for the ETF. */
  withoutFee: number;
  /** SEC couldn't be read: left unstamped, so the next run tries again. */
  errored: number;
}

export async function refreshEtfFees(
  opts: RefreshEtfFeesOptions = {},
): Promise<RefreshEtfFeesResult> {
  const symbols =
    opts.symbols ??
    listEtfsToRefreshFees(opts.limit ?? 150, {
      staleBefore: daysAgo(STALE_DAYS),
      first: feederMasterSymbols(),
    });
  const readFee = opts.readFee ?? etfFeeReader();
  const result = { selected: symbols.length, withFee: 0, withoutFee: 0, errored: 0 };
  await mapPool(symbols, opts.concurrency ?? 4, async (symbol) => {
    const fee = await readFee(symbol);
    if (fee.status === "error") {
      result.errored++;
      return;
    }
    const found = fee.status === "ok";
    setUsSecurityTer(symbol, {
      ter: found ? fee.ter : null,
      filedOn: found ? fee.filedOn : null,
      checkedAt: new Date().toISOString(),
    });
    if (found) result.withFee++;
    else result.withoutFee++;
  });
  return result;
}

/** Read one ETF's fee on detail open, unless it was read lately. */
export async function ensureEtfFee(symbol: string, readFee?: ReadFee): Promise<void> {
  const checkedAt = getUsSecurity(symbol)?.terCheckedAt;
  if (checkedAt && checkedAt >= daysAgo(STALE_DAYS)) return;
  await refreshEtfFees({ symbols: [symbol], readFee });
}
