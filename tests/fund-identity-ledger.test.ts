import { asc, eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { runWithDbContext } from "@/lib/db/context";
import { createBucket } from "@/lib/db/queries/buckets";
import { createHoldingViaLedger, editHoldingViaLedger } from "@/lib/db/queries/project-holdings";
import {
  restoreTransactions,
  updateTransaction,
  updateTransactions,
} from "@/lib/db/queries/transactions";
import {
  fundCatalog,
  fundShareClasses,
  holdings as holdingsTable,
  transactions as txTable,
} from "@/lib/db/schema";
import { applyHoldingProposal } from "@/lib/portfolio/apply-holding-proposal";
import {
  recordTransactions,
  type TransactionInput,
  txnInput,
} from "@/lib/portfolio/record-transactions";
import { makeTestDbContext } from "@/tests/db-helpers";

// ADR 0007, first step: a fund someone states for a row is stored on that row, and
// nothing the app works out is. The holding is still bound exactly as before.
// Synthetic codes.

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

const row = (daysAgo: number, over: Partial<TransactionInput> = {}): TransactionInput =>
  txnInput.parse({
    tradeDate: day(daysAgo),
    kind: "buy",
    ticker: CODE,
    units: 10,
    amount: 100,
    quoteSource: "thai_mutual_fund",
    ...over,
  });

const ledger = () =>
  run(() =>
    ctx()
      .appDb.select({
        id: txTable.id,
        ticker: txTable.ticker,
        fundProjId: txTable.fundProjId,
        fundClassName: txTable.fundClassName,
      })
      .from(txTable)
      .orderBy(asc(txTable.id))
      .all(),
  );
const boundTo = () => run(() => ctx().appDb.select().from(holdingsTable).get()?.catalogProjId);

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

describe("a stated fund on the ledger", () => {
  it("stores the pick on the row that made it, and nothing on the others", () => {
    run(() => recordTransactions("b1", [row(60, { fundProjId: "P-ACTIVE" }), row(55), row(50)]));
    expect(ledger().map((r) => [r.fundProjId, r.fundClassName])).toEqual([
      ["P-ACTIVE", "main"],
      [null, null],
      [null, null],
    ]);
    // The holding is bound as before: the pick decides a new holding.
    expect(boundTo()).toBe("P-ACTIVE");
  });

  it("never stores a fund on a cash row", () => {
    run(() =>
      recordTransactions("b1", [
        row(60, { fundProjId: "P-ACTIVE" }),
        row(60, {
          kind: "deposit",
          quoteSource: "cash",
          units: undefined,
          amount: 100,
          fundProjId: "P-ACTIVE",
        }),
      ]),
    );
    expect(ledger().map((r) => r.fundProjId)).toEqual(["P-ACTIVE", null]);
  });

  it("never stores the fund the dates link a row to", () => {
    run(() => recordTransactions("b1", [row(60)]));
    expect(boundTo()).toBe("P-CLOSED");
    expect(ledger()[0]).toMatchObject({ fundProjId: null, fundClassName: null });
  });

  it("stores nothing for a row moved to a renamed fund's ledger code", () => {
    const given = [row(60, { ticker: "EXAMPLE-OTHER", fundProjId: "P-ACTIVE" })];
    const moved = { rows: given, moved: new Set([0]), recordedUnder: [] };
    const symbol = { projId: "P-ACTIVE", className: "main", currentTicker: CODE, isin: null };
    run(() => recordTransactions("b1", given, moved, new Map([["EXAMPLE-OTHER", symbol]])));
    expect(ledger()[0]).toMatchObject({ fundProjId: null, fundClassName: null });
  });

  it("stores the Advisor holding card's pick on its opening row", () => {
    const result = run(() =>
      applyHoldingProposal({
        bucketId: "b1",
        ticker: CODE,
        englishName: "Example",
        units: 5,
        quoteSource: "thai_mutual_fund",
        fundProjId: "P-CLOSED",
      }),
    );
    expect(result.ok).toBe(true);
    expect(ledger()).toEqual([
      expect.objectContaining({ fundProjId: "P-CLOSED", fundClassName: "main" }),
    ]);
  });

  it("stores a holding's pick only when it is a Thai fund", () => {
    const create = (quoteSource: string) =>
      run(() =>
        createHoldingViaLedger({
          bucketId: "b1",
          ticker: CODE,
          englishName: "Example",
          units: 5,
          quoteSource,
          bindTo: { projId: "P-CLOSED", className: "main", currentTicker: CODE, isin: null },
        }),
      );
    create("manual");
    expect(ledger()[0]).toMatchObject({ fundProjId: null, fundClassName: null });
  });

  describe("an edit", () => {
    beforeEach(() => {
      run(() => recordTransactions("b1", [row(60, { fundProjId: "P-CLOSED" })]));
    });
    const id = () => ledger()[0].id;

    it("keeps the fund when only the case of the code changes", () => {
      run(() => updateTransaction(id(), ["b1"], { ticker: CODE.toLowerCase(), units: 12 }));
      expect(ledger()[0]).toMatchObject({ fundProjId: "P-CLOSED", fundClassName: "main" });
    });

    it("drops the fund with the code it named", () => {
      run(() => updateTransaction(id(), ["b1"], { ticker: "EXAMPLE-OTHER" }));
      expect(ledger()[0]).toMatchObject({ fundProjId: null, fundClassName: null });
    });

    it("drops the fund when the row stops being a Thai fund", () => {
      run(() => updateTransactions([{ id: id(), patch: { quoteSource: "manual" } }], ["b1"]));
      expect(ledger()[0]).toMatchObject({ fundProjId: null, fundClassName: null });
    });

    it("drops the fund when the holding's code is edited", () => {
      const holdingId = run(() => ctx().appDb.select().from(holdingsTable).get()?.id);
      run(() => editHoldingViaLedger(holdingId ?? -1, { ticker: "EXAMPLE-RENAMED" }));
      expect(ledger()[0]).toMatchObject({ fundProjId: null, fundClassName: null });
    });

    it("is undone with the rest of the row", () => {
      const before = run(() =>
        ctx().appDb.select().from(txTable).where(eq(txTable.id, id())).all(),
      );
      run(() => updateTransaction(id(), ["b1"], { ticker: "EXAMPLE-OTHER" }));
      run(() => restoreTransactions(before, ["b1"]));
      expect(ledger()[0]).toMatchObject({ ticker: CODE, fundProjId: "P-CLOSED" });
    });
  });
});
