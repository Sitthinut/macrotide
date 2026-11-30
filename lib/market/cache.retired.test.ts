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
// Tickers the stub has nothing for (a fund the SEC no longer serves), and tickers
// whose fetch fails outright (an outage).
const unavailable = new Set<string>();
const failing = new Set<string>();
const provider: Provider = {
  id: "stub",
  matches: () => true,
  fetchSeries: async (ticker, range) => {
    calls.push(range);
    if (unavailable.has(ticker)) throw new Error(`No NAV data returned for ${ticker}`);
    if (failing.has(ticker)) throw new Error("HTTP 503 from the SEC API");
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

describe("getCachedSeries for a retired class the SEC has nothing for", () => {
  it("records the empty full fetch and stops asking when something is cached", async () => {
    const ticker = retiredClassTicker("P-GONE", "main");
    unavailable.add(ticker);
    run(() =>
      ctx.marketDb
        .insert(fundQuotes)
        .values({
          ticker: quoteCacheKey("thai_mutual_fund", ticker),
          nav: 9,
          updatedAt: "2026-01-01",
          deepestRange: "6mo",
        })
        .run(),
    );
    const out = await run(() => getCachedSeries("thai_mutual_fund", ticker, "6mo"));
    expect(out.quote?.price).toBe(9); // stale value served, not an error
    const depth = run(
      () =>
        ctx.marketDb
          .select()
          .from(fundQuotes)
          .all()
          .find((q) => q.ticker === quoteCacheKey("thai_mutual_fund", ticker))?.deepestRange,
    );
    expect(depth).toBe("max");
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(Date.now() + 8 * 24 * 60 * 60_000); // past every backoff
      await run(() => getCachedSeries("thai_mutual_fund", ticker, "6mo"));
    } finally {
      vi.useRealTimers();
    }
    expect(calls).toEqual(["max"]);
  });

  it("does not treat an outage as the one full attempt", async () => {
    const ticker = retiredClassTicker("P-OUTAGE", "main");
    const key = quoteCacheKey("thai_mutual_fund", ticker);
    failing.add(ticker);
    run(() =>
      ctx.marketDb
        .insert(fundQuotes)
        .values({ ticker: key, nav: 9, updatedAt: "2026-01-01", deepestRange: "6mo" })
        .run(),
    );
    await run(() => getCachedSeries("thai_mutual_fund", ticker, "6mo"));
    const depth = run(
      () =>
        ctx.marketDb
          .select()
          .from(fundQuotes)
          .all()
          .find((q) => q.ticker === key)?.deepestRange,
    );
    expect(depth).toBe("6mo");
  });

  it("backs off for days, not minutes, when nothing is cached", async () => {
    const ticker = retiredClassTicker("P-NEVER", "main");
    unavailable.add(ticker);
    await expect(run(() => getCachedSeries("thai_mutual_fund", ticker, "6mo"))).rejects.toThrow();
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(Date.now() + 60 * 60_000); // an hour later: still backing off
      await expect(run(() => getCachedSeries("thai_mutual_fund", ticker, "6mo"))).rejects.toThrow(
        /backing off/,
      );
    } finally {
      vi.useRealTimers();
    }
    expect(calls).toEqual(["max"]);
  });

  it("freezes only Thai fund tickers, not an @-prefixed symbol of another source", async () => {
    await run(() => getCachedSeries("market", "@SOMETHING/X", "1mo"));
    expect(calls).toEqual(["1mo"]);
  });
});
