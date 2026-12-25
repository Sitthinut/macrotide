import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { runWithDbContext } from "@/lib/db/context";
import { createBucket, getBucket } from "@/lib/db/queries/buckets";
import { listHeldQuoteKeys, listHoldings } from "@/lib/db/queries/holdings";
import { createHoldingViaLedger } from "@/lib/db/queries/project-holdings";
import { listFundQuotes } from "@/lib/db/queries/quotes";
import { upsertShareClasses } from "@/lib/db/queries/share-classes";
import {
  fundCatalog,
  fundQuotes,
  fundShareClasses,
  holdings as holdingsTable,
  navHistory,
} from "@/lib/db/schema";
import { quoteCacheKey } from "@/lib/market/sources";
import { adaptPortfolios } from "@/lib/portfolio/adapter";
import { closureCallout, fundClosure, holdingReviewNote } from "@/lib/portfolio/fund-closure";
import { makeTestDbContext } from "@/tests/db-helpers";

// A held fund the SEC has closed keeps its last NAV and stays valued, but the
// holding surfaces flag it for review. The flag keys on the lifecycle status of
// the fund the holding is bound to, so a renamed fund is never flagged. Synthetic
// codes only.

describe("fund closure copy", () => {
  it("is null for an offered fund and carries the SEC status and day once closed", () => {
    expect(fundClosure({ status: "active", secStatus: "Registered", cancelDate: null })).toBeNull();
    expect(
      fundClosure({
        status: "inactive",
        secStatus: "Liquidated",
        cancelDate: "2026-03-03T00:00:00",
      }),
    ).toEqual({ secStatus: "Liquidated", closedOn: "2026-03-03" });
    expect(fundClosure({ status: "inactive", secStatus: "Canceled", cancelDate: "n/a" })).toEqual({
      secStatus: "Canceled",
      closedOn: null,
    });
  });

  it("words the closed-fund callout per reason, date and value basis", () => {
    const liquidated = { secStatus: "Liquidated", closedOn: "2026-09-30" };
    expect(closureCallout({ closure: liquidated })).toEqual({
      title: "This fund has closed",
      body: "Liquidated on Sep 30, 2026. Its last published price is final.",
    });
    expect(closureCallout({ closure: { secStatus: "Expired", closedOn: "2026-03-03" } }).body).toBe(
      "Matured on Mar 3, 2026. Its last published price is final.",
    );
    expect(closureCallout({ closure: { secStatus: "Expired", closedOn: null } }).body).toBe(
      "Its fixed term has ended. Its last published price is final.",
    );
    expect(closureCallout({ closure: { secStatus: "Canceled", closedOn: null } }).body).toBe(
      "Canceled. Its last published price is final.",
    );
    expect(closureCallout({ closure: { secStatus: null, closedOn: null } }).body).toBe(
      "Its last published price is final.",
    );
    expect(closureCallout({ closure: { secStatus: null, closedOn: "2026-03-03" } }).body).toBe(
      "Closed on Mar 3, 2026. Its last published price is final.",
    );
    expect(closureCallout({ closure: liquidated, estimate: "average_cost" }).body).toBe(
      "Liquidated on Sep 30, 2026. Its own prices aren't available, so its value is estimated from your average cost.",
    );
    expect(closureCallout({ closure: liquidated, unpriced: true }).body).toContain(
      "It has no published price to value it at.",
    );
    expect(closureCallout({ closure: liquidated, shared: true }).title).toBe(
      "One of the funds held under this code has closed",
    );
  });

  it("asks for review of a closed fund, saying whether its value is estimated", () => {
    const closure = { secStatus: "Liquidated", closedOn: "2026-03-03" };
    expect(holdingReviewNote({})).toBeNull();
    expect(holdingReviewNote({ closure })).toBe(
      "This fund closed on Mar 3, 2026 (liquidated). Its value stays at the last published price until you record what happened to it, such as a payout or a switch.",
    );
    expect(holdingReviewNote({ closure, estimate: "average_cost" })).toContain(
      "Its value is estimated from your average cost until",
    );
    expect(holdingReviewNote({ closure, shared: true })).toMatch(
      /^One of the funds held under this code closed/,
    );
    expect(holdingReviewNote({ closure, unpriced: true })).toContain(
      "It has no price to value it at until",
    );
    expect(holdingReviewNote({ estimate: "recorded_price" })).toBe(
      "Valued at the last price you recorded, because this fund's own prices aren't available yet.",
    );
  });
});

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

function seedFund(
  projId: string,
  abbr: string,
  fund: Partial<typeof fundCatalog.$inferInsert> = {},
  classes: Array<{ className: string; ticker: string }> = [{ className: "main", ticker: abbr }],
) {
  ctx()
    .marketDb.insert(fundCatalog)
    .values({ projId, abbrName: abbr, englishName: `${abbr} Fund`, ...fund })
    .run();
  upsertShareClasses(classes.map((c) => ({ projId, ...c })));
}

function hold(ticker: string, avgCost?: number, acquiredOn?: string) {
  createHoldingViaLedger({
    bucketId: "b1",
    ticker,
    englishName: `${ticker} Fund`,
    quoteSource: "thai_mutual_fund",
    units: 10,
    avgCost,
    acquiredOn,
  });
}

function cacheNav(ticker: string, nav: number) {
  const key = quoteCacheKey("thai_mutual_fund", ticker);
  ctx().marketDb.insert(fundQuotes).values({ ticker: key, nav, updatedAt: "2026-02-27" }).run();
  ctx().marketDb.insert(navHistory).values({ ticker: key, date: "2026-02-27", nav }).run();
}

const CLOSED = { status: "inactive", secStatus: "Liquidated", cancelDate: "2026-03-03" } as const;

beforeEach(() => {
  h.ctx = makeTestDbContext();
  run(() => createBucket(BUCKET));
});

describe("closed held funds", () => {
  it("flags a held fund that closed and keeps valuing it at its last NAV", () => {
    const { read, view } = run(() => {
      seedFund("P-SHUT", "SHUT-CODE", CLOSED);
      hold("SHUT-CODE");
      cacheNav("SHUT-CODE", 12);
      const read = listHoldings("b1");
      const bucket = getBucket("b1");
      if (!bucket) throw new Error("no bucket");
      const [view] = adaptPortfolios([bucket], read, listFundQuotes(listHeldQuoteKeys()));
      return { read, view };
    });
    expect(read[0].fundClosure).toEqual({ secStatus: "Liquidated", closedOn: "2026-03-03" });
    expect(view.holdings[0].fundClosure).toEqual(read[0].fundClosure);
    expect(view.holdings[0].value).toBe(120);
    expect(view.holdings[0].priceEstimate).toBeNull();
  });

  it("flags a held share class by its own fund's status", () => {
    const read = run(() => {
      seedFund("P-MULTI", "MULTI", CLOSED, [
        { className: "MULTI-A", ticker: "MULTI-A" },
        { className: "MULTI-D", ticker: "MULTI-D" },
      ]);
      seedFund("P-LIVE", "LIVE", {}, [{ className: "LIVE-A", ticker: "LIVE-A" }]);
      hold("MULTI-D");
      hold("LIVE-A");
      return listHoldings("b1");
    });
    const byTicker = new Map(read.map((r) => [r.ticker, r.fundClosure]));
    expect(byTicker.get("MULTI-D")?.secStatus).toBe("Liquidated");
    expect(byTicker.get("LIVE-A")).toBeNull();
  });

  it("does not flag a fund that only changed its code", () => {
    const read = run(() => {
      seedFund("P-REN", "OLD-NAME");
      hold("OLD-NAME");
      ctx()
        .marketDb.update(fundShareClasses)
        .set({ ticker: "NEW-NAME" })
        .where(eq(fundShareClasses.projId, "P-REN"))
        .run();
      ctx()
        .marketDb.update(fundCatalog)
        .set({ abbrName: "NEW-NAME" })
        .where(eq(fundCatalog.projId, "P-REN"))
        .run();
      return listHoldings("b1");
    });
    expect(read[0].ticker).toBe("NEW-NAME");
    expect(read[0].fundClosure).toBeNull();
  });

  it("flags the closed fund whose code a new fund took, estimated until its NAV is cached", () => {
    const { read, view } = run(() => {
      seedFund("P-TERM1", "TERM-CODE", { ...CLOSED, secStatus: "Expired" });
      hold("TERM-CODE", 10);
      seedFund("P-TERM2", "TERM-CODE");
      // A new holder of the code holds the live fund: never flagged.
      createBucket({ ...BUCKET, id: "b2" });
      createHoldingViaLedger({
        bucketId: "b2",
        ticker: "TERM-CODE",
        englishName: "Term Two",
        quoteSource: "thai_mutual_fund",
        units: 5,
      });
      const read = listHoldings();
      const bucket = getBucket("b1");
      if (!bucket) throw new Error("no bucket");
      const [view] = adaptPortfolios(
        [bucket],
        read.filter((r) => r.bucketId === "b1"),
        listFundQuotes(listHeldQuoteKeys()),
      );
      return { read, view };
    });
    const old = read.find((r) => r.bucketId === "b1");
    const fresh = read.find((r) => r.bucketId === "b2");
    expect(old?.fundClosure).toEqual({ secStatus: "Expired", closedOn: "2026-03-03" });
    expect(fresh?.fundClosure).toBeNull();
    expect(view.holdings[0].priceEstimate).toBe("average_cost");
    expect(view.holdings[0].value).toBe(100);
  });

  it("marks a closed fund that never got a NAV as estimated at its average cost", () => {
    const view = run(() => {
      seedFund("P-NONAV", "NONAV-CODE", CLOSED);
      hold("NONAV-CODE", 9);
      const bucket = getBucket("b1");
      if (!bucket) throw new Error("no bucket");
      const [view] = adaptPortfolios(
        [bucket],
        listHoldings("b1"),
        listFundQuotes(listHeldQuoteKeys()),
      );
      return view;
    });
    expect(view.holdings[0].fundClosure?.secStatus).toBe("Liquidated");
    expect(view.holdings[0].priceEstimate).toBe("average_cost");
    expect(view.holdings[0].value).toBe(90);
  });

  it("flags a closed fund whose class row is gone and whose code nobody took", () => {
    const read = run(() => {
      seedFund("P-BARE", "BARE", CLOSED, [{ className: "BARE-A", ticker: "BARE-A" }]);
      hold("BARE-A");
      ctx().marketDb.delete(fundShareClasses).where(eq(fundShareClasses.projId, "P-BARE")).run();
      return listHoldings("b1");
    });
    expect(read[0].ticker).toBe("BARE-A");
    expect(read[0].fundClosure?.secStatus).toBe("Liquidated");
  });

  it("lets a live fund beat a closed one that still holds the code's class row", () => {
    const read = run(() => {
      // Only the closed fund kept a share-class row under the code; the live fund
      // that reused it is listed in the catalog alone.
      seedFund("P-OLDCLASS", "LIVECODE", CLOSED, [{ className: "main", ticker: "LIVECODE" }]);
      seedFund("P-LIVECODE", "LIVECODE", { currentTer: 0.5 }, []);
      hold("LIVECODE");
      ctx().appDb.update(holdingsTable).set({ catalogProjId: null, catalogClassName: null }).run();
      return listHoldings("b1");
    });
    expect(read[0].fundClosure).toBeNull();
    expect(read[0].ter).toBe(0.5);
  });

  it("keeps a live fund's own class facts over a closed fund's catalog row", () => {
    const read = run(() => {
      seedFund("P-OLDCAT", "OWNCLASS", CLOSED, []);
      seedFund("P-OWNCLASS", "OWNCLASS", { currentTer: 1.5 }, [
        { className: "main", ticker: "OWNCLASS" },
        { className: "B", ticker: "OWNCLASS-B" },
      ]);
      ctx()
        .marketDb.update(fundShareClasses)
        .set({ currentTer: 0.25 })
        .where(eq(fundShareClasses.ticker, "OWNCLASS"))
        .run();
      hold("OWNCLASS");
      ctx().appDb.update(holdingsTable).set({ catalogProjId: null, catalogClassName: null }).run();
      return listHoldings("b1");
    });
    expect(read[0].fundClosure).toBeNull();
    expect(read[0].ter).toBe(0.25);
  });

  it.each([
    ["a live fund the class refresh hasn't listed yet", []],
    ["a live fund sold only as named classes", [{ className: "SHARED-A", ticker: "SHARED-A" }]],
  ])("keeps a bound closed fund's own facts and closure beside %s", (_shape, classes) => {
    const read = run(() => {
      seedFund("P-OLD", "SHARED", {
        ...CLOSED,
        initDate: "2020-01-01",
        englishName: "Old Fund",
        currentTer: 0.4,
        riskSpectrum: "RS4",
      });
      // Held while the old fund was open: its date keeps it there (ADR 0007).
      hold("SHARED", undefined, "2026-01-15");
      seedFund(
        "P-NEW",
        "SHARED",
        { englishName: "New Fund", currentTer: 1.5, riskSpectrum: "RS6", initDate: "2026-04-01" },
        classes,
      );
      return listHoldings("b1");
    });
    expect(run(() => ctx().appDb.select().from(holdingsTable).get()?.catalogProjId)).toBe("P-OLD");
    expect(read[0]).toMatchObject({
      englishName: "Old Fund",
      ter: 0.4,
      riskSpectrum: "RS4",
      fundClosure: { secStatus: "Liquidated", closedOn: "2026-03-03" },
    });
  });

  it("does not flag a parent-code holding by a closed fund that once used the code", () => {
    const read = run(() => {
      seedFund("P-GONE", "REUSED", CLOSED, []);
      seedFund("P-NOW", "REUSED", {}, []);
      hold("REUSED");
      ctx().appDb.update(holdingsTable).set({ catalogProjId: null, catalogClassName: null }).run();
      return listHoldings("b1");
    });
    expect(read[0].fundClosure).toBeNull();
  });
});
