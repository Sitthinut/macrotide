import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { runWithDbContext } from "@/lib/db/context";
import { createBucket } from "@/lib/db/queries/buckets";
import { resolveCatalogSymbol } from "@/lib/db/queries/funds";
import { listHoldings } from "@/lib/db/queries/holdings";
import { createHoldingViaLedger, reconcileHoldingCatalog } from "@/lib/db/queries/project-holdings";
import { listHeldShareClassTickers, upsertShareClasses } from "@/lib/db/queries/share-classes";
import { insertTransactions } from "@/lib/db/queries/transactions";
import { fundCatalog, fundShareClasses, holdings as holdingsTable } from "@/lib/db/schema";
import { makeTestDbContext } from "@/tests/db-helpers";

// A fund code is a CURRENT claim: when a class gives it up, the code's new owner
// is the holding's successor only if it is the SAME fund (same proj_id). A
// different fund taking the code must never be priced, named or re-anchored as the
// old holding's fund. Synthetic codes only.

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
function hold(ticker: string) {
  createHoldingViaLedger({
    bucketId: "b1",
    ticker,
    englishName: "Original Fund",
    quoteSource: "thai_mutual_fund",
    units: 10,
  });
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
    expect(out.warm).toEqual([]);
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
    expect(out.warm).toEqual([]);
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
