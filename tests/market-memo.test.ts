import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { recordCodeClaims } from "@/lib/db/code-claims";
import { runWithDbContext } from "@/lib/db/context";
import { createBucket } from "@/lib/db/queries/buckets";
import { withFundReads } from "@/lib/db/queries/fund-links";
import { listFundsUnderCode, navTickerFor } from "@/lib/db/queries/funds";
import { insertTransactions, listTransactionsByBucket } from "@/lib/db/queries/transactions";
import { fundCatalog, fundShareClasses } from "@/lib/db/schema";
import { makeTestDbContext } from "@/tests/db-helpers";

// What every fold asks of the catalog is remembered until market.db changes.

const h = vi.hoisted(() => ({ ctx: null as ReturnType<typeof makeTestDbContext> | null }));
function ctx() {
  if (!h.ctx) throw new Error("no ctx");
  return h.ctx;
}
function run<T>(fn: () => T): T {
  return runWithDbContext(ctx(), fn) as T;
}

const CODES = Array.from({ length: 20 }, (_, i) => `EXAMPLE-FUND-${i + 1}`);

function seedFund(projId: string, ticker: string) {
  ctx()
    .marketDb.insert(fundCatalog)
    .values({ projId, abbrName: ticker, englishName: `Fund ${projId}`, status: "active" })
    .run();
  ctx().marketDb.insert(fundShareClasses).values({ projId, className: "main", ticker }).run();
}

/** The market.db statements `fn` prepares (Drizzle prepares one per query). */
function marketQueries(fn: () => void): number {
  const prepare = vi.spyOn(ctx().marketSqlite, "prepare");
  run(fn);
  const n = prepare.mock.calls.length;
  prepare.mockRestore();
  return n;
}

beforeEach(() => {
  h.ctx = makeTestDbContext();
  run(() => {
    createBucket({
      id: "b1",
      name: "Core",
      typeLabel: "Free",
      icon: "wallet",
      color: "#3b82f6",
      brokerage: "Example",
      notes: null,
      goalText: null,
      targetModelId: null,
      targetAllocation: null,
    });
    CODES.forEach((ticker, i) => {
      seedFund(`P${i + 1}`, ticker);
    });
    insertTransactions(
      CODES.map((ticker) => ({
        bucketId: "b1",
        ticker,
        englishName: ticker,
        quoteSource: "thai_mutual_fund",
        kind: "buy" as const,
        tradeDate: "2026-01-05",
        units: 10,
        pricePerUnit: 10,
        amount: -100,
      })),
    );
  });
});

describe("the funds under a code, remembered", () => {
  it("asks the catalog nothing for a second fold of the same codes", () => {
    const fold = () => {
      withFundReads(listTransactionsByBucket("b1"));
    };
    seedFund("P-NEW", "EXAMPLE-UNRELATED"); // any write starts it over
    expect(marketQueries(fold)).toBeGreaterThan(CODES.length);
    expect(marketQueries(fold)).toBe(0);
  });

  it("can't be changed by a caller", () => {
    const funds = run(() => listFundsUnderCode(CODES[0]));
    expect(() => (funds as unknown[]).pop()).toThrow(TypeError);
    expect(() => {
      funds[0].closed = true;
    }).toThrow(TypeError);
    expect(() => {
      funds[0].symbol.projId = "P-OTHER";
    }).toThrow(TypeError);
    expect(run(() => listFundsUnderCode(CODES[0])[0])).toMatchObject({
      closed: false,
      symbol: { projId: "P1" },
    });
  });

  it("reads again after any write to the market database", () => {
    const code = CODES[0];
    const under = () => run(() => listFundsUnderCode(code).map((f) => f.projId));
    const nav = () =>
      run(() => navTickerFor({ ticker: code, catalogProjId: "P1", catalogClassName: "main" }));
    expect([under(), nav()]).toEqual([["P1"], code]);
    run(() =>
      recordCodeClaims(
        ctx().marketDb,
        [{ code, projId: "P2", className: "main" }],
        "class_refresh",
      ),
    );
    expect(under().sort()).toEqual(["P1", "P2"]);
    ctx()
      .marketDb.update(fundShareClasses)
      .set({ ticker: "EXAMPLE-NEW" })
      .where(eq(fundShareClasses.projId, "P1"))
      .run();
    expect(nav()).toBe("EXAMPLE-NEW");
  });

  it("keeps nothing read inside a write that rolled back", () => {
    const under = () => listFundsUnderCode("EXAMPLE-LATER").length;
    expect(() =>
      run(() =>
        ctx().marketDb.transaction(() => {
          seedFund("P-LATER", "EXAMPLE-LATER");
          expect(under()).toBe(1);
          throw new Error("undo");
        }),
      ),
    ).toThrow("undo");
    expect(run(under)).toBe(0);
  });
});
