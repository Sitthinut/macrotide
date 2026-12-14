import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";

// Thai funds are THB: skip the network USD→THB lookup the FX converter would make.
vi.mock("@/lib/market/fx", async (orig) => ({
  ...(await orig<typeof import("@/lib/market/fx")>()),
  buildFxConverter: async () => ({ rateOn: () => 1, missing: new Set<string>() }),
}));
// The SEC, made up: the profile feed the class refresh reads, and the HTTP answers
// the NAV fetch gets. Both list the closed fund first.
vi.mock("@/lib/market/providers/sec-thailand", async (orig) => ({
  ...(await orig<typeof import("@/lib/market/providers/sec-thailand")>()),
  enumerateShareClasses: async () => h.feed,
}));
vi.mock("@/lib/market/providers/http", () => ({
  providerFetch: async (url: string) => {
    const u = new URL(url);
    const items = u.pathname.endsWith("/daily-info/nav")
      ? (h.secNav[u.searchParams.get("proj_id") ?? ""] ?? [])
      : u.searchParams.has("project_info")
        ? h.feed
        : [];
    return new Response(JSON.stringify({ items }), { status: 200 });
  },
}));

// The routes run in the test's own database.
vi.mock("@/lib/api/with-db", () => ({ withDb: (fn: () => unknown) => fn() }));

import { GET as getFundSeries } from "@/app/api/funds/[projId]/series/route";
import { runWithDbContext } from "@/lib/db/context";
import { createBucket, getBucket } from "@/lib/db/queries/buckets";
import { navTickerFor, resolveCatalogSymbol } from "@/lib/db/queries/funds";
import { listHeldQuoteKeys, listHeldQuoteRefs, listHoldings } from "@/lib/db/queries/holdings";
import { createHoldingViaLedger, reconcileHoldingCatalog } from "@/lib/db/queries/project-holdings";
import { listFundQuotes } from "@/lib/db/queries/quotes";
import { getHoldingValueSeries, getPortfolioSeries } from "@/lib/db/queries/series";
import { listHeldShareClassTickers, upsertShareClasses } from "@/lib/db/queries/share-classes";
import { insertTransactions, listTransactionsByBucket } from "@/lib/db/queries/transactions";
import {
  fundCatalog,
  fundQuotes,
  fundShareClasses,
  holdings as holdingsTable,
  navHistory,
} from "@/lib/db/schema";
import { refreshShareClasses } from "@/lib/jobs/refresh-share-classes";
import { getCachedSeries } from "@/lib/market/cache";
import { __resetSecThailandCache } from "@/lib/market/providers/sec-thailand";
import { fundLookupId, quoteCacheKey, retiredClassTicker } from "@/lib/market/sources";
import { adaptPortfolios } from "@/lib/portfolio/adapter";
import { sumPositions } from "@/lib/portfolio/lots";
import { computeTransactionAnalytics } from "@/lib/portfolio/transaction-analytics";
import { makeTestDbContext } from "@/tests/db-helpers";

// A fund code is a CURRENT claim: when a class gives it up, the code's new owner
// is the holding's successor only if it is the SAME fund (same proj_id). A
// different fund taking the code must never be priced, named or re-anchored as the
// old holding's fund: the old holding keeps its own last known NAV, and a new
// holding under the code prices at the new fund. Synthetic codes only.

const h = vi.hoisted(() => ({
  ctx: null as ReturnType<typeof makeTestDbContext> | null,
  feed: [] as Array<{ proj_id: string; proj_abbr_name: string; fund_class_name: string }>,
  secNav: {} as Record<string, Array<{ nav_date: string; last_val: number }>>,
}));
function ctx() {
  if (!h.ctx) throw new Error("no ctx");
  return h.ctx;
}
function run<T>(fn: () => T): T {
  return runWithDbContext(ctx(), fn) as T;
}

const BUCKET = {
  id: "b1",
  name: "Core",
  typeLabel: "Free",
  icon: "○",
  color: "#3b82f6",
  brokerage: "FNDQ",
  notes: null,
  goalText: null,
  targetModelId: null,
  targetAllocation: null,
};

function seedCatalog(
  projId: string,
  abbr: string,
  englishName: string,
  status: "active" | "inactive" = "active",
) {
  ctx().marketDb.insert(fundCatalog).values({ projId, abbrName: abbr, englishName, status }).run();
}

/** Hold `ticker` (anchored at creation to whichever class owns it then). */
function hold(ticker: string, bucketId = "b1", avgCost?: number) {
  createHoldingViaLedger({
    bucketId,
    ticker,
    englishName: "Original Fund",
    quoteSource: "thai_mutual_fund",
    units: 10,
    avgCost,
  });
}

/** Cache a NAV for `ticker` the way a provider fetch would. */
function cacheNav(ticker: string, nav: number, date = "2026-06-01") {
  const key = quoteCacheKey("thai_mutual_fund", ticker);
  ctx().marketDb.insert(fundQuotes).values({ ticker: key, nav, updatedAt: date }).run();
  ctx().marketDb.insert(navHistory).values({ ticker: key, date, nav }).run();
}

/** Every valuation of bucket `bucketId`'s single holding. */
async function valuations(bucketId: string) {
  const { holdingValue, refs, rows } = run(() => {
    const bucket = getBucket(bucketId);
    if (!bucket) throw new Error("no bucket");
    const [portfolio] = adaptPortfolios(
      [bucket],
      listHoldings(bucketId),
      listFundQuotes(listHeldQuoteKeys()),
    );
    return {
      holdingValue: portfolio.holdings[0]?.value,
      refs: listHeldQuoteRefs().map((r) => r.ticker),
      rows: listTransactionsByBucket(bucketId),
    };
  });
  const analytics = await runWithDbContext(ctx(), () =>
    computeTransactionAnalytics(rows, { asOf: "2026-07-01" }),
  );
  return {
    holdingValue,
    refs,
    marketValue: analytics.marketValue,
    estimated: analytics.estimatedPrices,
    irrUnavailable: analytics.irrUnavailable,
  };
}

function heldRow() {
  return ctx().appDb.select().from(holdingsTable).where(eq(holdingsTable.bucketId, "b1")).get();
}

/** A later ledger write in the bucket, which rebuilds the holdings projection. */
function buyMore(ticker: string) {
  insertTransactions([
    {
      bucketId: "b1",
      ticker,
      englishName: "Original Fund",
      quoteSource: "thai_mutual_fund",
      kind: "buy",
      tradeDate: "2026-06-02",
      units: 1,
      amount: 10,
      tradeCurrency: "THB",
      fxToThb: 1,
    },
  ]);
}

beforeEach(() => {
  h.ctx = makeTestDbContext();
  h.feed = [];
  h.secNav = {};
  run(() => createBucket(BUCKET));
});

describe("same fund: a single-class fund goes multi-class", () => {
  it("keeps pricing the holding under the code its own fund now files under a named class", () => {
    const out = run(() => {
      seedCatalog("P-SAME", "SAME-CODE", "Same Fund");
      upsertShareClasses([{ projId: "P-SAME", className: "main", ticker: "SAME-CODE" }]);
      hold("SAME-CODE");
      // The refresh moves the code onto a named class of the SAME fund, retiring
      // the "main" row the holding is anchored to.
      upsertShareClasses([{ projId: "P-SAME", className: "SAME-CODE", ticker: "SAME-CODE" }]);
      return {
        warm: listHeldShareClassTickers(),
        sym: resolveCatalogSymbol(heldRow() ?? { ticker: "" }),
      };
    });
    expect(out.warm.map((t) => [t.projId, t.ticker])).toEqual([["P-SAME", "SAME-CODE"]]);
    expect(out.sym).toMatchObject({ projId: "P-SAME", currentTicker: "SAME-CODE" });
  });
});

describe("different fund: a matured fixed-term fund's code is recycled for the next term", () => {
  function recycle() {
    seedCatalog("P-TERM1", "TERM-CODE", "Term One Fund", "inactive");
    upsertShareClasses([{ projId: "P-TERM1", className: "main", ticker: "TERM-CODE" }]);
    hold("TERM-CODE");
    // The next term registers under a new proj_id and takes the code; the old
    // fund's catalog row still carries it as its abbr.
    seedCatalog("P-TERM2", "TERM-CODE", "Term Two Fund");
    upsertShareClasses([{ projId: "P-TERM2", className: "main", ticker: "TERM-CODE" }]);
  }

  it("does not pre-warm or resolve the holding as the next term's fund", () => {
    const out = run(() => {
      recycle();
      return {
        warm: listHeldShareClassTickers(),
        sym: resolveCatalogSymbol(heldRow() ?? { ticker: "" }),
      };
    });
    // Warmed under its own retired class, never as the next term's fund.
    expect(out.warm.map((t) => [t.projId, t.ticker])).toEqual([
      ["P-TERM1", retiredClassTicker("P-TERM1", "main")],
    ]);
    expect(out.sym).toBeNull();
  });

  it("keeps the anchor and the holding's own name through reconcile and a later ledger write", () => {
    const out = run(() => {
      recycle();
      const reconciled = reconcileHoldingCatalog();
      buyMore("TERM-CODE");
      return { reconciled, row: heldRow(), listed: listHoldings("b1") };
    });
    expect(out.reconciled).toEqual({ promoted: 0, bound: 0 });
    expect(out.row?.catalogProjId).toBe("P-TERM1");
    expect(out.listed).toHaveLength(1);
    expect(out.listed[0].englishName).toBe("Original Fund");
  });
});

describe("different fund: a fund re-registers under a new proj_id", () => {
  function reregister() {
    seedCatalog("P-OLDREG", "REG-CODE", "Old Registration Fund", "inactive");
    upsertShareClasses([
      { projId: "P-OLDREG", className: "REG-CODE", ticker: "REG-CODE", isinCode: "XX0000000001" },
    ]);
    hold("REG-CODE");
    // The new registration carries the same code (and here even the same ISIN).
    seedCatalog("P-NEWREG", "REG-PARENT", "New Registration Fund");
    upsertShareClasses([
      { projId: "P-NEWREG", className: "REG-CODE", ticker: "REG-CODE", isinCode: "XX0000000001" },
    ]);
  }

  it("does not pre-warm or resolve the holding as the new registration", () => {
    const out = run(() => {
      reregister();
      return {
        anchor: heldRow()?.catalogIsin,
        warm: listHeldShareClassTickers(),
        sym: resolveCatalogSymbol(heldRow() ?? { ticker: "" }),
      };
    });
    expect(out.anchor).toBe("XX0000000001");
    expect(out.warm.map((t) => [t.projId, t.ticker])).toEqual([
      ["P-OLDREG", retiredClassTicker("P-OLDREG", "REG-CODE")],
    ]);
    expect(out.sym).toBeNull();
  });

  it("keeps the anchor and the holding's own name through reconcile and a later ledger write", () => {
    const out = run(() => {
      reregister();
      reconcileHoldingCatalog();
      buyMore("REG-CODE");
      return { row: heldRow(), listed: listHoldings("b1") };
    });
    expect(out.row?.catalogProjId).toBe("P-OLDREG");
    expect(out.listed[0].englishName).toBe("Original Fund");
  });
});

describe("an unanchored holding still follows its code", () => {
  it("pre-warms whichever class owns the code now", () => {
    const warm = run(() => {
      seedCatalog("P-FREE", "FREE-CODE", "Free Fund");
      upsertShareClasses([{ projId: "P-FREE", className: "main", ticker: "FREE-CODE" }]);
      hold("FREE-CODE");
      ctx()
        .appDb.update(holdingsTable)
        .set({ catalogProjId: null, catalogClassName: null, catalogIsin: null })
        .run();
      return listHeldShareClassTickers();
    });
    expect(warm.map((t) => t.ticker)).toEqual(["FREE-CODE"]);
    // Sanity: the class row really is the only owner.
    expect(
      run(() =>
        ctx()
          .marketDb.select()
          .from(fundShareClasses)
          .where(eq(fundShareClasses.ticker, "FREE-CODE"))
          .all(),
      ),
    ).toHaveLength(1);
  });
});

describe("NAV after a code changes hands", () => {
  it("same fund: keeps pricing at the fund's own NAV under the code", async () => {
    run(() => {
      seedCatalog("P-SAME", "SAME-CODE", "Same Fund");
      upsertShareClasses([{ projId: "P-SAME", className: "main", ticker: "SAME-CODE" }]);
      hold("SAME-CODE");
      cacheNav("SAME-CODE", 20);
      upsertShareClasses([{ projId: "P-SAME", className: "SAME-CODE", ticker: "SAME-CODE" }]);
    });
    const v = await valuations("b1");
    expect(v.refs).toEqual(["SAME-CODE"]);
    expect(v.holdingValue).toBe(200);
    expect(v.marketValue).toBe(200);
  });

  it("recycled code: the old holding keeps its last NAV; a new holding prices at the new fund", async () => {
    const retired = retiredClassTicker("P-TERM1", "main");
    run(() => {
      seedCatalog("P-TERM1", "TERM-CODE", "Term One Fund", "inactive");
      upsertShareClasses([{ projId: "P-TERM1", className: "main", ticker: "TERM-CODE" }]);
      hold("TERM-CODE");
      cacheNav("TERM-CODE", 12);
      seedCatalog("P-TERM2", "TERM-CODE", "Term Two Fund");
      upsertShareClasses([{ projId: "P-TERM2", className: "main", ticker: "TERM-CODE" }]);
      // The new term's own series lands under the code, now empty for it.
      cacheNav("TERM-CODE", 50, "2026-06-02");
      createBucket({ ...BUCKET, id: "b2", name: "New term" });
      hold("TERM-CODE", "b2");
    });

    const old = await valuations("b1");
    expect(run(() => listHoldings("b1")[0].navTicker)).toBe(retired);
    expect(old.holdingValue).toBe(120);
    expect(old.marketValue).toBe(120);
    expect(old.refs).toEqual(expect.arrayContaining([retired, "TERM-CODE"]));

    const series = await runWithDbContext(ctx(), () => getHoldingValueSeries("TERM-CODE", "max"));
    // The code's position covers both portfolios, each fund at its own NAV (120 + 500).
    expect(series.value.at(-1)?.value).toBe(620);

    const fresh = await valuations("b2");
    expect(run(() => heldRowIn("b2")?.catalogProjId)).toBe("P-TERM2");
    expect(fresh.holdingValue).toBe(500);
    expect(fresh.marketValue).toBe(500);
    // The new fund's series under the code starts clean: only its own NAV.
    expect(
      run(() =>
        ctx()
          .marketDb.select()
          .from(navHistory)
          .where(eq(navHistory.ticker, quoteCacheKey("thai_mutual_fund", "TERM-CODE")))
          .all()
          .map((r) => r.nav),
      ),
    ).toEqual([50]);
  });

  it("re-registration: the old holding keeps its last NAV, not the new registration's", async () => {
    run(() => {
      seedCatalog("P-OLDREG", "REG-CODE", "Old Registration Fund", "inactive");
      upsertShareClasses([{ projId: "P-OLDREG", className: "REG-CODE", ticker: "REG-CODE" }]);
      hold("REG-CODE");
      cacheNav("REG-CODE", 8);
      seedCatalog("P-NEWREG", "REG-PARENT", "New Registration Fund");
      upsertShareClasses([{ projId: "P-NEWREG", className: "REG-CODE", ticker: "REG-CODE" }]);
      cacheNav("REG-CODE", 30, "2026-06-02");
    });
    const v = await valuations("b1");
    expect(v.refs).toEqual([retiredClassTicker("P-OLDREG", "REG-CODE")]);
    expect(v.holdingValue).toBe(80);
    expect(v.marketValue).toBe(80);
  });

  it("derives a value-only balance from the retired class's own NAV", () => {
    const units = run(() => {
      seedCatalog("P-TERM1", "TERM-CODE", "Term One Fund", "inactive");
      upsertShareClasses([{ projId: "P-TERM1", className: "main", ticker: "TERM-CODE" }]);
      cacheNav("TERM-CODE", 12, "2026-05-01");
      // A ฿1,200 balance on a date the old fund's NAV was 12 → 100 units.
      insertTransactions([
        {
          bucketId: "b1",
          ticker: "TERM-CODE",
          englishName: "Original Fund",
          quoteSource: "thai_mutual_fund",
          kind: "opening",
          tradeDate: "2026-05-01",
          units: null,
          value: 1200,
          amount: 0,
          tradeCurrency: "THB",
          fxToThb: 1,
        },
      ]);
      seedCatalog("P-TERM2", "TERM-CODE", "Term Two Fund");
      upsertShareClasses([{ projId: "P-TERM2", className: "main", ticker: "TERM-CODE" }]);
      // The new fund's NAV on that same date must not re-derive the old balance.
      cacheNav("TERM-CODE", 50, "2026-05-01");
      return listHoldings("b1")[0]?.units;
    });
    expect(units).toBeCloseTo(100, 6);
  });

  it("never leaves the portfolio unpriced while the retired class has no NAV yet", async () => {
    run(() => {
      seedCatalog("P-TERM1", "TERM-CODE", "Term One Fund", "inactive");
      upsertShareClasses([{ projId: "P-TERM1", className: "main", ticker: "TERM-CODE" }]);
      // Bought at 11 a unit; no NAV was ever cached for the old fund.
      hold("TERM-CODE", "b1", 11);
      seedCatalog("P-TERM2", "TERM-CODE", "Term Two Fund");
      upsertShareClasses([{ projId: "P-TERM2", className: "main", ticker: "TERM-CODE" }]);
      cacheNav("TERM-CODE", 50);
    });
    const v = await valuations("b1");
    expect(v.marketValue).toBe(110); // valued at cost, never the new fund's 50
    expect(v.holdingValue).toBe(110);
    expect(v.estimated).toEqual([{ ticker: "TERM-CODE", basis: "average_cost" }]);
  });
});

function heldRowIn(bucketId: string) {
  return ctx().appDb.select().from(holdingsTable).where(eq(holdingsTable.bucketId, bucketId)).get();
}

describe("edge cases of a code changing hands", () => {
  it("same fund going multi-class under a new parent abbr: follows the held code, not the abbr", async () => {
    run(() => {
      seedCatalog("P-MULTI", "MULTI-R", "Multi Fund");
      upsertShareClasses([{ projId: "P-MULTI", className: "main", ticker: "MULTI-R" }]);
      hold("MULTI-R");
      cacheNav("MULTI-R", 15);
      // The fund goes multi-class: the SEC renames the parent to MULTI and files the
      // held code under a named class of the same fund.
      ctx()
        .marketDb.update(fundCatalog)
        .set({ abbrName: "MULTI" })
        .where(eq(fundCatalog.projId, "P-MULTI"))
        .run();
      upsertShareClasses([
        { projId: "P-MULTI", className: "MULTI-R", ticker: "MULTI-R" },
        { projId: "P-MULTI", className: "MULTI-A", ticker: "MULTI-A" },
      ]);
    });
    expect(run(() => resolveCatalogSymbol(heldRow() ?? { ticker: "" }))).toMatchObject({
      projId: "P-MULTI",
      className: "MULTI-R",
      currentTicker: "MULTI-R",
    });
    expect(run(() => listHoldings("b1")[0].ticker)).toBe("MULTI-R");
    const v = await valuations("b1");
    expect(v.refs).toEqual(["MULTI-R"]);
    expect(v.holdingValue).toBe(150);
    const series = await runWithDbContext(ctx(), () => getHoldingValueSeries("MULTI-R", "max"));
    expect(series.value.at(-1)?.value).toBe(150);
  });

  it("a holding recorded under an older code follows its renamed fund through a multi-class move", () => {
    const sym = run(() => {
      seedCatalog("P-RENAMED", "NEW-NAME", "Renamed Fund");
      upsertShareClasses([{ projId: "P-RENAMED", className: "main", ticker: "NEW-NAME" }]);
      hold("NEW-NAME");
      // The ledger (and holdings row) still carry the code before the rename.
      ctx().appDb.update(holdingsTable).set({ ticker: "OLD-NAME" }).run();
      // The fund then goes multi-class: its current code moves to a named class.
      upsertShareClasses([{ projId: "P-RENAMED", className: "NEW-NAME", ticker: "NEW-NAME" }]);
      return resolveCatalogSymbol(heldRow() ?? { ticker: "" });
    });
    expect(sym).toMatchObject({
      projId: "P-RENAMED",
      className: "NEW-NAME",
      currentTicker: "NEW-NAME",
    });
  });

  it("matches a held code case-insensitively when following a same-fund move", () => {
    const out = run(() => {
      seedCatalog("P-CASE", "CASE-CODE", "Case Fund");
      upsertShareClasses([{ projId: "P-CASE", className: "main", ticker: "CASE-CODE" }]);
      hold("CASE-CODE");
      upsertShareClasses([{ projId: "P-CASE", className: "CASE-CODE", ticker: "CASE-CODE" }]);
      // Legacy data stored the code in another case.
      ctx().appDb.update(holdingsTable).set({ ticker: "case-code" }).run();
      return {
        sym: resolveCatalogSymbol(heldRow() ?? { ticker: "" }),
        warm: listHeldShareClassTickers().map((t) => [t.projId, t.ticker]),
      };
    });
    expect(out.sym).toMatchObject({ projId: "P-CASE", currentTicker: "CASE-CODE" });
    expect(out.warm).toEqual([["P-CASE", "CASE-CODE"]]);
  });

  it("keeps the old holding's own fees and risk; a new holding shows the new fund's", () => {
    const out = run(() => {
      seedCatalog("P-TERM1", "TERM-CODE", "Term One Fund", "inactive");
      ctx()
        .marketDb.update(fundCatalog)
        .set({ currentTer: 0.4, riskSpectrum: "RS4" })
        .where(eq(fundCatalog.projId, "P-TERM1"))
        .run();
      upsertShareClasses([{ projId: "P-TERM1", className: "main", ticker: "TERM-CODE" }]);
      hold("TERM-CODE");
      seedCatalog("P-TERM2", "TERM-CODE", "Term Two Fund");
      ctx()
        .marketDb.update(fundCatalog)
        .set({ currentTer: 1.5, riskSpectrum: "RS6" })
        .where(eq(fundCatalog.projId, "P-TERM2"))
        .run();
      upsertShareClasses([{ projId: "P-TERM2", className: "main", ticker: "TERM-CODE" }]);
      createBucket({ ...BUCKET, id: "b2", name: "New term" });
      hold("TERM-CODE", "b2");
      return { old: listHoldings("b1")[0], fresh: listHoldings("b2")[0] };
    });
    expect(out.old).toMatchObject({ englishName: "Original Fund" });
    expect(out.old.ter).not.toBe(1.5);
    expect(out.old.riskSpectrum ?? null).not.toBe("RS6");
    expect(out.fresh).toMatchObject({
      englishName: "Term Two Fund",
      ter: 1.5,
      riskSpectrum: "RS6",
    });
  });

  it("a 'main' anchor with no share-class row uses its abbr only while no other fund claims it", () => {
    const resolve = () =>
      resolveCatalogSymbol({
        ticker: "NOROW-CODE",
        catalogProjId: "P-NOROW",
        catalogClassName: "main",
      });
    const before = run(() => {
      seedCatalog("P-NOROW", "NOROW-CODE", "No Row Fund");
      return resolve();
    });
    expect(before).toMatchObject({ projId: "P-NOROW", currentTicker: "NOROW-CODE" });
    const after = run(() => {
      seedCatalog("P-CLAIM", "CLAIM-PARENT", "Claiming Fund");
      upsertShareClasses([{ projId: "P-CLAIM", className: "NOROW-CODE", ticker: "NOROW-CODE" }]);
      return resolve();
    });
    expect(after).toBeNull();
  });

  it("an unanchored holding follows its code to a different fund", () => {
    const out = run(() => {
      seedCatalog("P-ONE", "MOVING-CODE", "First Fund", "inactive");
      upsertShareClasses([{ projId: "P-ONE", className: "main", ticker: "MOVING-CODE" }]);
      hold("MOVING-CODE");
      ctx()
        .appDb.update(holdingsTable)
        .set({ catalogProjId: null, catalogClassName: null, catalogIsin: null })
        .run();
      seedCatalog("P-TWO", "MOVING-CODE", "Second Fund");
      upsertShareClasses([{ projId: "P-TWO", className: "main", ticker: "MOVING-CODE" }]);
      const row = heldRow() ?? { ticker: "" };
      return {
        warm: listHeldShareClassTickers().map((t) => [t.projId, t.ticker]),
        sym: resolveCatalogSymbol(row),
        nav: navTickerFor(row),
      };
    });
    // With no anchor there is nothing to tell the funds apart: it follows the code.
    expect(out.warm).toEqual([["P-TWO", "MOVING-CODE"]]);
    expect(out.sym).toMatchObject({ projId: "P-TWO" });
    expect(out.nav).toBe("MOVING-CODE");
  });

  it("a fund-only anchor (no class name) never follows its code to a different fund", () => {
    const warm = run(() => {
      seedCatalog("P-ONE", "PIN-CODE", "First Fund", "inactive");
      upsertShareClasses([{ projId: "P-ONE", className: "main", ticker: "PIN-CODE" }]);
      hold("PIN-CODE");
      ctx().appDb.update(holdingsTable).set({ catalogClassName: null }).run();
      seedCatalog("P-TWO", "PIN-CODE", "Second Fund");
      upsertShareClasses([{ projId: "P-TWO", className: "main", ticker: "PIN-CODE" }]);
      return listHeldShareClassTickers();
    });
    expect(warm).toEqual([]);
  });

  it("a fund-only anchor (no class name) keeps its own NAV after a different fund takes its code", async () => {
    run(() => {
      seedCatalog("P-ONE", "PIN-CODE", "First Fund", "inactive");
      upsertShareClasses([{ projId: "P-ONE", className: "main", ticker: "PIN-CODE" }]);
      hold("PIN-CODE");
      cacheNav("PIN-CODE", 12);
      ctx().appDb.update(holdingsTable).set({ catalogClassName: null }).run();
      seedCatalog("P-TWO", "PIN-CODE", "Second Fund");
      upsertShareClasses([{ projId: "P-TWO", className: "main", ticker: "PIN-CODE" }]);
      cacheNav("PIN-CODE", 50, "2026-06-02");
    });
    expect(run(() => listHoldings("b1")[0].navTicker)).toBe(retiredClassTicker("P-ONE", "main"));
    const v = await valuations("b1");
    expect(v.holdingValue).toBe(120);
    expect(v.marketValue).toBe(120);
  });

  it("a fund-only anchor uses its fund's single retired class, whatever its name", () => {
    run(() => {
      seedCatalog("P-ONE", "PIN-CODE", "First Fund", "inactive");
      upsertShareClasses([{ projId: "P-ONE", className: "ONE-A", ticker: "PIN-CODE" }]);
      hold("PIN-CODE");
      ctx().appDb.update(holdingsTable).set({ catalogClassName: null }).run();
      seedCatalog("P-TWO", "PIN-CODE", "Second Fund");
      upsertShareClasses([{ projId: "P-TWO", className: "main", ticker: "PIN-CODE" }]);
    });
    expect(run(() => listHoldings("b1")[0].navTicker)).toBe(retiredClassTicker("P-ONE", "ONE-A"));
  });

  it("a fund-only anchor follows its renamed fund's live code after another fund takes the old one", () => {
    run(() => {
      seedCatalog("P-ONE", "PIN-CODE", "First Fund");
      upsertShareClasses([{ projId: "P-ONE", className: "main", ticker: "PIN-CODE" }]);
      hold("PIN-CODE");
      ctx().appDb.update(holdingsTable).set({ catalogClassName: null }).run();
      upsertShareClasses([{ projId: "P-ONE", className: "main", ticker: "NEW-CODE" }]);
      seedCatalog("P-TWO", "PIN-CODE", "Second Fund");
      upsertShareClasses([{ projId: "P-TWO", className: "main", ticker: "PIN-CODE" }]);
    });
    const row = run(() => heldRow());
    if (!row) throw new Error("no holding");
    expect(run(() => navTickerFor({ ...row, quoteSource: "thai_mutual_fund" }))).toBe("NEW-CODE");
  });

  it("a fund-only anchor with several retired classes falls back to an estimated price", async () => {
    run(() => {
      seedCatalog("P-ONE", "PIN-CODE", "First Fund", "inactive");
      upsertShareClasses([
        { projId: "P-ONE", className: "ONE-A", ticker: "PIN-CODE" },
        { projId: "P-ONE", className: "ONE-B", ticker: "SIDE-CODE" },
      ]);
      hold("PIN-CODE", "b1", 11);
      ctx().appDb.update(holdingsTable).set({ catalogClassName: null }).run();
      seedCatalog("P-TWO", "PIN-CODE", "Second Fund");
      upsertShareClasses([{ projId: "P-TWO", className: "main", ticker: "PIN-CODE" }]);
      seedCatalog("P-THREE", "SIDE-CODE", "Third Fund");
      upsertShareClasses([{ projId: "P-THREE", className: "main", ticker: "SIDE-CODE" }]);
      cacheNav("PIN-CODE", 50, "2026-06-02");
    });
    expect(run(() => listHoldings("b1")[0].navTicker)).toBe(retiredClassTicker("P-ONE", "main"));
    const v = await valuations("b1");
    expect(v.holdingValue).toBe(110);
    expect(v.marketValue).toBe(110);
    expect(v.estimated).toEqual([{ ticker: "PIN-CODE", basis: "average_cost" }]);
  });

  it("a fund-only anchor still follows its code within its own fund", () => {
    run(() => {
      seedCatalog("P-ONE", "PIN-CODE", "First Fund");
      upsertShareClasses([{ projId: "P-ONE", className: "main", ticker: "PIN-CODE" }]);
      hold("PIN-CODE");
      ctx().appDb.update(holdingsTable).set({ catalogClassName: null }).run();
    });
    const row = run(() => heldRow());
    if (!row) throw new Error("no holding");
    expect(run(() => navTickerFor({ ...row, quoteSource: "thai_mutual_fund" }))).toBe("PIN-CODE");
  });

  it("warms every code recorded against one anchor", () => {
    const warm = run(() => {
      seedCatalog("P-TWOCODES", "OLD-NAME", "Renamed Fund");
      upsertShareClasses([{ projId: "P-TWOCODES", className: "main", ticker: "OLD-NAME" }]);
      hold("OLD-NAME");
      // A second portfolio recorded the same class under another code.
      createBucket({ ...BUCKET, id: "b2", name: "Other" });
      hold("OLD-NAME", "b2");
      ctx()
        .appDb.update(holdingsTable)
        .set({ ticker: "OTHER-NAME" })
        .where(eq(holdingsTable.bucketId, "b2"))
        .run();
      // The class's code moves within the fund; both held codes reach the anchor.
      seedCatalog("P-STRANGER", "STRANGER", "Stranger Fund");
      upsertShareClasses([
        { projId: "P-TWOCODES", className: "OTHER-NAME", ticker: "OTHER-NAME" },
        { projId: "P-STRANGER", className: "main", ticker: "OLD-NAME" },
      ]);
      return listHeldShareClassTickers()
        .map((t) => [t.projId, t.ticker])
        .sort();
    });
    // OTHER-NAME follows within the fund; OLD-NAME went to a stranger, so the
    // retired class is warmed under its own anchor key.
    expect(warm).toEqual(
      [
        ["P-TWOCODES", "OTHER-NAME"],
        ["P-TWOCODES", retiredClassTicker("P-TWOCODES", "main")],
      ].sort(),
    );
  });
});

describe("a retired class with no NAV of its own yet", () => {
  function retireWithoutNav() {
    seedCatalog("P-TERM1", "TERM-CODE", "Term One Fund", "inactive");
    upsertShareClasses([{ projId: "P-TERM1", className: "main", ticker: "TERM-CODE" }]);
  }
  function handOver() {
    seedCatalog("P-TERM2", "TERM-CODE", "Term Two Fund");
    upsertShareClasses([{ projId: "P-TERM2", className: "main", ticker: "TERM-CODE" }]);
    cacheNav("TERM-CODE", 50);
  }
  const balance = (over: Partial<Parameters<typeof insertTransactions>[0][number]>) => ({
    bucketId: "b1",
    ticker: "TERM-CODE",
    englishName: "Original Fund",
    quoteSource: "thai_mutual_fund",
    kind: "opening",
    tradeDate: "2026-04-01",
    units: 10,
    amount: 0,
    tradeCurrency: "THB",
    fxToThb: 1,
    ...over,
  });

  it("values it at its last recorded price in both the analytics and the holdings view", async () => {
    run(() => {
      retireWithoutNav();
      hold("TERM-CODE", "b1", 11);
      insertTransactions([balance({ kind: "snapshot", tradeDate: "2099-01-01", marketPrice: 13 })]);
      handOver();
    });
    const v = await valuations("b1");
    expect(v.marketValue).toBe(130);
    expect(v.holdingValue).toBe(130);
    expect(v.estimated).toEqual([{ ticker: "TERM-CODE", basis: "recorded_price" }]);
  });

  it("picks the same recorded price in both views when two share a trade date", async () => {
    run(() => {
      retireWithoutNav();
      hold("TERM-CODE", "b1", 11);
      insertTransactions([balance({ kind: "snapshot", tradeDate: "2099-01-01", marketPrice: 13 })]);
      insertTransactions([balance({ kind: "snapshot", tradeDate: "2099-01-01", marketPrice: 14 })]);
      handOver();
    });
    const v = await valuations("b1");
    expect(v.holdingValue).toBe(140);
    expect(v.marketValue).toBe(140);
  });

  it("counts it unpriced, never drops it, when it has neither a price nor a cost", async () => {
    run(() => {
      retireWithoutNav();
      insertTransactions([balance({})]); // 10 units, no cost, no price
      handOver();
    });
    const v = await valuations("b1");
    expect(v.marketValue).toBeNull();
    expect(v.irrUnavailable).toMatch(/Waiting on a current price/);
    expect(v.estimated).toEqual([]);
  });

  it("charts its own recorded prices, never feeding them into the new fund's series", async () => {
    const series = await runWithDbContext(ctx(), async () => {
      retireWithoutNav();
      insertTransactions([
        balance({ kind: "buy", tradeDate: "2026-04-15", pricePerUnit: 11, amount: -110 }),
      ]);
      seedCatalog("P-TERM2", "TERM-CODE", "Term Two Fund");
      upsertShareClasses([{ projId: "P-TERM2", className: "main", ticker: "TERM-CODE" }]);
      createBucket({ ...BUCKET, id: "b2", name: "New term" });
      insertTransactions([
        balance({ bucketId: "b2", kind: "buy", tradeDate: "2026-04-01", amount: -500 }),
      ]);
      cacheNav("TERM-CODE", 50, "2026-06-01");
      return getPortfolioSeries("max");
    });
    const b2 = series.perBucket.b2 ?? [];
    expect(b2.length).toBeGreaterThan(0);
    for (const p of b2) expect(p.value).toBe(500);
    expect(series.perBucket.b1?.at(-1)?.value).toBe(110);
  });
});

describe("a moved series that already holds the new fund's prices", () => {
  const anchorKey = quoteCacheKey("thai_mutual_fund", retiredClassTicker("P-TERM1", "main"));
  const codeKey = quoteCacheKey("thai_mutual_fund", "TERM-CODE");
  const navRows = () =>
    run(() =>
      ctx()
        .marketDb.select()
        .from(navHistory)
        .where(eq(navHistory.ticker, anchorKey))
        .all()
        .map((r) => [r.date, r.nav]),
    );
  const quote = () =>
    run(() =>
      ctx().marketDb.select().from(fundQuotes).where(eq(fundQuotes.ticker, anchorKey)).get(),
    );

  function seedMixed(catalog: {
    claimantInit?: string;
    retiredCancel?: string;
    retiredInit?: string;
  }) {
    run(() => {
      seedCatalog("P-TERM1", "TERM-CODE", "Term One Fund", "inactive");
      ctx()
        .marketDb.update(fundCatalog)
        .set({ cancelDate: catalog.retiredCancel ?? null, initDate: catalog.retiredInit ?? null })
        .where(eq(fundCatalog.projId, "P-TERM1"))
        .run();
      upsertShareClasses([{ projId: "P-TERM1", className: "main", ticker: "TERM-CODE" }]);
      // The old fund's own prices, then (after the SEC reassigned the code but
      // before this sync) a refresh that fetched the new fund under the code.
      ctx()
        .marketDb.insert(navHistory)
        .values([
          { ticker: codeKey, date: "2026-03-01", nav: 12 },
          { ticker: codeKey, date: "2026-03-20", nav: 12.5 },
          { ticker: codeKey, date: "2026-04-10", nav: 10 },
        ])
        .run();
      ctx()
        .marketDb.insert(fundQuotes)
        .values({
          ticker: codeKey,
          nav: 10,
          d1Pct: -20,
          ytdPct: 5,
          updatedAt: "2026-04-10",
          deepestRange: "max",
        })
        .run();
      seedCatalog("P-TERM2", "TERM-CODE", "Term Two Fund");
      ctx()
        .marketDb.update(fundCatalog)
        .set({ initDate: catalog.claimantInit ?? null })
        .where(eq(fundCatalog.projId, "P-TERM2"))
        .run();
      upsertShareClasses([{ projId: "P-TERM2", className: "main", ticker: "TERM-CODE" }]);
    });
  }

  it("drops rows from the new fund's inception and re-arms a full refetch", () => {
    seedMixed({ claimantInit: "2026-04-01" });
    expect(navRows()).toEqual([
      ["2026-03-01", 12],
      ["2026-03-20", 12.5],
    ]);
    expect(quote()).toMatchObject({ nav: 12.5, deepestRange: null, d1Pct: null, ytdPct: null });
  });

  it("drops rows after the old fund's cancellation when that comes first", () => {
    seedMixed({ claimantInit: "2026-04-05", retiredCancel: "2026-03-10" });
    expect(navRows()).toEqual([["2026-03-01", 12]]);
    expect(quote()).toMatchObject({ nav: 12 });
  });

  it("keeps every row when an older fund takes the code (its inception predates the series)", () => {
    seedMixed({ claimantInit: "2001-05-01" });
    expect(navRows()).toHaveLength(3);
    expect(quote()).toMatchObject({ nav: 10, deepestRange: null });
  });

  it("keeps every row for a re-registration that keeps the original inception date", () => {
    seedMixed({ retiredInit: "2015-01-01", claimantInit: "2015-01-01" });
    expect(navRows()).toHaveLength(3);
  });

  it("still cuts at the old fund's cancellation when the claimant's inception is unusable", () => {
    seedMixed({ claimantInit: "2001-05-01", retiredCancel: "2026-03-25" });
    expect(navRows()).toEqual([
      ["2026-03-01", 12],
      ["2026-03-20", 12.5],
    ]);
  });

  it("keeps a moved quote that has no history behind it", () => {
    run(() => {
      seedCatalog("P-TERM1", "TERM-CODE", "Term One Fund", "inactive");
      upsertShareClasses([{ projId: "P-TERM1", className: "main", ticker: "TERM-CODE" }]);
      ctx()
        .marketDb.insert(fundQuotes)
        .values({ ticker: codeKey, nav: 9, updatedAt: "2026-04-10", deepestRange: "6mo" })
        .run();
      seedCatalog("P-TERM2", "TERM-CODE", "Term Two Fund");
      upsertShareClasses([{ projId: "P-TERM2", className: "main", ticker: "TERM-CODE" }]);
    });
    expect(quote()).toMatchObject({ nav: 9, deepestRange: null });
  });

  it("with neither date known, keeps the whole moved series (and still re-arms a refetch)", () => {
    // No reliable cutoff exists here: the full refetch by proj_id overwrites the
    // old fund's own dates, but a later date it never published stays.
    seedMixed({});
    expect(navRows()).toHaveLength(3);
    expect(quote()).toMatchObject({ nav: 10, deepestRange: null });
  });

  it("keeps nothing when every cached row dates from after the old fund's cancellation", () => {
    // The whole series was fetched as the new fund: none of it is the old fund's.
    seedMixed({ retiredCancel: "2026-02-15", claimantInit: "2026-02-16" });
    expect(navRows()).toEqual([]);
    expect(quote()).toBeUndefined();
  });

  it("keeps nothing when every cached row dates from after a later fund's inception", () => {
    seedMixed({ retiredInit: "2015-01-01", claimantInit: "2020-01-01" });
    expect(navRows()).toEqual([]);
    expect(quote()).toBeUndefined();
  });
});

describe("the class refresh hands a closed fund's code to the active fund", () => {
  const CODE = "REUSED";
  const retired = retiredClassTicker("P-CLOSED", "main");
  const navUnder = (ticker: string) =>
    run(() =>
      ctx()
        .marketDb.select()
        .from(navHistory)
        .where(eq(navHistory.ticker, quoteCacheKey("thai_mutual_fund", ticker)))
        .orderBy(navHistory.date)
        .all()
        .map((r) => r.nav),
    );
  const refresh = () => runWithDbContext(ctx(), () => refreshShareClasses());

  beforeEach(() => {
    vi.stubEnv("SEC_API_KEY", "test");
    __resetSecThailandCache();
    const day = (daysAgo: number) =>
      new Date(Date.now() - daysAgo * 86_400_000).toISOString().slice(0, 10);
    h.secNav = {
      "P-CLOSED": [
        { nav_date: day(60), last_val: 11 },
        { nav_date: day(50), last_val: 12 },
      ],
      "P-ACTIVE": [
        { nav_date: day(5), last_val: 49 },
        { nav_date: day(4), last_val: 50 },
      ],
    };
    run(() => {
      seedCatalog("P-CLOSED", CODE, "Closed Fund", "inactive");
      ctx()
        .marketDb.update(fundCatalog)
        .set({ cancelDate: day(45) })
        .run();
    });
  });
  const profile = (proj_id: string) => ({
    proj_id,
    proj_abbr_name: CODE,
    fund_class_name: "main",
  });

  /** The position chart's latest value once another portfolio has bought 10 units of the
   * code's new fund at 50 and sold them all again. */
  async function chartAfterOtherPortfolioSoldOut() {
    const trade = (kind: string, daysAgo: number, amount: number) => ({
      bucketId: "b2",
      ticker: CODE,
      englishName: "New Fund",
      quoteSource: "thai_mutual_fund",
      kind,
      tradeDate: new Date(Date.now() - daysAgo * 86_400_000).toISOString().slice(0, 10),
      units: 10,
      amount,
      tradeCurrency: "THB",
    });
    run(() => {
      createBucket({ ...BUCKET, id: "b2", name: "Sold out" });
      insertTransactions([trade("buy", 3, -500), trade("sell", 2, 500)]);
    });
    const chart = await runWithDbContext(ctx(), () => getHoldingValueSeries(CODE, "max"));
    return chart.value.at(-1)?.value;
  }

  /** A holding of the closed fund from before the active fund takes the code. */
  async function holdClosedThenHandOver() {
    h.feed = [profile("P-CLOSED")];
    await refresh();
    run(() => hold(CODE, "b1", 10));
    await runWithDbContext(ctx(), () => getCachedSeries("thai_mutual_fund", CODE, "max"));
    run(() => seedCatalog("P-ACTIVE", CODE, "Active Fund"));
    h.feed = [profile("P-CLOSED"), profile("P-ACTIVE")];
    await refresh();
  }

  it("never reprices the old holding or mixes the two price histories", async () => {
    await holdClosedThenHandOver();
    run(() => {
      createBucket({ ...BUCKET, id: "b2", name: "New" });
      hold(CODE, "b2");
    });
    // The SEC answers a lookup by code with the closed fund first, and the app may
    // have looked the code up before the handover: the class table decides instead.
    for (const t of [CODE, retired])
      await runWithDbContext(ctx(), () => getCachedSeries("thai_mutual_fund", t, "max"));

    expect(run(() => heldRowIn("b1")?.catalogProjId)).toBe("P-CLOSED");
    expect(run(() => heldRowIn("b2")?.catalogProjId)).toBe("P-ACTIVE");
    expect(navUnder(CODE)).toEqual([49, 50]);
    expect(navUnder(retired)).toEqual([11, 12]);
    const old = await valuations("b1");
    expect([old.holdingValue, old.marketValue]).toEqual([120, 120]);
    const fresh = await valuations("b2");
    expect([fresh.holdingValue, fresh.marketValue]).toEqual([500, 500]);

    // Another refresh leaves both where they are.
    await refresh();
    expect((await valuations("b1")).holdingValue).toBe(120);
    expect((await valuations("b2")).holdingValue).toBe(500);
  });

  it("values both funds at their own price when one person holds each in its own portfolio", async () => {
    await holdClosedThenHandOver();
    run(() => {
      createBucket({ ...BUCKET, id: "b2", name: "New" });
      hold(CODE, "b2", 40);
    });
    await runWithDbContext(ctx(), () => getCachedSeries("thai_mutual_fund", CODE, "max"));
    const all = await runWithDbContext(ctx(), () =>
      computeTransactionAnalytics(
        run(() => [...listTransactionsByBucket("b1"), ...listTransactionsByBucket("b2")]),
        { asOf: "2026-07-01" },
      ),
    );
    expect(all.marketValue).toBe(620); // 10 × 12 + 10 × 50
    expect(all.positions.map((p) => p.ticker)).toEqual([CODE, CODE]);
    expect(all.positions.map((p) => p.costBasis).sort()).toEqual([100, 400]);
    expect(sumPositions(all.positions)).toMatchObject({ units: 20, costBasis: 500, avgCost: 25 });
  });

  it("keeps the closed fund's price on the chart after another portfolio sold out of the new fund", async () => {
    await holdClosedThenHandOver();
    expect(await chartAfterOtherPortfolioSoldOut()).toBe(120);
  });

  it("keeps a renamed fund's price on the chart after another portfolio sold out of the fund that took its code", async () => {
    run(() => {
      seedCatalog("P-RENAMED", CODE, "Renamed Fund");
      upsertShareClasses([{ projId: "P-RENAMED", className: "main", ticker: CODE }]);
      hold(CODE, "b1", 10);
      upsertShareClasses([{ projId: "P-RENAMED", className: "main", ticker: "NEW-CODE" }]);
      cacheNav("NEW-CODE", 12, "2026-01-01");
      seedCatalog("P-TAKER", CODE, "Taking Fund");
      upsertShareClasses([{ projId: "P-TAKER", className: "main", ticker: CODE }]);
      cacheNav(CODE, 50, "2026-01-01");
    });
    expect(await chartAfterOtherPortfolioSoldOut()).toBe(120);
  });

  it("keeps a renamed fund apart from the fund that took its old code in the total", async () => {
    run(() => {
      seedCatalog("P-RENAMED", CODE, "Renamed Fund");
      upsertShareClasses([{ projId: "P-RENAMED", className: "main", ticker: CODE }]);
      hold(CODE, "b1", 10);
      upsertShareClasses([{ projId: "P-RENAMED", className: "main", ticker: "NEW-CODE" }]);
      cacheNav("NEW-CODE", 12);
      seedCatalog("P-TAKER", CODE, "Taking Fund");
      upsertShareClasses([{ projId: "P-TAKER", className: "main", ticker: CODE }]);
      cacheNav(CODE, 50);
      createBucket({ ...BUCKET, id: "b2", name: "New" });
      hold(CODE, "b2", 40);
    });
    const rows = run(() => [...listTransactionsByBucket("b1"), ...listTransactionsByBucket("b2")]);
    const all = await runWithDbContext(ctx(), () =>
      computeTransactionAnalytics(rows, { asOf: "2026-07-01" }),
    );
    expect(all.marketValue).toBe(620);
    expect(all.positions.map((p) => p.ticker)).toEqual([CODE, CODE]);
  });

  it("opens the old holding's detail on the closed fund, chart included", async () => {
    await holdClosedThenHandOver();
    run(() => cacheNav(CODE, 50));
    const held = run(() => listHoldings("b1")[0]);
    expect(fundLookupId(held)).toBe("P-CLOSED");
    expect(fundLookupId({ ticker: CODE })).toBe(CODE);
    const res = await runWithDbContext(ctx(), () =>
      getFundSeries(new Request("http://x/series?range=max"), {
        params: Promise.resolve({ projId: fundLookupId(held) }),
      }),
    );
    const { series } = (await res.json()) as { series: Array<{ v: number }> };
    expect(series.map((p) => p.v)).toEqual([11, 12]);
  });

  it("keeps the old holding off the new fund's price when the closed fund has no class row", async () => {
    await holdClosedThenHandOver();
    // A market database rebuilt from scratch only ever sees the active fund take the code.
    ctx().marketDb.delete(fundShareClasses).run();
    ctx().marketDb.delete(navHistory).run();
    ctx().marketDb.delete(fundQuotes).run();
    await refresh();
    run(() => cacheNav(CODE, 50));

    expect(run(() => listHoldings("b1")[0].navTicker)).toBe(retired);
    const v = await valuations("b1");
    expect([v.holdingValue, v.marketValue]).toEqual([100, 100]); // its cost, not 500
  });
});
