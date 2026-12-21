import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { recordCodeClaims } from "@/lib/db/code-claims";
import { runWithDbContext } from "@/lib/db/context";
import { createBucket } from "@/lib/db/queries/buckets";
import { heldLedgerCodes, listHoldings } from "@/lib/db/queries/holdings";
import {
  createHoldingViaLedger,
  deleteHoldingViaLedger,
  editHoldingViaLedger,
  rebuildHoldingsForBucket,
} from "@/lib/db/queries/project-holdings";
import { insertTransactions, listTransactionsByBucket } from "@/lib/db/queries/transactions";
import {
  fundCatalog,
  fundShareClasses,
  holdings as holdingsTable,
  transactions as transactionsTable,
} from "@/lib/db/schema";
import { savedTicker } from "@/lib/portfolio/ledger-ticker";
import { recordTransactions, txnInput } from "@/lib/portfolio/record-transactions";
import { makeTestDbContext } from "@/tests/db-helpers";

// A renamed fund shows its current code, but its ledger rows keep the code they were
// recorded under. Activity recorded for it goes under that ledger code, so it
// offsets the units held there. Synthetic codes only.

const h = vi.hoisted(() => ({ ctx: null as ReturnType<typeof makeTestDbContext> | null }));
function ctx() {
  if (!h.ctx) throw new Error("no ctx");
  return h.ctx;
}
function run<T>(fn: () => T): T {
  return runWithDbContext(ctx(), fn) as T;
}

function bucket(id: string) {
  return {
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
  };
}

function seedFund(projId: string, ticker: string) {
  ctx()
    .marketDb.insert(fundCatalog)
    .values({ projId, abbrName: ticker, englishName: `Fund ${projId}` })
    .run();
  ctx().marketDb.insert(fundShareClasses).values({ projId, className: "main", ticker }).run();
}

/** The nightly catalog refresh renaming a fund's code (proj_id stable). */
function renameFundCode(projId: string, newTicker: string) {
  ctx()
    .marketDb.update(fundShareClasses)
    .set({ ticker: newTicker })
    .where(eq(fundShareClasses.projId, projId))
    .run();
  ctx()
    .marketDb.update(fundCatalog)
    .set({ abbrName: newTicker })
    .where(eq(fundCatalog.projId, projId))
    .run();
}

function hold(bucketId: string, ticker: string, units: number) {
  createHoldingViaLedger({
    bucketId,
    ticker,
    englishName: ticker,
    quoteSource: "thai_mutual_fund",
    units,
    acquiredOn: "2026-01-02",
  });
}

const row = (o: Record<string, unknown>) =>
  txnInput.parse({ tradeDate: "2026-11-02", amount: 0, ...o });

/** A fund held under EXAMPLE-OLD-A in portfolio b1, since renamed to EXAMPLE-NEW-B. */
function renamedHolding() {
  seedFund("P1", "EXAMPLE-OLD-A");
  hold("b1", "EXAMPLE-OLD-A", 10);
  renameFundCode("P1", "EXAMPLE-NEW-B");
}

beforeEach(() => {
  h.ctx = makeTestDbContext();
  run(() => {
    createBucket(bucket("b1"));
    createBucket(bucket("b2"));
  });
});

describe("a holding whose fund's class record changes", () => {
  const idAfter = (change: () => void) =>
    run(() => {
      seedFund("P1", "EXAMPLE-OLD-A");
      hold("b1", "EXAMPLE-OLD-A", 10);
      const before = listHoldings("b1")[0].id;
      change();
      rebuildHoldingsForBucket("b1");
      return [before, ...listHoldings("b1").map((x) => x.id)];
    });

  it("keeps its row when a single-class fund splits into named classes", () => {
    const [before, ...after] = idAfter(() => {
      ctx()
        .marketDb.update(fundShareClasses)
        .set({ className: "EXAMPLE-OLD-A" })
        .where(eq(fundShareClasses.projId, "P1"))
        .run();
    });
    expect(after).toEqual([before]);
  });

  it("keeps a row with no key yet, though its anchor is another fund's", () => {
    const [before, ...after] = idAfter(() => {
      ctx().appDb.update(holdingsTable).set({ positionKey: null, catalogProjId: "P-STALE" }).run();
    });
    expect(after).toEqual([before]);
    expect(run(() => listHoldings("b1")[0])).toMatchObject({
      catalogProjId: "P1",
      positionKey: "EXAMPLE-OLD-A",
    });
  });

  it("keeps its row when it recorded the fund but no class", () => {
    const [before, ...after] = idAfter(() => {
      ctx().appDb.update(holdingsTable).set({ catalogClassName: null }).run();
    });
    expect(after).toEqual([before]);
  });
});

describe("correcting a holding's fund code", () => {
  it("keeps the row and its details, now anchored to the other fund", () => {
    const [id, returned] = run(() => {
      seedFund("P1", "EXAMPLE-TYPED-A");
      seedFund("P2", "EXAMPLE-MEANT-B");
      const id =
        createHoldingViaLedger({
          bucketId: "b1",
          ticker: "EXAMPLE-TYPED-A",
          englishName: "Example",
          quoteSource: "thai_mutual_fund",
          units: 10,
          category: "Kept category",
        })?.id ?? -1;
      return [id, editHoldingViaLedger(id, { ticker: "EXAMPLE-MEANT-B" })];
    });
    const corrected = {
      id,
      ticker: "EXAMPLE-MEANT-B",
      positionKey: "EXAMPLE-MEANT-B",
      units: 10,
      category: "Kept category",
      catalogProjId: "P2",
      catalogClassName: "main",
    };
    expect(returned).toMatchObject(corrected);
    expect(run(() => listHoldings("b1").map((x) => [x.id, x.catalogProjId, x.units]))).toEqual([
      [id, "P2", 10],
    ]);
    expect(ctx().appDb.select().from(holdingsTable).get()?.category).toBe("Kept category");
  });
});

describe("correcting a code to one the portfolio already holds", () => {
  it.each([
    ["added first", ["EXAMPLE-TYPED-A", "EXAMPLE-MEANT-B"]],
    ["added second", ["EXAMPLE-MEANT-B", "EXAMPLE-TYPED-A"]],
  ])("returns the holding the two became, the mistyped one %s", (_, order) => {
    const [returned, listed] = run(() => {
      seedFund("P1", "EXAMPLE-TYPED-A");
      seedFund("P2", "EXAMPLE-MEANT-B");
      for (const code of order) hold("b1", code, 10);
      const typed = listHoldings("b1").find((x) => x.catalogProjId === "P1");
      return [
        editHoldingViaLedger(typed?.id ?? -1, { ticker: "EXAMPLE-MEANT-B" }),
        listHoldings("b1"),
      ];
    });
    expect(listed).toHaveLength(1);
    expect(returned).toMatchObject({ id: listed[0].id, catalogProjId: "P2" });
    expect(returned?.units).toBe(listed[0].units);
  });
});

describe("a position key that passes from one row to another", () => {
  const held = () =>
    listHoldings("b1")
      .map((x) => `${x.catalogProjId} ${x.positionKey} ${x.units}`)
      .sort();

  it("goes to the fund re-registered under the code", () => {
    run(() => {
      seedFund("P1", "EXAMPLE-OLD-A");
      hold("b1", "EXAMPLE-OLD-A", 10);
      ctx().marketDb.delete(fundShareClasses).run();
      ctx().marketDb.delete(fundCatalog).run();
      seedFund("P2", "EXAMPLE-OLD-A");
      rebuildHoldingsForBucket("b1");
    });
    expect(run(held)).toEqual(["P2 EXAMPLE-OLD-A 10"]);
  });

  it("moves along when one held fund takes the code another gave up", () => {
    const ids = () => new Map(listHoldings("b1").map((x) => [x.catalogProjId, x.id]));
    const [before, after] = run(() => {
      seedFund("P1", "EXAMPLE-A");
      seedFund("P2", "EXAMPLE-B");
      hold("b1", "EXAMPLE-A", 10);
      hold("b1", "EXAMPLE-B", 20);
      // Each row states its fund, so only the keys move.
      for (const [code, projId] of [
        ["EXAMPLE-A", "P1"],
        ["EXAMPLE-B", "P2"],
      ]) {
        recordCodeClaims(ctx().marketDb, [{ code, projId, className: "main" }], "class_refresh");
        ctx()
          .appDb.update(transactionsTable)
          .set({ fundProjId: projId, fundClassName: "main" })
          .where(eq(transactionsTable.ticker, code))
          .run();
      }
      const before = ids();
      renameFundCode("P2", "EXAMPLE-C");
      renameFundCode("P1", "EXAMPLE-B");
      rebuildHoldingsForBucket("b1");
      return [before, ids()];
    });
    expect(run(held)).toEqual(["P1 EXAMPLE-B 10", "P2 EXAMPLE-C 20"]);
    expect(after).toEqual(before);
  });
});

describe("editing a holding after a catalog rename, before any rebuild", () => {
  // Held under the old code, then renamed: the stored key is still the old code.
  const renamedUnbuilt = () =>
    run(() => {
      seedFund("P1", "EXAMPLE-OLD-A");
      recordCodeClaims(
        ctx().marketDb,
        [{ code: "EXAMPLE-OLD-A", projId: "P1", className: "main" }],
        "class_refresh",
      );
      hold("b1", "EXAMPLE-OLD-A", 10);
      const id = ctx().appDb.select().from(holdingsTable).get()?.id ?? -1;
      renameFundCode("P1", "EXAMPLE-NEW-B");
      return id;
    });

  it("deletes the position's ledger rows, not only its holding", () => {
    const id = renamedUnbuilt();
    expect(run(() => deleteHoldingViaLedger(id))).toBe(true);
    expect(run(() => listTransactionsByBucket("b1"))).toEqual([]);
    expect(run(() => listHoldings("b1"))).toEqual([]);
  });

  it("edits the units the position has, not a position of zero", () => {
    const id = renamedUnbuilt();
    // The same units are no change: nothing is written.
    const before = run(() => listTransactionsByBucket("b1"));
    run(() => editHoldingViaLedger(id, { units: 10 }));
    expect(run(() => listTransactionsByBucket("b1"))).toEqual(before);
    expect(run(() => editHoldingViaLedger(id, { units: 7 }))).toMatchObject({ id, units: 7 });
    expect(run(() => listTransactionsByBucket("b1"))).toHaveLength(1);
  });
});

describe("a renamed holding carries its ledger code", () => {
  it("keeps its row, and the row's id, through the catalog rename", () => {
    const [before, after] = run(() => {
      seedFund("P1", "EXAMPLE-OLD-A");
      // The code log keeps the old code under the fund, so both codes are one position.
      recordCodeClaims(
        ctx().marketDb,
        [{ code: "EXAMPLE-OLD-A", projId: "P1", className: "main" }],
        "class_refresh",
      );
      hold("b1", "EXAMPLE-OLD-A", 10);
      const before = listHoldings("b1")[0].id;
      renameFundCode("P1", "EXAMPLE-NEW-B");
      rebuildHoldingsForBucket("b1");
      return [before, listHoldings("b1").map((x) => x.id)];
    });
    expect(after).toEqual([before]);
  });

  it("shows the current code and keeps the ledger code beside it", () => {
    const [held] = run(() => {
      renamedHolding();
      return listHoldings("b1");
    });
    expect(held.ticker).toBe("EXAMPLE-NEW-B");
    expect(held.ledgerTicker).toBe("EXAMPLE-OLD-A");
  });

  it("carries none for a fund that was never renamed", () => {
    const [held] = run(() => {
      seedFund("P1", "EXAMPLE-OLD-A");
      hold("b1", "EXAMPLE-OLD-A", 10);
      return listHoldings("b1");
    });
    expect(held.ticker).toBe("EXAMPLE-OLD-A");
    expect(held.ledgerTicker).toBeUndefined();
  });
});

describe("recording under a renamed fund's shown code", () => {
  it("records a sale under the ledger code, so it offsets those units", () => {
    const { result, rows, held } = run(() => {
      renamedHolding();
      // No quoteSource, as a connected app may send: the old code has left the
      // catalog, so the row takes its position's source, not "market".
      const result = recordTransactions("b1", [
        row({ kind: "sell", ticker: "example-new-b", units: 4, amount: 400 }),
      ]);
      return { result, rows: listTransactionsByBucket("b1"), held: listHoldings("b1") };
    });
    expect(result.recordedUnder).toEqual([
      { ticker: "example-new-b", recordedAs: "EXAMPLE-OLD-A" },
    ]);
    const sale = rows.find((r) => r.kind === "sell");
    expect(sale).toMatchObject({ ticker: "EXAMPLE-OLD-A", quoteSource: "thai_mutual_fund" });
    expect(held).toHaveLength(1);
    expect(held[0]).toMatchObject({ ticker: "EXAMPLE-NEW-B", units: 6 });
  });

  it("makes a Balance re-entered under the new code a Restatement, not a second start", () => {
    const rows = run(() => {
      renamedHolding();
      recordTransactions("b1", [
        row({
          kind: "opening",
          ticker: "EXAMPLE-NEW-B",
          units: 12,
          quoteSource: "thai_mutual_fund",
        }),
      ]);
      return listTransactionsByBucket("b1");
    });
    expect(rows.map((r) => [r.ticker, r.kind]).sort()).toEqual([
      ["EXAMPLE-OLD-A", "opening"],
      ["EXAMPLE-OLD-A", "snapshot"],
    ]);
  });

  it("keeps the code when the portfolio holds a position under it directly", () => {
    const { result, rows } = run(() => {
      renamedHolding();
      hold("b1", "EXAMPLE-NEW-B", 3);
      const result = recordTransactions("b1", [
        row({ kind: "sell", ticker: "EXAMPLE-NEW-B", units: 1, amount: 100 }),
      ]);
      return { result, rows: listTransactionsByBucket("b1") };
    });
    expect(result.recordedUnder).toEqual([]);
    expect(rows.find((r) => r.kind === "sell")?.ticker).toBe("EXAMPLE-NEW-B");
  });

  it("keeps the code when several ledger codes show as it", () => {
    const { codes, result, rows } = run(() => {
      // Held under A, renamed to B and bought again under B, then renamed to C.
      seedFund("P1", "EXAMPLE-OLD-A");
      hold("b1", "EXAMPLE-OLD-A", 10);
      renameFundCode("P1", "EXAMPLE-MID-B");
      hold("b1", "EXAMPLE-MID-B", 5);
      renameFundCode("P1", "EXAMPLE-NEW-C");
      const codes = heldLedgerCodes("b1");
      const result = recordTransactions("b1", [
        row({ kind: "sell", ticker: "EXAMPLE-NEW-C", units: 1, amount: 100 }),
      ]);
      return { codes, result, rows: listTransactionsByBucket("b1") };
    });
    expect(codes.size).toBe(0);
    expect(result.recordedUnder).toEqual([]);
    expect(rows.find((r) => r.kind === "sell")?.ticker).toBe("EXAMPLE-NEW-C");
  });

  it("keeps a row whose own source names a different kind of asset", () => {
    const { result, rows } = run(() => {
      renamedHolding();
      const result = recordTransactions("b1", [
        row({
          kind: "buy",
          ticker: "EXAMPLE-NEW-B",
          units: 1,
          amount: 100,
          quoteSource: "market",
        }),
      ]);
      return { result, rows: listTransactionsByBucket("b1") };
    });
    expect(result.recordedUnder).toEqual([]);
    expect(rows.find((r) => r.kind === "buy")?.ticker).toBe("EXAMPLE-NEW-B");
  });

  it("treats a ledger code that differs only in case as held directly", () => {
    const { held, codes, result } = run(() => {
      seedFund("P1", "EXAMPLE-FUND-A");
      insertTransactions([
        {
          bucketId: "b1",
          ticker: "example-fund-a",
          kind: "opening",
          tradeDate: "2026-01-02",
          units: 10,
          amount: 0,
          quoteSource: "thai_mutual_fund",
          tradeCurrency: "THB",
          fxToThb: 1,
        },
      ]);
      const held = listHoldings("b1");
      const codes = heldLedgerCodes("b1");
      const result = recordTransactions("b1", [
        row({ kind: "sell", ticker: "EXAMPLE-FUND-A", units: 4, amount: 400 }),
      ]);
      return { held, codes, result };
    });
    expect(held[0]).toMatchObject({ ticker: "EXAMPLE-FUND-A" });
    expect(codes.size).toBe(0);
    expect(result.recordedUnder).toEqual([]);
    expect(run(() => listHoldings("b1"))).toEqual([
      expect.objectContaining({ ticker: "EXAMPLE-FUND-A", units: 6 }),
    ]);
  });

  it("leaves another portfolio's rows alone", () => {
    const rows = run(() => {
      renamedHolding();
      recordTransactions("b2", [
        row({ kind: "buy", ticker: "EXAMPLE-NEW-B", units: 1, amount: 100 }),
      ]);
      return listTransactionsByBucket("b2");
    });
    expect(rows.map((r) => r.ticker)).toEqual(["EXAMPLE-NEW-B"]);
  });

  it("never moves a cash row", () => {
    const rows = run(() => {
      renamedHolding();
      recordTransactions("b1", [row({ kind: "deposit", ticker: "EXAMPLE-NEW-B", amount: 100 })]);
      return listTransactionsByBucket("b1");
    });
    expect(rows.find((r) => r.kind === "deposit")).toMatchObject({
      ticker: "EXAMPLE-NEW-B",
      quoteSource: "cash",
    });
  });
});

describe("savedTicker", () => {
  const ledger = { ticker: "EXAMPLE-OLD-A", bucketId: "b1" };

  it("saves under the held ledger code in the portfolio it is held in", () => {
    expect(savedTicker({ ticker: "EXAMPLE-NEW-B", ledger }, "b1")).toBe("EXAMPLE-OLD-A");
  });

  it("saves under the shown code in another portfolio, or with no held code", () => {
    expect(savedTicker({ ticker: "EXAMPLE-NEW-B", ledger }, "b2")).toBe("EXAMPLE-NEW-B");
    expect(savedTicker({ ticker: "EXAMPLE-NEW-B" }, "b1")).toBe("EXAMPLE-NEW-B");
  });
});
