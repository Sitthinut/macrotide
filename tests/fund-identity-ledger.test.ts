import { asc, eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { runWithDbContext } from "@/lib/db/context";
import { createBucket } from "@/lib/db/queries/buckets";
import {
  FundChoiceError,
  sharedCodeFunds,
  statedFundEdit,
  withFundReads,
} from "@/lib/db/queries/fund-links";
import { listHoldings } from "@/lib/db/queries/holdings";
import { createHoldingViaLedger, editHoldingViaLedger } from "@/lib/db/queries/project-holdings";
import {
  listTransactionsByBucket,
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
import { fundPickLine } from "@/lib/portfolio/reused-code";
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

/** The closed fund runs on to 25 days ago, into the live fund's offering fortnight. */
const overlap = () =>
  run(() =>
    ctx()
      .marketDb.update(fundCatalog)
      .set({ cancelDate: day(25) })
      .where(eq(fundCatalog.projId, "P-CLOSED"))
      .run(),
  );

beforeEach(() => {
  h.ctx = makeTestDbContext();
  run(() => {
    createBucket(bucket("b1"));
    seedReusedCode();
  });
});

describe("a stated fund on the ledger", () => {
  it("stores the pick on the row that made it, and nothing on the others", () => {
    overlap();
    run(() => recordTransactions("b1", [row(30, { fundProjId: "P-CLOSED" }), row(55), row(50)]));
    expect(ledger().map((r) => [r.fundProjId, r.fundClassName])).toEqual([
      ["P-CLOSED", "main"],
      [null, null],
      [null, null],
    ]);
    expect(boundTo()).toBe("P-CLOSED");
  });

  it("never stores a fund on a cash row", () => {
    run(() =>
      recordTransactions("b1", [
        row(30, { fundProjId: "P-ACTIVE" }),
        row(30, {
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
    // Nor its position key: the row keeps the code it was recorded under.
    expect(ledger()[0]).toMatchObject({ ticker: CODE, fundProjId: null, fundClassName: null });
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
        fundProjId: "P-ACTIVE",
      }),
    );
    expect(result.ok).toBe(true);
    expect(ledger()).toEqual([
      expect.objectContaining({ fundProjId: "P-ACTIVE", fundClassName: "main" }),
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

describe("renaming a holding", () => {
  it("keeps its row, id and metadata, cash and custom alike", () => {
    for (const [ticker, quoteSource] of [
      ["EXAMPLE CASH", "cash"],
      ["EXAMPLE-CUSTOM", "market"],
    ] as const) {
      const made = run(() =>
        createHoldingViaLedger({
          bucketId: "b1",
          ticker,
          englishName: ticker,
          units: 5,
          quoteSource,
        }),
      );
      const id = made?.id ?? -1;
      const renamed = `${ticker}-NEW`;
      const returned = run(() =>
        editHoldingViaLedger(id, { ticker: renamed, englishName: "Renamed name" }),
      );
      expect(returned).toMatchObject({ id, ticker: renamed, englishName: "Renamed name" });
      expect(run(() => listHoldings("b1")).find((h) => h.id === id)).toMatchObject({
        ticker: renamed,
        englishName: "Renamed name",
      });
    }
  });
});

describe("setting or clearing a fund on a saved row", () => {
  // The closed fund runs on to 10 days ago, past the live fund's start 20 days ago:
  // a buy between them is one the dates can't decide.
  beforeEach(() => {
    run(() => {
      ctx()
        .marketDb.update(fundCatalog)
        .set({ cancelDate: day(10) })
        .where(eq(fundCatalog.projId, "P-CLOSED"))
        .run();
      recordTransactions("b1", [row(15)]);
    });
  });
  const saved = () => run(() => withFundReads(listTransactionsByBucket("b1")))[0];
  const setFund = (fundProjId: string | null, daysAgo = 15) =>
    run(() => {
      const r = listTransactionsByBucket("b1")[0];
      const patch = statedFundEdit({ ...r, tradeDate: day(daysAgo) }, fundProjId);
      return updateTransaction(r.id, ["b1"], { ...patch, tradeDate: day(daysAgo) });
    });

  it("words the notice for entries to settle by their count", () => {
    expect(fundPickLine(1)).toBe("1 entry needs its fund picked");
    expect(fundPickLine(3)).toBe("3 entries need their fund picked");
  });

  it("reads a row the dates can't decide as needing a pick", () => {
    expect(saved().fund).toMatchObject({ projId: "P-ACTIVE", flag: "needs_pick" });
  });

  it("carries a flagged row's funds, so its switch needs no second request", () => {
    expect(
      saved()
        .fundCode?.funds.map((f) => f.projId)
        .sort(),
    ).toEqual(["P-ACTIVE", "P-CLOSED"]);
    setFund("P-CLOSED");
    expect(saved().fundCode).toBeUndefined();
  });

  it("stores a fund that was open on the row's date, and follows it", () => {
    setFund("P-CLOSED");
    expect(saved()).toMatchObject({ fundProjId: "P-CLOSED", fundClassName: "main" });
    expect(saved().fund).toMatchObject({ projId: "P-CLOSED", by: "pick", flag: null });
  });

  it("clears a pick back to the date rule", () => {
    setFund("P-CLOSED");
    setFund(null);
    expect(saved()).toMatchObject({ fundProjId: null, fundClassName: null });
    expect(saved().fund).toMatchObject({ flag: "needs_pick" });
  });

  it("marks the holding to check, and names its fund for the Advisor, until a pick", () => {
    const held = () => run(() => listHoldings("b1"));
    const rowId = run(() => listTransactionsByBucket("b1")[0].id);
    expect(held()[0].fundCheck).toEqual({ count: 1, firstRowId: rowId });
    expect(run(() => sharedCodeFunds(held()))).toEqual([
      { ticker: CODE, fund: "Example Live Fund", status: "live", check: true },
    ]);
    setFund("P-CLOSED");
    expect(held()[0].fundCheck).toBeUndefined();
    expect(run(() => sharedCodeFunds(held()))).toEqual([
      { ticker: CODE, fund: "Example Closed Fund", status: "closed", check: false },
    ]);
  });

  it("refuses a fund that wasn't open on the row's date", () => {
    expect(() => setFund("P-CLOSED", 5)).toThrow(FundChoiceError);
    expect(saved().fundProjId).toBeNull();
  });
});
