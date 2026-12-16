import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { runWithDbContext } from "@/lib/db/context";
import { createBucket } from "@/lib/db/queries/buckets";
import { heldLedgerCodes, listHoldings } from "@/lib/db/queries/holdings";
import { createHoldingViaLedger } from "@/lib/db/queries/project-holdings";
import { insertTransactions, listTransactionsByBucket } from "@/lib/db/queries/transactions";
import { fundCatalog, fundShareClasses } from "@/lib/db/schema";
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

describe("a renamed holding carries its ledger code", () => {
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
    expect(held[0]).toMatchObject({ ticker: "EXAMPLE-FUND-A", ledgerTicker: "example-fund-a" });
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
