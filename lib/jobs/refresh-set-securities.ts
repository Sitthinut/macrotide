// SET catalog refresh — upsert the directory of securities listed on the Stock Exchange
// of Thailand into `set_securities`, and flip the ones it no longer lists to 'delisted'
// (kept, so a held one still has its name). Runs with the US catalog refresh.

import "server-only";
import { markSetDelistedExcept, upsertSetSecurities } from "../db/queries/set-securities";
import { fetchSetDirectory, type SetListing } from "../market/set-directory";

/** The exchange lists about 900 companies: a shorter answer is a broken one. */
const FEWEST_LISTINGS = 500;

export interface RefreshSetSecuritiesResult {
  upserted: number;
  delisted: number;
}

export async function refreshSetSecurities(
  opts: { fetchDirectory?: () => Promise<SetListing[]>; seenAt?: string; fewest?: number } = {},
): Promise<RefreshSetSecuritiesResult> {
  const listings = await (opts.fetchDirectory ?? fetchSetDirectory)();
  if (listings.length < (opts.fewest ?? FEWEST_LISTINGS)) {
    throw new Error(`SET directory sent only ${listings.length} listings — keeping the last one`);
  }
  const seenAt = opts.seenAt ?? new Date().toISOString();
  return {
    upserted: upsertSetSecurities(listings, seenAt),
    delisted: markSetDelistedExcept(seenAt),
  };
}
