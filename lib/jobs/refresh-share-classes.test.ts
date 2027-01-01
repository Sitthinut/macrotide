// Tests for the share-class refresh: which fund keeps a code several SEC profiles
// claim, and that a re-run changes nothing. Real in-memory databases, a made-up
// profile feed, synthetic codes only. What a handover does to holdings is covered in
// tests/fund-code-handover.test.ts.

import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ feed: [] as unknown[] }));
vi.mock("../market/providers/sec-thailand", async (orig) => ({
  ...(await orig<typeof import("../market/providers/sec-thailand")>()),
  enumerateShareClasses: async () => h.feed,
}));

import { eq } from "drizzle-orm";
import { makeTestDbContext } from "@/tests/db-helpers";
import { type DbContext, runWithDbContext } from "../db/context";
import { fundCatalog, fundFees, fundQuotes, fundShareClasses, navHistory } from "../db/schema";
import { quoteCacheKey, retiredClassTicker } from "../market/sources";
import { refreshShareClasses } from "./refresh-share-classes";

let ctx: DbContext;
beforeEach(() => {
  ctx = makeTestDbContext();
  h.feed = [];
});

type FundSeed = { status?: "active" | "inactive"; regisDate?: string; initDate?: string };
function seedFund(projId: string, abbrName: string, over: FundSeed = {}) {
  ctx.marketDb
    .insert(fundCatalog)
    .values({ projId, abbrName, ...over })
    .run();
}
const profile = (proj_id: string, proj_abbr_name: string, fund_class_name = "main") => ({
  proj_id,
  proj_abbr_name,
  fund_class_name,
});
async function refresh(feed: unknown[]) {
  h.feed = feed;
  return runWithDbContext(ctx, () => refreshShareClasses());
}
const ownerOf = (ticker: string) =>
  ctx.marketDb.select().from(fundShareClasses).where(eq(fundShareClasses.ticker, ticker)).get()
    ?.projId;

describe("a code that several funds claim", () => {
  const CLOSED = profile("P-CLOSED", "REUSED");
  const ACTIVE = profile("P-ACTIVE", "REUSED");
  const orders = [
    { name: "closed fund first", feed: [CLOSED, ACTIVE] },
    { name: "active fund first", feed: [ACTIVE, CLOSED] },
  ];

  it.each(orders)("goes to the active fund ($name)", async ({ feed }) => {
    seedFund("P-CLOSED", "REUSED", { status: "inactive" });
    seedFund("P-ACTIVE", "REUSED");
    await refresh(feed);
    expect(ownerOf("REUSED")).toBe("P-ACTIVE");
  });

  it.each(orders)("moves from a closed fund that already holds it ($name)", async ({ feed }) => {
    seedFund("P-CLOSED", "REUSED", { status: "active" });
    await refresh([CLOSED]);
    const code = quoteCacheKey("thai_mutual_fund", "REUSED");
    ctx.marketDb.insert(navHistory).values({ ticker: code, date: "2026-01-05", nav: 10 }).run();

    ctx.marketDb.update(fundCatalog).set({ status: "inactive" }).run();
    seedFund("P-ACTIVE", "REUSED");
    await refresh(feed);

    expect(ownerOf("REUSED")).toBe("P-ACTIVE");
    const old = ctx.marketDb
      .select()
      .from(fundShareClasses)
      .where(eq(fundShareClasses.projId, "P-CLOSED"))
      .get();
    expect(old?.ticker).toBeNull(); // retired, not deleted
    expect(ctx.marketDb.select().from(navHistory).all()).toEqual([
      expect.objectContaining({
        ticker: quoteCacheKey("thai_mutual_fund", retiredClassTicker("P-CLOSED", "main")),
        nav: 10,
      }),
    ]);
  });

  it("changes nothing on a second run, whatever the order", async () => {
    seedFund("P-CLOSED", "REUSED", { status: "active" });
    await refresh([CLOSED]);
    const code = quoteCacheKey("thai_mutual_fund", "REUSED");
    ctx.marketDb.insert(navHistory).values({ ticker: code, date: "2026-01-05", nav: 10 }).run();
    ctx.marketDb
      .insert(fundQuotes)
      .values({ ticker: code, nav: 10, updatedAt: "2026-01-05" })
      .run();
    ctx.marketDb.update(fundCatalog).set({ status: "inactive" }).run();
    seedFund("P-ACTIVE", "REUSED");
    await refresh([CLOSED, ACTIVE]);
    // The new fund's own prices arrive under the code.
    ctx.marketDb.insert(navHistory).values({ ticker: code, date: "2026-06-01", nav: 50 }).run();

    const state = () => ({
      classes: ctx.marketDb
        .select()
        .from(fundShareClasses)
        .all()
        .map(({ updatedAt: _, ...c }) => c),
      nav: ctx.marketDb.select().from(navHistory).all(),
      quotes: ctx.marketDb.select().from(fundQuotes).all(),
    });
    const before = state();
    expect(before.classes).toHaveLength(2);
    await refresh([CLOSED, ACTIVE]);
    expect(state()).toEqual(before);
    await refresh([ACTIVE, CLOSED]);
    expect(state()).toEqual(before);
  });

  describe.each(["active", "inactive"] as const)("two %s funds", (status) => {
    const A = profile("P-A", "SHARED");
    const B = profile("P-B", "SHARED");

    it.each([{ feed: [A, B] }, { feed: [B, A] }])(
      "stays with the fund that already holds it",
      async ({ feed }) => {
        seedFund("P-A", "SHARED", { status, regisDate: "2020-01-01" });
        await refresh([A]);
        seedFund("P-B", "SHARED", { status, regisDate: "2024-01-01" });
        await refresh(feed);
        expect(ownerOf("SHARED")).toBe("P-A");
      },
    );

    it.each([{ feed: [A, B] }, { feed: [B, A] }])(
      "goes to the latest registered when nobody holds it",
      async ({ feed }) => {
        seedFund("P-A", "SHARED", { status, regisDate: "2024-01-01" });
        seedFund("P-B", "SHARED", { status, regisDate: "2020-01-01" });
        await refresh(feed);
        expect(ownerOf("SHARED")).toBe("P-A");
      },
    );

    it.each([{ feed: [A, B] }, { feed: [B, A] }])(
      "falls back to the project id when the dates don't tell them apart",
      async ({ feed }) => {
        seedFund("P-A", "SHARED", { status });
        seedFund("P-B", "SHARED", { status });
        await refresh(feed);
        expect(ownerOf("SHARED")).toBe("P-B");
      },
    );
  });

  it("a partial feed that misses the active fund doesn't hand the code back", async () => {
    seedFund("P-CLOSED", "REUSED", { status: "inactive" });
    seedFund("P-ACTIVE", "REUSED");
    await refresh([ACTIVE]);
    await refresh([CLOSED]);
    expect(ownerOf("REUSED")).toBe("P-ACTIVE");
  });

  it.each(["active", "inactive"] as const)(
    "a partial feed doesn't move a code between two %s funds",
    async (status) => {
      seedFund("P-A", "SHARED", { status });
      seedFund("P-B", "SHARED", { status });
      await refresh([profile("P-A", "SHARED")]);
      await refresh([profile("P-B", "SHARED")]);
      expect(ownerOf("SHARED")).toBe("P-A");
    },
  );

  it("a feed cut inside the active fund's classes doesn't hand a code to a closed fund", async () => {
    seedFund("P-ACTIVE", "FAMILY");
    seedFund("P-CLOSED", "FAMILY-A", { status: "inactive" });
    const a = profile("P-ACTIVE", "FAMILY", "FAMILY-A");
    const b = profile("P-ACTIVE", "FAMILY", "FAMILY-B");
    await refresh([a, b]);
    await refresh([b, profile("P-CLOSED", "FAMILY-A")]);
    expect(ownerOf("FAMILY-A")).toBe("P-ACTIVE");
  });

  it("a code whose class its fund no longer lists is free to take", async () => {
    seedFund("P-A", "SHARED");
    seedFund("P-B", "SHARED");
    await refresh([profile("P-A", "SHARED")]);
    await refresh([profile("P-A", "FAMILY", "FAMILY-A"), profile("P-B", "SHARED")]);
    expect(ownerOf("SHARED")).toBe("P-B");
  });

  it("a code the active fund has given up is free to take", async () => {
    seedFund("P-CLOSED", "REUSED", { status: "inactive" });
    seedFund("P-ACTIVE", "REUSED");
    await refresh([ACTIVE]);
    await refresh([CLOSED, profile("P-ACTIVE", "RENAMED")]);
    expect(ownerOf("REUSED")).toBe("P-CLOSED");
    expect(ownerOf("RENAMED")).toBe("P-ACTIVE");
  });
});

describe("a class's current fee", () => {
  it.each([
    { name: "the rate charged", actualRatePct: 0.8, rateCeilingPct: 1.5, expected: 0.8 },
    {
      name: "unknown, not the maximum, with no rate",
      actualRatePct: null,
      rateCeilingPct: 1.5,
      expected: null,
    },
    {
      name: "unknown, not the maximum, for a rate of 0",
      actualRatePct: 0,
      rateCeilingPct: 1.5,
      expected: null,
    },
    { name: "nothing when both are 0", actualRatePct: 0, rateCeilingPct: 0, expected: null },
  ])("is $name", async ({ actualRatePct, rateCeilingPct, expected }) => {
    seedFund("P-FEE", "FEE-FUND");
    ctx.marketDb
      .insert(fundFees)
      .values({
        projId: "P-FEE",
        fundClassName: "main",
        feeType: "total_expense",
        feeTypeRaw: "Total Fee and Expense",
        periodStart: "2026-01-01",
        actualRatePct,
        rateCeilingPct,
      })
      .run();
    await refresh([profile("P-FEE", "FEE-FUND")]);
    expect(ctx.marketDb.select().from(fundShareClasses).get()?.currentTer).toBe(expected);
  });
});
