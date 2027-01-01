import { describe, expect, it, vi } from "vitest";
import { getMarketDb, runWithDbContext } from "@/lib/db/context";
import { getUsSecurity } from "@/lib/db/queries/us-securities";
import * as schema from "@/lib/db/schema";
import type { EtfFeeResult } from "@/lib/market/etf-expense";
import { makeTestDbContext } from "@/tests/db-helpers";
import { ensureEtfFee, refreshEtfFees } from "./refresh-etf-fees";

const inDb = (fn: () => Promise<void>) => runWithDbContext(makeTestDbContext(), fn);

const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString();

function etf(symbol: string, over: Partial<typeof schema.usSecurities.$inferInsert> = {}) {
  getMarketDb()
    .insert(schema.usSecurities)
    .values({ symbol, name: `Example ${symbol} ETF`, securityType: "etf", ...over })
    .run();
}

function feederInto(master: string, country = "สหรัฐอเมริกา") {
  getMarketDb()
    .insert(schema.fundCatalog)
    .values({
      projId: `P-${master}`,
      englishName: "Example Feeder",
      status: "active",
      isFeederFund: true,
      feederMasterFund: master,
      feederFundCountry: country,
    } as typeof schema.fundCatalog.$inferInsert)
    .run();
}

const ok = (ter: number, filedOn = "2026-04-28"): EtfFeeResult => ({ status: "ok", ter, filedOn });

describe("refreshEtfFees", () => {
  it("reads the ETFs feeders invest in first, and comes back to none of them for a month", () =>
    inDb(async () => {
      etf("POPULAR", { popularityScore: 1 });
      etf("RECENT", { popularityScore: 1, terCheckedAt: daysAgo(10) });
      etf("OLDREAD", { terCheckedAt: daysAgo(40) });
      etf("UNREAD");
      etf("MASTER");
      etf("ABROAD", { name: "Example Abroad ETF" });
      feederInto("กองทุน Example MASTER ETF");
      feederInto("Example Abroad ETF", "ไอร์แลนด์");
      const seen: string[] = [];
      const readFee = async (s: string): Promise<EtfFeeResult> => {
        seen.push(s);
        return ok(0.0015);
      };
      await refreshEtfFees({ limit: 3, concurrency: 1, readFee });
      expect(seen.slice(0, 2)).toEqual(["MASTER", "POPULAR"]);
      await refreshEtfFees({ limit: 3, concurrency: 1, readFee });
      // Each once: what has been read makes room for the rest.
      expect([...seen].sort()).toEqual(["ABROAD", "MASTER", "OLDREAD", "POPULAR", "UNREAD"]);
    }));

  it("doesn't wait for the ETF's holdings, and dates the fee", () =>
    inDb(async () => {
      etf("AAA", { holdingsFetchedAt: null });
      const r = await refreshEtfFees({ symbols: ["AAA"], readFee: async () => ok(0.0018) });
      expect(r).toEqual({ selected: 1, withFee: 1, withoutFee: 0, errored: 0 });
      expect(getUsSecurity("AAA")).toMatchObject({ ter: 0.0018, terFiledOn: "2026-04-28" });
      expect(getUsSecurity("AAA")?.terCheckedAt).toBeTruthy();
    }));

  it("leaves an ETF alone when SEC can't be read, so the next run tries again", () =>
    inDb(async () => {
      etf("AAA", { ter: 0.002 });
      const r = await refreshEtfFees({
        symbols: ["AAA"],
        readFee: async () => ({ status: "error" }),
      });
      expect(r.errored).toBe(1);
      expect(getUsSecurity("AAA")).toMatchObject({ ter: 0.002, terCheckedAt: null });
    }));

  it("drops a fee no filing backs, and keeps one from a dated prospectus", () =>
    inDb(async () => {
      etf("UNDATED", { ter: 0.002 });
      etf("DATED", { ter: 0.003, terFiledOn: "2025-04-28" });
      await refreshEtfFees({
        symbols: ["UNDATED", "DATED"],
        readFee: async () => ({ status: "none" }),
      });
      expect(getUsSecurity("UNDATED")?.ter).toBeNull();
      expect(getUsSecurity("DATED")).toMatchObject({ ter: 0.003, terFiledOn: "2025-04-28" });
    }));
});

describe("ensureEtfFee", () => {
  it("reads once, then not again while fresh", () =>
    inDb(async () => {
      etf("AAA");
      const readFee = vi.fn(async () => ok(0.0018));
      await ensureEtfFee("AAA", readFee);
      await ensureEtfFee("AAA", readFee);
      expect(readFee).toHaveBeenCalledTimes(1);
    }));
});
