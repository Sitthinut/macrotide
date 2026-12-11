import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { getMarketDb, runWithDbContext } from "@/lib/db/context";
import { createBucket, getBucket } from "@/lib/db/queries/buckets";
import { listHeldQuoteKeys, listHoldings } from "@/lib/db/queries/holdings";
import { listFundQuotes } from "@/lib/db/queries/quotes";
import { getPortfolioSeries } from "@/lib/db/queries/series";
import { insertTransactions, listTransactionsByBucket } from "@/lib/db/queries/transactions";
import { fundQuotes, navHistory } from "@/lib/db/schema";
import { fxRatesForHoldings } from "@/lib/market/fx";
import { adaptAggregate, adaptPortfolios } from "@/lib/portfolio/adapter";
import { computeTransactionAnalytics } from "@/lib/portfolio/transaction-analytics";
import { makeTestDbContext } from "@/tests/db-helpers";

// A foreign cash account and a foreign security read the same baht value from
// every path: the holdings snapshot (what read_portfolio, the holdings list and
// health checks see), the All chart and the ledger analytics. Synthetic figures.

// Serve the FX series from the seeded nav_history, as a warm cache would, so the
// test is offline and deterministic.
vi.mock("@/lib/market/cache", () => ({
  getCachedSeries: async (source: string, ticker: string) => {
    const rows = getMarketDb()
      .select()
      .from(navHistory)
      .where(eq(navHistory.ticker, `${source}:${ticker}`))
      .orderBy(navHistory.date)
      .all();
    return { ticker, series: rows.map((r) => ({ date: r.date, close: r.nav })), quote: null };
  },
}));

const h = vi.hoisted(() => ({ ctx: null as ReturnType<typeof makeTestDbContext> | null }));
function run<T>(fn: () => T): T {
  if (!h.ctx) throw new Error("no ctx");
  return runWithDbContext(h.ctx, fn) as T;
}

function daysAgo(n: number): string {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() - n);
  return d.toISOString().slice(0, 10);
}
const DATES = [daysAgo(3), daysAgo(2), daysAgo(1)];

function seedSeries(key: string, values: number[]): void {
  const db = getMarketDb();
  DATES.forEach((date, i) => {
    db.insert(navHistory).values({ ticker: key, date, nav: values[i] }).run();
  });
  db.insert(fundQuotes)
    .values({ ticker: key, nav: values[values.length - 1], updatedAt: new Date().toISOString() })
    .run();
}

const CASH = "Example USD account";
const ETF = "EXETF";

beforeEach(() => {
  h.ctx = makeTestDbContext();
  run(() => {
    createBucket({
      id: "b1",
      name: "Offshore",
      typeLabel: "Free",
      icon: "○",
      color: "#3b82f6",
      brokerage: "TEST",
      notes: null,
      goalText: null,
      targetModelId: null,
      targetAllocation: null,
    });
    // USD/THB 32 → 33 → 35; the ETF is flat in USD, then rises to $110.
    seedSeries("market:THB=X", [32, 33, 35]);
    seedSeries(`market:${ETF}`, [100, 100, 110]);
    insertTransactions([
      {
        bucketId: "b1",
        ticker: CASH,
        englishName: CASH,
        quoteSource: "cash",
        kind: "deposit",
        tradeDate: DATES[0],
        units: 1000,
        amount: -32_000,
        tradeCurrency: "USD",
        fxToThb: 32,
      },
      {
        bucketId: "b1",
        ticker: ETF,
        englishName: "Example ETF",
        quoteSource: "market",
        kind: "buy",
        tradeDate: DATES[1],
        units: 10,
        amount: -33_000,
        tradeCurrency: "USD",
        fxToThb: 33,
      },
    ]);
  });
});

describe("foreign holdings value in baht at today's rate", () => {
  it("re-reads a cash account's currency when its ticker is re-recorded as cash", () => {
    run(() => {
      // First recorded by mistake as a security, then as the USD cash it is.
      insertTransactions([
        {
          bucketId: "b1",
          ticker: "Example second account",
          quoteSource: "market",
          kind: "buy",
          tradeDate: DATES[0],
          units: 1,
          amount: -100,
          tradeCurrency: "THB",
          fxToThb: 1,
        },
      ]);
      insertTransactions([
        {
          bucketId: "b1",
          ticker: "Example second account",
          quoteSource: "cash",
          kind: "cash_balance",
          tradeDate: DATES[1],
          units: 500,
          value: 16_500,
          amount: 0,
          tradeCurrency: "USD",
          fxToThb: 33,
        },
      ]);
      const held = listHoldings().find((x) => x.ticker === "Example second account");
      expect(held).toMatchObject({ quoteSource: "cash", currency: "USD" });
    });
  });

  it("matches the All chart and the ledger analytics, with cost in baht", async () => {
    const { portfolio, rows } = await run(async () => {
      const bucket = getBucket("b1");
      if (!bucket) throw new Error("no bucket");
      const dbHoldings = listHoldings();
      const [p] = adaptPortfolios(
        [bucket],
        dbHoldings,
        listFundQuotes(listHeldQuoteKeys()),
        undefined,
        await fxRatesForHoldings(dbHoldings),
      );
      return { portfolio: p, rows: listTransactionsByBucket("b1") };
    });

    const byTicker = new Map(portfolio.holdings.map((x) => [x.ticker, x]));
    // $1,000 × ฿35, cost $1,000 × ฿32 (the deposit's rate).
    expect(byTicker.get(CASH)?.value).toBeCloseTo(35_000, 6);
    expect(byTicker.get(CASH)?.cost).toBeCloseTo(32_000, 6);
    // 10 × $110 × ฿35, cost the buy's THB amount.
    expect(byTicker.get(ETF)?.value).toBeCloseTo(38_500, 6);
    expect(byTicker.get(ETF)?.cost).toBeCloseTo(33_000, 6);
    const agg = adaptAggregate([portfolio]);
    expect(agg.totalValue).toBeCloseTo(73_500, 6);
    expect(agg.initialInvestment).toBeCloseTo(65_000, 6);

    const { aggregate } = await run(() => getPortfolioSeries("max"));
    expect(aggregate.at(-1)?.value).toBeCloseTo(agg.totalValue, 6);

    const analytics = await run(() =>
      computeTransactionAnalytics(rows, { asOf: new Date().toISOString().slice(0, 10) }),
    );
    expect(analytics.marketValue).toBeCloseTo(agg.totalValue, 6);
    expect(analytics.costBasisTotal).toBeCloseTo(agg.initialInvestment, 6);
  });
});
