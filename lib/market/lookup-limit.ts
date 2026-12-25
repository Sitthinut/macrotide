import "server-only";
import { clientIp, type RateLimitConfig, rateLimit, sharedRateLimit } from "@/lib/api/rate-limit";
import { getDbContext } from "@/lib/db/context";
import { requestInfo } from "@/lib/request-info";

// The market data providers' free quotas are shared by everyone here, and a price
// fetched once serves everyone for a day. So only fetching one nobody has yet counts.
const HOUR_MS = 60 * 60_000;
/** A portfolio of hundreds of holdings, opened for the first time, fits. */
export const USER_LOOKUPS: RateLimitConfig = {
  scope: "market-lookup",
  limit: 500,
  windowMs: HOUR_MS,
};
const DEMO_LOOKUPS_ALL: RateLimitConfig = {
  scope: "market-lookup-demo",
  limit: 500,
  windowMs: HOUR_MS,
};
/** One address's part of what all demos may fetch. */
const DEMO_LOOKUPS: RateLimitConfig = {
  scope: "market-lookup-demo-address",
  limit: 100,
  windowMs: HOUR_MS,
};

/**
 * Count one fetch from a provider for whoever is asking, and say whether they may make
 * it. The app's own jobs always may.
 */
export function mayFetchMarketData(): boolean {
  const { userId, isDemo, sessionId } = getDbContext();
  if (userId) return rateLimit(userId, USER_LOOKUPS).ok;
  if (!isDemo) return true;
  const ip = requestInfo.getStore()?.ip;
  const key = ip ? clientIp({ headers: new Headers({ "cf-connecting-ip": ip }) }) : sessionId;
  return sharedRateLimit(DEMO_LOOKUPS_ALL, [{ key, cfg: DEMO_LOOKUPS }]).ok;
}
