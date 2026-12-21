import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { recordCodeClaims, seedCodeClaims } from "@/lib/db/code-claims";
import { runWithDbContext } from "@/lib/db/context";
import { createBucket } from "@/lib/db/queries/buckets";
import { upsertShareClasses } from "@/lib/db/queries/share-classes";
import {
  fundCatalog,
  fundCodeClaims,
  fundShareClasses,
  holdings as holdingsTable,
} from "@/lib/db/schema";
import { makeTestDbContext } from "@/tests/db-helpers";

// ADR 0007: the log of every code a share class has carried fills from the class
// refresh and a boot pass, and nothing ever leaves it. Synthetic codes.

const CODE = "EXAMPLE-REUSED";
const day = (daysAgo: number) =>
  new Date(Date.now() - daysAgo * 86_400_000).toISOString().slice(0, 10);

const h = vi.hoisted(() => ({ ctx: null as ReturnType<typeof makeTestDbContext> | null }));
function ctx() {
  if (!h.ctx) throw new Error("no ctx");
  return h.ctx;
}
function run<T>(fn: () => T): T {
  return runWithDbContext(ctx(), fn) as T;
}

const bucket = (id: string) => ({
  id,
  name: `Portfolio ${id}`,
  typeLabel: "Free",
  icon: "○",
  color: "#3b82f6",
  brokerage: "Example Broker",
  notes: null,
  goalText: null,
  targetModelId: null,
  targetAllocation: null,
});

function seedReusedCode() {
  // The closed fund ran from 400 to 45 days ago; the live fund started 20 days ago
  // and has taken the code.
  ctx()
    .marketDb.insert(fundCatalog)
    .values([
      {
        projId: "P-CLOSED",
        abbrName: CODE,
        englishName: "Example Closed Fund",
        status: "inactive",
        initDate: day(400),
        cancelDate: day(45),
      },
      {
        projId: "P-ACTIVE",
        abbrName: CODE,
        englishName: "Example Live Fund",
        status: "active",
        initDate: day(20),
      },
      { projId: "P-OTHER", abbrName: "EXAMPLE-OTHER", englishName: "Example Other Fund" },
    ])
    .run();
  ctx()
    .marketDb.insert(fundShareClasses)
    .values([
      { projId: "P-CLOSED", className: "main", ticker: null },
      { projId: "P-ACTIVE", className: "main", ticker: CODE },
      { projId: "P-OTHER", className: "main", ticker: "EXAMPLE-OTHER" },
    ])
    .run();
}

beforeEach(() => {
  h.ctx = makeTestDbContext();
  run(() => {
    createBucket(bucket("b1"));
    seedReusedCode();
  });
});

describe("the code log", () => {
  const claims = () =>
    run(() =>
      ctx()
        .marketDb.select()
        .from(fundCodeClaims)
        .orderBy(fundCodeClaims.codeKey, fundCodeClaims.projId, fundCodeClaims.className)
        .all()
        .map((c) => `${c.codeKey} ${c.projId}/${c.className} ${c.source}`),
    );

  it("keeps a renamed class's old code", () => {
    run(() => {
      ctx()
        .marketDb.insert(fundCatalog)
        .values({ projId: "P-RENAMED", abbrName: "EXAMPLE-NEW", englishName: "Example Renamed" })
        .run();
      upsertShareClasses([{ projId: "P-RENAMED", className: "main", ticker: "EXAMPLE-OLD" }]);
      upsertShareClasses([{ projId: "P-RENAMED", className: "main", ticker: "EXAMPLE-NEW" }]);
    });
    expect(claims()).toEqual([
      "EXAMPLE-NEW P-RENAMED/main class_refresh",
      "EXAMPLE-OLD P-RENAMED/main class_refresh",
    ]);
  });

  it("doesn't count a code given up as seen on the run that gave it up", () => {
    run(() => {
      ctx()
        .marketDb.insert(fundCatalog)
        .values({ projId: "P-RENAMED", abbrName: "EXAMPLE-NEW", englishName: "Example Renamed" })
        .run();
      upsertShareClasses([{ projId: "P-RENAMED", className: "main", ticker: "EXAMPLE-OLD" }]);
      ctx().marketDb.update(fundCodeClaims).set({ lastSeen: "2020-01-02" }).run();
      upsertShareClasses([{ projId: "P-RENAMED", className: "main", ticker: "EXAMPLE-NEW" }]);
    });
    const old = run(() =>
      ctx()
        .marketDb.select()
        .from(fundCodeClaims)
        .where(eq(fundCodeClaims.codeKey, "EXAMPLE-OLD"))
        .get(),
    );
    expect(old?.lastSeen).toBe("2020-01-02");
  });

  it("keeps the claim of a class that gave its code to another fund", () => {
    run(() => {
      ctx().marketDb.delete(fundShareClasses).run();
      ctx().marketDb.delete(fundCatalog).run();
      ctx()
        .marketDb.insert(fundCatalog)
        .values([
          { projId: "P-A", abbrName: "EXAMPLE-RECYCLED", englishName: "Example A" },
          { projId: "P-B", abbrName: "EXAMPLE-RECYCLED", englishName: "Example B" },
        ])
        .run();
      upsertShareClasses([{ projId: "P-B", className: "main", ticker: "EXAMPLE-RECYCLED" }]);
      ctx().marketDb.delete(fundCodeClaims).run();
      upsertShareClasses([{ projId: "P-A", className: "main", ticker: "EXAMPLE-RECYCLED" }]);
    });
    expect(claims()).toEqual([
      "EXAMPLE-RECYCLED P-A/main class_refresh",
      "EXAMPLE-RECYCLED P-B/main class_refresh",
    ]);
  });

  it("logs a named class's own name as its code", () => {
    run(() => {
      ctx()
        .marketDb.insert(fundCatalog)
        .values({ projId: "P-MULTI", abbrName: "EXAMPLE", englishName: "Example Multi" })
        .run();
      upsertShareClasses([{ projId: "P-MULTI", className: "EXAMPLE-A", ticker: "EXAMPLE-A" }]);
    });
    expect(claims()).toEqual(["EXAMPLE-A P-MULTI/EXAMPLE-A class_refresh"]);
  });

  it("moves the last sighting forward, never the first", () => {
    run(() => {
      const claim = { code: "EXAMPLE-X", projId: "P-X", className: "main" };
      recordCodeClaims(ctx().marketDb, [claim], "class_refresh");
      ctx()
        .marketDb.update(fundCodeClaims)
        .set({ firstSeen: "2020-01-01", lastSeen: "2020-01-02" })
        .run();
      recordCodeClaims(ctx().marketDb, [claim], "class_refresh");
      recordCodeClaims(ctx().marketDb, [claim], "catalog", { seen: false });
    });
    const c = run(() => ctx().marketDb.select().from(fundCodeClaims).get());
    expect(c).toMatchObject({ source: "class_refresh", firstSeen: "2020-01-01" });
    expect(c?.lastSeen).toBe(day(0));
  });

  describe("seeded at boot", () => {
    const seed = () => run(() => seedCodeClaims(ctx().appDb, ctx().marketDb));

    it("takes the catalog's codes and every anchored holding's code", () => {
      run(() => {
        // A holding still recorded under a fund's old code, anchored to its class.
        ctx()
          .appDb.insert(holdingsTable)
          .values({
            bucketId: "b1",
            ticker: "EXAMPLE-BEFORE-RENAME",
            englishName: "Example",
            quoteSource: "thai_mutual_fund",
            catalogProjId: "P-OTHER",
            catalogClassName: "main",
          })
          .run();
        // Custom assets carry no anchor and add nothing.
        ctx()
          .appDb.insert(holdingsTable)
          .values({
            bucketId: "b1",
            ticker: "EXAMPLE-CUSTOM",
            englishName: "Example",
            quoteSource: "manual",
          })
          .run();
      });
      seed();
      expect(claims()).toEqual([
        "EXAMPLE-BEFORE-RENAME P-OTHER/main holding_anchor",
        "EXAMPLE-OTHER P-OTHER/main catalog",
        "EXAMPLE-REUSED P-ACTIVE/main catalog",
        // The closed fund's own code, though its class gave the code up.
        "EXAMPLE-REUSED P-CLOSED/main catalog",
      ]);
    });

    it("takes a fund-only anchor's code when the fund has one class it can mean", () => {
      const anchored = (ticker: string, projId: string) =>
        ctx()
          .appDb.insert(holdingsTable)
          .values({
            bucketId: "b1",
            ticker,
            englishName: "Example",
            quoteSource: "thai_mutual_fund",
            catalogProjId: projId,
          })
          .run();
      run(() => {
        ctx()
          .marketDb.insert(fundCatalog)
          .values({ projId: "P-MULTI", abbrName: "EXAMPLE-M", englishName: "Example Multi" })
          .run();
        ctx()
          .marketDb.insert(fundShareClasses)
          .values([
            { projId: "P-MULTI", className: "EXAMPLE-M-A", ticker: "EXAMPLE-M-A" },
            { projId: "P-MULTI", className: "EXAMPLE-M-B", ticker: "EXAMPLE-M-B" },
          ])
          .run();
        anchored("EXAMPLE-BEFORE-RENAME", "P-OTHER");
        anchored("EXAMPLE-M-OLD", "P-MULTI");
      });
      seed();
      expect(claims()).toContain("EXAMPLE-BEFORE-RENAME P-OTHER/main holding_anchor");
      expect(claims().filter((c) => c.startsWith("EXAMPLE-M-OLD"))).toEqual([]);
    });

    it("leaves a parent code of a fund sold only as named classes out", () => {
      run(() => {
        ctx()
          .marketDb.insert(fundCatalog)
          .values({ projId: "P-MULTI", abbrName: "EXAMPLE-PARENT", englishName: "Example Multi" })
          .run();
        ctx()
          .marketDb.insert(fundShareClasses)
          .values({ projId: "P-MULTI", className: "EXAMPLE-PARENT-A", ticker: "EXAMPLE-PARENT-A" })
          .run();
      });
      seed();
      expect(claims().filter((c) => c.includes("P-MULTI"))).toEqual([
        "EXAMPLE-PARENT-A P-MULTI/EXAMPLE-PARENT-A catalog",
      ]);
    });

    it("waits for the share classes before taking the catalog's codes", () => {
      run(() => {
        ctx().marketDb.delete(fundShareClasses).run();
        ctx()
          .marketDb.insert(fundCatalog)
          .values({ projId: "P-MULTI", abbrName: "EXAMPLE-PARENT", englishName: "Example Multi" })
          .run();
      });
      seed();
      // A multi-class fund's parent code would look like a "main" class claim.
      expect(claims()).toEqual([]);
      run(() =>
        ctx()
          .marketDb.insert(fundShareClasses)
          .values([
            { projId: "P-ACTIVE", className: "main", ticker: CODE },
            { projId: "P-MULTI", className: "EXAMPLE-PARENT-A", ticker: "EXAMPLE-PARENT-A" },
          ])
          .run(),
      );
      seed();
      expect(claims()).toContain("EXAMPLE-REUSED P-ACTIVE/main catalog");
      expect(claims().filter((c) => c.includes("P-MULTI"))).toEqual([
        "EXAMPLE-PARENT-A P-MULTI/EXAMPLE-PARENT-A catalog",
      ]);
    });

    it("adds new holdings' codes once the catalog's are in", () => {
      seed();
      run(() =>
        ctx()
          .appDb.insert(holdingsTable)
          .values({
            bucketId: "b1",
            ticker: "EXAMPLE-LATER",
            englishName: "Example",
            quoteSource: "thai_mutual_fund",
            catalogProjId: "P-OTHER",
            catalogClassName: "main",
          })
          .run(),
      );
      run(() =>
        ctx()
          .marketDb.insert(fundCatalog)
          .values({ projId: "P-NEW", abbrName: "EXAMPLE-NEW", englishName: "Example New" })
          .run(),
      );
      seed();
      expect(claims()).toContain("EXAMPLE-LATER P-OTHER/main holding_anchor");
      // The catalog pass ran once: a fund listed since is left to the class refresh.
      expect(claims().some((c) => c.includes("P-NEW"))).toBe(false);
    });

    it("changes nothing when it runs again", () => {
      seed();
      const once = run(() => ctx().marketDb.select().from(fundCodeClaims).all());
      seed();
      expect(run(() => ctx().marketDb.select().from(fundCodeClaims).all())).toEqual(once);
    });
  });
});
