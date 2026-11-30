import { beforeEach, describe, expect, it, vi } from "vitest";
import { runWithDbContext } from "@/lib/db/context";
import { fundQuotes } from "@/lib/db/schema";
import { makeTestDbContext } from "@/tests/db-helpers";
import type { Provider, SeriesRange } from "./providers/types";
import { quoteCacheKey, retiredClassTicker } from "./sources";

// A retired class (its code taken by a different fund) publishes no new NAV: its
// series is fetched once in full, whatever range the caller asks for, and then
// served from the cache without another upstream call. Synthetic ids only.

const calls: SeriesRange[] = [];
const provider: Provider = {
  id: "stub",
  matches: () => true,
  fetchSeries: async (ticker, range) => {
    calls.push(range);
    return {
      quote: { ticker, name: ticker, currency: "THB", price: 12, previousClose: 11, asOfUnix: 0 },
      series: [
        { t: Date.UTC(2025, 0, 2) / 1000, close: 11 },
        { t: Date.UTC(2025, 0, 3) / 1000, close: 12 },
      ],
    };
  },
};
vi.mock("./registry", () => ({ resolveProviderChain: () => [provider] }));

const { getCachedSeries } = await import("./cache");

const RETIRED = retiredClassTicker("P-OLD", "main");
const KEY = quoteCacheKey("thai_mutual_fund", RETIRED);

let ctx: ReturnType<typeof makeTestDbContext>;
beforeEach(() => {
  calls.length = 0;
  ctx = makeTestDbContext();
});
const run = <T>(fn: () => T) => runWithDbContext(ctx, fn) as T;

describe("getCachedSeries for a retired class", () => {
  it("fetches the full history once, even when a short range is asked", async () => {
    const first = await run(() => getCachedSeries("thai_mutual_fund", RETIRED, "1mo"));
    expect(calls).toEqual(["max"]);
    expect(first.quote?.price).toBe(12);
    // Asked again (even forced, as the market refresh does): served from the cache.
    await run(() => getCachedSeries("thai_mutual_fund", RETIRED, "6mo", "1d", true));
    await run(() => getCachedSeries("thai_mutual_fund", RETIRED, "1mo"));
    expect(calls).toEqual(["max"]);
  });

  it("deepens a moved series that was only cached shallowly, then stops", async () => {
    run(() =>
      ctx.marketDb
        .insert(fundQuotes)
        .values({ ticker: KEY, nav: 12, updatedAt: new Date().toISOString(), deepestRange: "6mo" })
        .run(),
    );
    await run(() => getCachedSeries("thai_mutual_fund", RETIRED, "1mo"));
    await run(() => getCachedSeries("thai_mutual_fund", RETIRED, "1mo"));
    expect(calls).toEqual(["max"]);
  });

  it("still refetches a live code past the freshness window as before", async () => {
    await run(() => getCachedSeries("thai_mutual_fund", "LIVE-CODE", "1mo"));
    await run(() => getCachedSeries("thai_mutual_fund", "LIVE-CODE", "1mo", "1d", true));
    expect(calls).toEqual(["1mo", "1mo"]);
  });
});
