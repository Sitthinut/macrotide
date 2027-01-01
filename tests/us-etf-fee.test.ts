import { beforeEach, describe, expect, it, vi } from "vitest";
import { runWithDbContext } from "@/lib/db/context";
import { createBucket } from "@/lib/db/queries/buckets";
import { listHoldings } from "@/lib/db/queries/holdings";
import { createHoldingViaLedger } from "@/lib/db/queries/project-holdings";
import { setUsSecurityTer } from "@/lib/db/queries/us-securities";
import { refreshUsSecurities } from "@/lib/jobs/refresh-us-securities";
import { makeTestDbContext } from "@/tests/db-helpers";

// The US catalog stores an ETF's expense ratio as a decimal fraction (0.0003 =
// 0.03%); holdings, blended fee and health work in percent points. Synthetic.

const h = vi.hoisted(() => ({ ctx: null as ReturnType<typeof makeTestDbContext> | null }));
function run<T>(fn: () => T | Promise<T>): Promise<T> {
  if (!h.ctx) throw new Error("no ctx");
  return runWithDbContext(h.ctx, fn) as Promise<T>;
}

const HEADER =
  "Nasdaq Traded|Symbol|Security Name|Listing Exchange|Market Category|ETF|Round Lot Size|Test Issue|Financial Status|CQS Symbol|NASDAQ Symbol|NextShares";
const etfLine = (symbol: string, name: string) =>
  `Y|${symbol}|${name}|P| |Y|100|N||${symbol}|${symbol}|N`;

beforeEach(() => {
  h.ctx = makeTestDbContext();
});

describe("US ETF fee on a holding", () => {
  it("reads the catalog's decimal fee as percent points, and keeps a fee the user set", async () => {
    await run(async () => {
      createBucket({
        id: "b1",
        name: "Core",
        typeLabel: "Free",
        icon: "circle",
        color: "#3b82f6",
        brokerage: "-",
        notes: null,
        goalText: null,
        targetModelId: null,
        targetAllocation: null,
      });
      await refreshUsSecurities({
        fetchText: async () =>
          [
            HEADER,
            etfLine("EXAMPLE-ETF", "Example Total Market ETF"),
            etfLine("EXAMPLE-ETF2", "Example Bond ETF"),
          ].join("\n"),
        figiBatch: 10,
        mapFigis: async () => new Map(),
        seenAt: "2026-12-17T00:00:00Z",
      });
      const fee = { ter: 0.0003, filedOn: "2026-04-28", checkedAt: "2026-12-17T01:00:00Z" };
      expect(setUsSecurityTer("EXAMPLE-ETF", fee)).toBe(1);
      expect(setUsSecurityTer("EXAMPLE-ETF2", fee)).toBe(1);

      createHoldingViaLedger({
        bucketId: "b1",
        ticker: "EXAMPLE-ETF",
        englishName: "Example",
        quoteSource: "market",
        units: 10,
        avgCost: 100,
      });
      createHoldingViaLedger({
        bucketId: "b1",
        ticker: "EXAMPLE-ETF2",
        englishName: "Example 2",
        quoteSource: "market",
        units: 10,
        avgCost: 100,
        ter: 0.5,
      });

      const byTicker = new Map(listHoldings("b1").map((x) => [x.ticker, x]));
      expect(byTicker.get("EXAMPLE-ETF")?.ter).toBeCloseTo(0.03, 10);
      expect(byTicker.get("EXAMPLE-ETF2")?.ter).toBe(0.5);
    });
  });
});
