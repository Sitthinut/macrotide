import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";

// Thai funds are THB: skip the network USD→THB lookup the FX converter would make.
vi.mock("@/lib/market/fx", async (orig) => ({
  ...(await orig<typeof import("@/lib/market/fx")>()),
  buildFxConverter: async () => ({ rateOn: () => 1, missing: new Set<string>() }),
}));

import { runWithDbContext } from "@/lib/db/context";
import { createBucket, getBucket } from "@/lib/db/queries/buckets";
import { resolveCatalogSymbol } from "@/lib/db/queries/funds";
import { listHeldQuoteKeys, listHeldQuoteRefs, listHoldings } from "@/lib/db/queries/holdings";
import { createHoldingViaLedger, reconcileHoldingCatalog } from "@/lib/db/queries/project-holdings";
import { listFundQuotes } from "@/lib/db/queries/quotes";
import { getHoldingValueSeries } from "@/lib/db/queries/series";
import { listHeldShareClassTickers, upsertShareClasses } from "@/lib/db/queries/share-classes";
import { insertTransactions, listTransactionsByBucket } from "@/lib/db/queries/transactions";
import {
  fundCatalog,
  fundQuotes,
  fundShareClasses,
  holdings as holdingsTable,
  navHistory,
} from "@/lib/db/schema";
import { quoteCacheKey, retiredClassTicker } from "@/lib/market/sources";
import { adaptPortfolios } from "@/lib/portfolio/adapter";
import { computeTransactionAnalytics } from "@/lib/portfolio/transaction-analytics";
import { makeTestDbContext } from "@/tests/db-helpers";

// A fund code is a CURRENT claim: when a class gives it up, the code's new owner
// is the holding's successor only if it is the SAME fund (same proj_id). A
// different fund taking the code must never be priced, named or re-anchored as the
// old holding's fund: the old holding keeps its own last known NAV, and a new
// holding under the code prices at the new fund. Synthetic codes only.

const h = vi.hoisted(() => ({ ctx: null as ReturnType<typeof makeTestDbContext> | null }));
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
  return { holdingValue, refs, marketValue: analytics.marketValue };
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
    expect(series.value.at(-1)?.value).toBe(120);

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
  });
});

function heldRowIn(bucketId: string) {
  return ctx().appDb.select().from(holdingsTable).where(eq(holdingsTable.bucketId, bucketId)).get();
}
