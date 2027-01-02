import { beforeEach, describe, expect, it, vi } from "vitest";

// Fixed made-up rates, so foreign cash converts without the network. Like the real
// converter, it knows only the currencies it was asked for.
const RATES: Record<string, number> = { THB: 1, USD: 30, EUR: 40 };
vi.mock("@/lib/market/fx", async (orig) => ({
  ...(await orig<typeof import("@/lib/market/fx")>()),
  buildFxConverter: async (asked: Iterable<string>) => ({
    rateOn: (c: string) => (c === "THB" || [...asked].includes(c) ? RATES[c] : null),
    missing: new Set<string>(),
  }),
}));
// The routes run in the test's own database.
vi.mock("@/lib/api/with-db", () => ({ withDb: (fn: () => unknown) => fn() }));

import { GET as getAnalytics } from "@/app/api/transactions/analytics/route";
import { runWithDbContext } from "@/lib/db/context";
import { createBucket, listBuckets } from "@/lib/db/queries/buckets";
import { listEarmarks, setAccountEarmark } from "@/lib/db/queries/earmarks";
import { getHolding, listHoldings } from "@/lib/db/queries/holdings";
import { deleteHoldingViaLedger, editHoldingViaLedger } from "@/lib/db/queries/project-holdings";
import { getHoldingValueSeries, getPortfolioSeries } from "@/lib/db/queries/series";
import {
  insertTransactions,
  listTransactionsByBucket,
  listTransactionsForBuckets,
  type TransactionInsert,
} from "@/lib/db/queries/transactions";
import { fundQuotes, navHistory } from "@/lib/db/schema";
import { quoteCacheKey, tickerKey } from "@/lib/market/sources";
import { adaptAggregate, adaptPortfolios } from "@/lib/portfolio/adapter";
import { reservedAccountKeys } from "@/lib/portfolio/earmarks";
import type { CostBasisMethod } from "@/lib/portfolio/lots";
import { computeTransactionAnalytics } from "@/lib/portfolio/transaction-analytics";
import { txnsToCashFlows, xirr } from "@/lib/portfolio/xirr";
import { makeTestDbContext } from "@/tests/db-helpers";

// The all-portfolios view is the sum of the single-portfolio views: a portfolio's
// position never depends on what another portfolio recorded. The one exception is money
// put in, when a sale's money reached another portfolio: together its profit never left.
// Synthetic data only.

const IDS = ["p1", "p2", "p3"];
const FUNDS = ["SUM-FUND-A", "SUM-FUND-B"];
const NAV: Record<string, number> = { "SUM-FUND-A": 15, "SUM-FUND-B": 8 };

let ctx: ReturnType<typeof makeTestDbContext>;
const run = <T>(fn: () => T): T => runWithDbContext(ctx, fn) as T;

/** `n` days before today, so rows sit inside the chart's window. */
const daysAgo = (n: number): string =>
  new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);
const TODAY = daysAgo(0);

// A NAV for every day, stepping up 40 days and 1 day ago. Without gaps no date is
// priced from a trade, which one portfolio may lend another but a lone one can't borrow.
const { marketDb } = makeTestDbContext();
for (const t of FUNDS) {
  const key = quoteCacheKey("thai_mutual_fund", t);
  marketDb.insert(fundQuotes).values({ ticker: key, nav: NAV[t], updatedAt: TODAY }).run();
  const navs = Array.from({ length: 100 }, (_, ago) => ({
    ticker: key,
    date: daysAgo(ago),
    nav: NAV[t] * (ago > 40 ? 0.7 : ago > 1 ? 0.9 : 1),
  }));
  marketDb.insert(navHistory).values(navs).run();
}

function newContext() {
  const fresh = { ...makeTestDbContext(), marketDb };
  runWithDbContext(fresh, () => {
    for (const id of IDS) createBucket({ id, name: id, brokerage: "TEST" } as never);
  });
  return fresh;
}
beforeEach(() => {
  ctx = newContext();
});

/** What each portfolio's chart shows for someone who has only that portfolio. */
const chartsAlone = () =>
  Promise.all(
    IDS.map((id) => {
      const rows = run(() => listTransactionsByBucket(id));
      return runWithDbContext(newContext(), () => {
        insertTransactions(rows);
        return getPortfolioSeries("3mo");
      });
    }),
  );

const row = (
  bucketId: string,
  ticker: string,
  kind: string,
  ago: number,
  rest: Partial<TransactionInsert> = {},
): TransactionInsert => ({
  bucketId,
  ticker,
  englishName: ticker,
  quoteSource: "thai_mutual_fund",
  kind,
  tradeDate: daysAgo(ago),
  units: null,
  amount: 0,
  tradeCurrency: "THB",
  fxToThb: 1,
  ...rest,
});
const opening = (b: string, t: string, ago: number, units: number, cost: number | null) =>
  row(b, t, "opening", ago, {
    units,
    pricePerUnit: cost,
    amount: cost === null ? 0 : -units * cost,
  });

const analyze = (bucketIds: string[], method: CostBasisMethod = "average", ticker?: string) =>
  run(() =>
    computeTransactionAnalytics(
      listTransactionsForBuckets(bucketIds).filter(
        (t) => !ticker || tickerKey(t.ticker) === ticker,
      ),
      { method, asOf: TODAY },
    ),
  );

const sum = (xs: number[]): number => xs.reduce((s, x) => s + x, 0);
/** Last value of a date-ascending series on or before `d`. */
const at = <T extends { date: string }>(s: readonly T[], d: string): T | undefined =>
  s.filter((p) => p.date <= d).at(-1);

/** Every figure of the all-portfolios view against the sum of the single views. */
async function expectAllEqualsSum(method: CostBasisMethod) {
  const all = await analyze(IDS, method);
  const singles = await Promise.all(IDS.map((id) => analyze([id], method)));
  const close = (a: number | null | undefined, b: number) =>
    expect(a ?? Number.NaN).toBeCloseTo(b, 5);

  for (const k of ["realizedTotal", "incomeTotal", "expenseTotal", "costBasisTotal"] as const)
    close(all[k], sum(singles.map((s) => s[k])));
  for (const k of ["totalInvested", "totalWithdrawn"] as const)
    close(all.contributions[k], sum(singles.map((s) => s.contributions[k])));
  if (singles.every((s) => s.marketValue !== null))
    close(all.marketValue, sum(singles.map((s) => s.marketValue ?? 0)));
  expect(all.realized.map((e) => e.id).sort()).toEqual(
    singles.flatMap((s) => s.realized.map((e) => e.id)).sort(),
  );

  // One displayed position per fund; its cost is known only when every part's is.
  const keys = all.positions.map((p) => tickerKey(p.ticker));
  expect(new Set(keys).size).toBe(keys.length);
  const parts = singles.flatMap((s) => s.positions);
  expect(new Set(keys)).toEqual(new Set(parts.map((p) => tickerKey(p.ticker))));
  for (const p of all.positions) {
    const mine = parts.filter((x) => tickerKey(x.ticker) === tickerKey(p.ticker));
    close(p.units, sum(mine.map((x) => x.units)));
    if (mine.some((x) => x.costBasis === null)) {
      expect(p).toMatchObject({ costBasis: null, avgCost: null });
    } else {
      close(p.costBasis, sum(mine.map((x) => x.costBasis ?? 0)));
      close(p.avgCost, (p.costBasis ?? 0) / p.units);
    }
  }

  const dates = [...new Set(all.basisTimeline.map((p) => p.date))];
  for (const d of dates)
    for (const k of ["costBasis", "netInvested"] as const)
      close(
        at(all.basisTimeline, d)?.[k],
        sum(singles.map((s) => at(s.basisTimeline, d)?.[k] ?? 0)),
      );

  // The charts draw average cost whichever method the analytics use.
  if (method === "fifo") return { all, singles };
  // The portfolio chart ends on the same value, and the position charts
  // add up to it once the cash it carries between a sale and a buy is taken out.
  const chart = await run(() => getPortfolioSeries("3mo"));
  const alone = await chartsAlone();
  for (const [i, p] of chart.aggregate.entries()) {
    close(p.value, sum(alone.map((c) => at(c.aggregate, p.date)?.value ?? 0)));
    close(
      chart.netInvestedForReturn[i].value,
      sum(alone.map((c) => at(c.netInvestedForReturn, p.date)?.value ?? 0)),
    );
    // Lower only by profit from sales made by then, and by no more than all of it.
    const keptProfit =
      sum(alone.map((c) => at(c.netInvested, p.date)?.value ?? 0)) - chart.netInvested[i].value;
    const profit = sum(
      all.realized.filter((e) => e.tradeDate <= p.date).map((e) => Math.max(0, e.realizedGain)),
    );
    expect(keptProfit).toBeGreaterThan(-1e-5);
    expect(keptProfit).toBeLessThan(profit + 1e-5);
    close(chart.noCostValue[i].value, sum(alone.map((c) => at(c.noCostValue, p.date)?.value ?? 0)));
  }
  const held = await Promise.all(
    [...new Set(listAll().map((t) => tickerKey(t.ticker)))].map((t) =>
      run(() => getHoldingValueSeries(t, "3mo")),
    ),
  );
  for (const [i, p] of chart.aggregate.entries())
    close(p.value - chart.cash[i].value, sum(held.map((h) => at(h.value, p.date)?.value ?? 0)));
  for (const d of dates)
    close(
      at(all.basisTimeline, d)?.costBasis,
      sum(held.map((h) => at(h.costBasis, d)?.value ?? 0)),
    );
  const last = chart.aggregate.at(-1);
  if (last && all.marketValue !== null)
    close(last.value - (chart.cash.at(-1)?.value ?? 0), all.marketValue);
  return { all, singles };
}
const listAll = () => run(() => listTransactionsForBuckets(IDS));

describe("the same fund in two portfolios", () => {
  it("adds up two starting balances instead of keeping the later one", async () => {
    run(() =>
      insertTransactions([
        opening("p1", "SUM-FUND-A", 60, 10, 10),
        opening("p2", "SUM-FUND-A", 50, 10, 12),
      ]),
    );
    const { all } = await expectAllEqualsSum("average");
    expect(all.positions).toEqual([
      { ticker: "SUM-FUND-A", units: 20, costBasis: 220, avgCost: 11 },
    ]);
    expect(all.marketValue).toBe(300);
    expect(all.basisTimeline.at(-1)).toMatchObject({ costBasis: 220, netInvested: 220 });
  });

  it("keeps a buy that another portfolio's later balance used to wipe", async () => {
    run(() =>
      insertTransactions([
        row("p1", "SUM-FUND-A", "buy", 60, { units: 5, amount: -50 }),
        opening("p2", "SUM-FUND-A", 50, 10, 12),
      ]),
    );
    const { all } = await expectAllEqualsSum("average");
    expect(all.positions[0]).toMatchObject({ units: 15, costBasis: 170 });
  });

  it("applies a split recorded in each portfolio once per portfolio", async () => {
    run(() =>
      insertTransactions([
        row("p1", "SUM-FUND-A", "buy", 60, { units: 10, amount: -100 }),
        row("p2", "SUM-FUND-A", "buy", 60, { units: 10, amount: -100 }),
        row("p1", "SUM-FUND-A", "split", 50, { units: 2 }),
        row("p2", "SUM-FUND-A", "split", 50, { units: 2 }),
      ]),
    );
    const { all } = await expectAllEqualsSum("fifo");
    expect(all.positions[0]).toMatchObject({ units: 40, costBasis: 200 });
  });

  it("removes the selling portfolio's own cost on a sell", async () => {
    run(() =>
      insertTransactions([
        row("p1", "SUM-FUND-A", "buy", 60, { units: 10, amount: -100 }),
        row("p2", "SUM-FUND-A", "buy", 50, { units: 10, amount: -200 }),
        row("p2", "SUM-FUND-A", "sell", 40, { units: 10, amount: 220 }),
      ]),
    );
    for (const method of ["average", "fifo"] as const) {
      const { all } = await expectAllEqualsSum(method);
      expect(all.realizedTotal).toBe(20);
      expect(all.positions[0]).toMatchObject({ units: 10, costBasis: 100 });
    }
  });

  it("leaves the fund's average cost blank when one portfolio's cost is unknown, and keeps the known cost in the totals", async () => {
    run(() =>
      insertTransactions([
        opening("p1", "SUM-FUND-A", 60, 10, 10),
        opening("p2", "SUM-FUND-A", 50, 10, null),
        row("p1", "SUM-FUND-A", "sell", 40, { units: 5, amount: 60 }),
      ]),
    );
    const { all } = await expectAllEqualsSum("average");
    expect(all.positions).toEqual([
      { ticker: "SUM-FUND-A", units: 15, costBasis: null, avgCost: null },
    ]);
    expect(all.costBasisTotal).toBe(50);
    expect(all.realizedTotal).toBe(10);
  });

  it("values same-named cash accounts each in its own currency", async () => {
    run(() =>
      insertTransactions([
        row("p1", "Savings", "cash_balance", 60, {
          quoteSource: "cash",
          units: 100,
          tradeCurrency: "USD",
          fxToThb: 30,
        }),
        row("p2", "Savings", "cash_balance", 50, { quoteSource: "cash", units: 1000 }),
        row("p3", "Savings", "cash_balance", 40, {
          quoteSource: "cash",
          units: 10,
          tradeCurrency: "EUR",
          fxToThb: 40,
        }),
      ]),
    );
    const { all } = await expectAllEqualsSum("average");
    expect(all.marketValue).toBe(4400); // $100 at 30, ฿1,000 and €10 at 40
    const chart = await run(() => getHoldingValueSeries("Savings", "3mo"));
    expect(chart.value.at(-1)?.value).toBe(4400);
  });

  it("values a custom asset at each portfolio's own recorded price", async () => {
    const custom = (b: string, ago: number, price: number) =>
      row(b, "My Gold", "buy", ago, {
        quoteSource: "manual",
        units: 10,
        amount: -10 * price,
        marketPrice: price,
      });
    run(() => insertTransactions([custom("p1", 60, 5), custom("p2", 50, 7)]));
    const { all } = await expectAllEqualsSum("average");
    expect(all.marketValue).toBe(120);
    // A portfolio with no price of its own borrows the latest one recorded elsewhere,
    // in the total and on the charts.
    run(() =>
      insertTransactions([
        row("p3", "My Gold", "opening", 40, { quoteSource: "manual", units: 10 }),
      ]),
    );
    expect((await analyze(IDS)).marketValue).toBe(190);
    expect((await run(() => getPortfolioSeries("3mo"))).aggregate.at(-1)?.value).toBe(190);
    expect((await run(() => getHoldingValueSeries("My Gold", "3mo"))).value.at(-1)?.value).toBe(
      190,
    );
  });

  describe("values a custom asset at its current price everywhere", () => {
    /** The book's value in the headline, the charts and the analytics. */
    async function valuesOf(ticker: string) {
      const last = (s: { value: number }[]) => s.at(-1)?.value;
      const headline = run(() =>
        adaptAggregate(adaptPortfolios(listBuckets(), listHoldings(), [])),
      );
      return {
        headline: headline.totalValue,
        bookChart: last((await run(() => getPortfolioSeries("3mo"))).aggregate),
        positionChart: last((await run(() => getHoldingValueSeries(ticker, "3mo"))).value),
        analytics: (await analyze(IDS)).marketValue,
      };
    }
    const everywhere = (value: number) => ({
      headline: value,
      bookChart: value,
      positionChart: value,
      analytics: value,
    });
    const balance = (b: string, ago: number, rest: Partial<TransactionInsert>) =>
      row(b, "My Gold", "opening", ago, {
        quoteSource: "manual",
        units: 10,
        pricePerUnit: 5,
        amount: -50,
        ...rest,
      });

    it("with a price typed on a Balance", async () => {
      run(() => insertTransactions([balance("p1", 60, { marketPrice: 9 })]));
      expect(await valuesOf("My Gold")).toEqual(everywhere(90));
      const [h] = run(() => listHoldings());
      expect(run(() => getHolding(h.id))?.recordedPrice).toBe(9);
    });

    it("with a typed price that differs from the value the Balance states", async () => {
      run(() => insertTransactions([balance("p1", 60, { value: 80, marketPrice: 9 })]));
      expect(await valuesOf("My Gold")).toEqual(everywhere(90));
    });

    it("with a later trade that records no price of its own", async () => {
      run(() =>
        insertTransactions([
          balance("p1", 60, { marketPrice: 9 }),
          row("p1", "MY GOLD", "buy", 30, { quoteSource: "manual", units: 10, amount: -70 }),
        ]),
      );
      expect(await valuesOf("My Gold")).toEqual(everywhere(180));
    });

    it("with two prices on one day, by the later entry", async () => {
      run(() =>
        insertTransactions([
          balance("p1", 60, { marketPrice: 9 }),
          balance("p1", 60, { kind: "snapshot", amount: 0, marketPrice: 11 }),
        ]),
      );
      expect(await valuesOf("My Gold")).toEqual(everywhere(110));
    });

    it("with a price only another portfolio recorded", async () => {
      run(() =>
        insertTransactions([
          balance("p1", 60, { marketPrice: 9 }),
          row("p2", "My Gold", "buy", 50, { quoteSource: "manual", units: 10, amount: -70 }),
        ]),
      );
      expect(await valuesOf("My Gold")).toEqual(everywhere(180));
    });

    it("keeping what a trade implies for the dates before the first typed price", async () => {
      run(() =>
        insertTransactions([
          row("p1", "My Gold", "buy", 60, { quoteSource: "manual", units: 10, amount: -70 }),
          balance("p1", 30, { kind: "snapshot", amount: 0, marketPrice: 9 }),
        ]),
      );
      const { aggregate } = await run(() => getPortfolioSeries("3mo"));
      expect(aggregate[0].value).toBe(70);
      expect(await valuesOf("My Gold")).toEqual(everywhere(90));
    });
  });

  it("prices one name from a different source in each portfolio", async () => {
    run(() =>
      insertTransactions([
        opening("p1", "SUM-FUND-A", 60, 10, 10),
        row("p2", "sum-fund-a", "buy", 50, {
          quoteSource: "manual",
          units: 10,
          amount: -70,
          marketPrice: 7,
        }),
      ]),
    );
    const { all } = await expectAllEqualsSum("average");
    expect(all.marketValue).toBe(220); // 10 × NAV 15 + 10 × recorded 7
  });

  it("counts a fund without a price once, however many portfolios hold it", async () => {
    run(() =>
      insertTransactions([
        opening("p1", "SUM-FUND-Z", 60, 10, 10),
        opening("p2", "SUM-FUND-Z", 50, 10, 12),
      ]),
    );
    const all = await analyze(IDS);
    expect(all.marketValue).toBeNull();
    expect(all.irrUnavailable).toBe("Waiting on a current price for 1 holding.");
    // Its chart carries each portfolio at cost and says the values are estimated.
    const chart = await run(() => getHoldingValueSeries("SUM-FUND-Z", "3mo"));
    expect(chart.value.at(-1)?.value).toBe(220);
    expect(chart.estimatedThrough).toBe(chart.asOf);
  });

  it("scopes a position page to every case of its ticker, like its chart", async () => {
    run(() =>
      insertTransactions([
        opening("p1", "sum-fund-a", 60, 10, 10),
        opening("p2", "SUM-FUND-A", 50, 10, 12),
      ]),
    );
    const res = await run(() =>
      getAnalytics(new Request("http://t/api/transactions/analytics?ticker=SUM-FUND-A")),
    );
    const body = await res.json();
    expect(body.positions).toMatchObject([{ units: 20, costBasis: 220 }]);
  });
});

// ── Cash account names ───────────────────────────────────────────────────────

describe("a cash account named in different capitals", () => {
  const balance = (ticker: string, ago: number, units: number) =>
    row("p1", ticker, "cash_balance", ago, { quoteSource: "cash", units });
  const figures = async () => {
    const reservedAccounts = run(() => reservedAccountKeys(listEarmarks()));
    const last = (s: { value: number }[]) => s.at(-1)?.value;
    const series = await run(() => getPortfolioSeries("3mo", { reservedAccounts }));
    const analytics = await run(() =>
      computeTransactionAnalytics(listTransactionsForBuckets(IDS), {
        asOf: TODAY,
        reservedAccounts,
      }),
    );
    return {
      value: last(series.aggregate),
      contributed: last(series.netInvested),
      reserved: last(series.cashDecomp.reservedCashValue),
      reservedContributed: last(series.cashDecomp.reservedCashContrib),
      invested: analytics.contributions.totalInvested,
      total: analytics.marketValue,
    };
  };

  it("gives the same figures as one spelling", async () => {
    const fund = opening("p1", "SUM-FUND-A", 60, 10, 10);
    const reserve = (ticker: string) =>
      run(() => setAccountEarmark({ bucketId: "p1", ticker, role: "reserved", amount: null }));

    run(() =>
      insertTransactions([fund, balance("Épargne", 60, 1000), balance("Épargne", 40, 1200)]),
    );
    const counted = await figures();
    reserve("Épargne");
    const reserved = await figures();
    expect(counted).toMatchObject({ value: 1350, contributed: 1300, total: 1350 });
    expect(reserved).toMatchObject({ reserved: 1200, reservedContributed: 1200, invested: 100 });

    ctx = newContext();
    run(() =>
      insertTransactions([fund, balance("Épargne", 60, 1000), balance("ÉPARGNE", 40, 1200)]),
    );
    expect(await figures()).toEqual(counted);
    reserve("épargne");
    expect(await figures()).toEqual(reserved);
    // Shown as last written.
    const names = run(() => listHoldings().map((h) => h.ticker));
    expect(names).toContain("ÉPARGNE");
  });

  it("keeps one purpose, which follows a rename and a delete", () => {
    run(() => insertTransactions([balance("Épargne", 60, 1000)]));
    const mark = (ticker: string, role: "reserved" | "investable") =>
      setAccountEarmark({ bucketId: "p1", ticker, role, amount: null, purpose: "Trip" });
    const marks = () => run(() => listEarmarks().map((e) => [e.ticker, e.role]));
    run(() => mark("épargne", "investable"));
    run(() => mark("ÉPARGNE", "reserved"));
    expect(marks()).toEqual([["épargne", "reserved"]]);

    const id = run(() => listHoldings()[0].id);
    run(() => editHoldingViaLedger(id, { ticker: "Rainy day" }));
    expect(marks()).toEqual([["Rainy day", "reserved"]]);
    run(() => editHoldingViaLedger(id, { ticker: "Épargne" }));
    run(() => mark("ÉPARGNE", "reserved"));
    run(() => deleteHoldingViaLedger(id));
    expect(marks()).toEqual([]);
  });
});

// ── Random mixed ledgers ─────────────────────────────────────────────────────

/** Small seeded generator (mulberry32), so a failure names a seed that replays. */
function rng(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randomLedger(seed: number): TransactionInsert[] {
  const r = rng(seed);
  const int = (lo: number, hi: number) => lo + Math.floor(r() * (hi - lo + 1));
  const pick = <T>(xs: readonly T[]): T => xs[int(0, xs.length - 1)];
  const out: TransactionInsert[] = [];
  for (let i = 0; i < int(6, 24); i++) {
    const b = pick(IDS);
    const fund = pick(FUNDS);
    const t = r() < 0.3 ? fund.toLowerCase() : fund;
    const ago = int(31, 44); // few dates, so same-day rows are common
    const units = int(1, 40);
    const price = int(5, 20);
    const cost = units * price;
    const kind = pick([
      "opening",
      "opening",
      "snapshot",
      "snapshot",
      "buy",
      "buy",
      "buy",
      "sell",
      "sell",
      "reinvest",
      "dividend",
      "fee",
      "split",
      "cash",
      "custom",
      "custom",
    ]);
    if (kind === "custom") {
      const sell = r() < 0.3;
      out.push(
        row(b, pick(["My Gold", "MY GOLD"]), sell ? "sell" : "buy", ago, {
          quoteSource: "manual",
          units,
          pricePerUnit: price,
          marketPrice: price,
          amount: sell ? cost : -cost,
        }),
      );
    } else if (kind === "cash") {
      const tradeCurrency = { p1: "THB", p2: "USD", p3: "EUR" }[b] ?? "THB";
      const cashKind = pick(["deposit", "withdraw", "cash_balance"]);
      const rate = RATES[tradeCurrency];
      out.push(
        row(b, "Savings", cashKind, ago, {
          quoteSource: "cash",
          units,
          amount:
            cashKind === "cash_balance" ? 0 : (cashKind === "deposit" ? -1 : 1) * units * rate,
          tradeCurrency,
          fxToThb: rate,
        }),
      );
    } else if (kind === "opening" || kind === "snapshot") {
      const avg = r() < 0.3 ? null : price;
      out.push({
        ...opening(b, t, ago, units, kind === "opening" ? avg : null),
        kind,
        pricePerUnit: avg,
      });
    } else if (kind === "split") {
      out.push(row(b, t, kind, ago, { units: pick([2, 3, 0.5]) }));
    } else {
      const inflow = kind === "sell" || kind === "dividend";
      out.push(
        row(b, t, kind, ago, {
          units: kind === "dividend" || kind === "fee" ? null : units,
          amount: inflow ? cost : -cost,
        }),
      );
    }
  }
  return out;
}

describe("the all-portfolios view of any ledger", () => {
  it("equals the sum of the single-portfolio views, on every date, by either cost method", async () => {
    let unknown = 0;
    let returns = 0;
    for (let seed = 1; seed <= 60; seed++) {
      ctx = newContext();
      run(() => insertTransactions(randomLedger(seed)));
      for (const method of ["average", "fifo"] as const) {
        try {
          const { all } = await expectAllEqualsSum(method);
          if (all.positions.some((p) => p.costBasis === null)) unknown++;
          // The return comes from every portfolio's flows together, ending on the
          // summed value (cash accounts contribute their own flows, so fund-only here),
          // without the positions whose cost is unknown.
          if (all.irr !== null && !listAll().some((t) => t.quoteSource === "cash")) {
            const flows = run(() =>
              txnsToCashFlows(IDS.flatMap(listTransactionsByBucket) as never),
            );
            const noCost = await run(() => getPortfolioSeries("3mo"));
            const value = (all.marketValue ?? 0) - (noCost.noCostValue.at(-1)?.value ?? 0);
            const rate = xirr([...flows, { date: TODAY, amount: value }]);
            expect((1 + all.irr) / (1 + (rate ?? Number.NaN))).toBeCloseTo(1, 5);
            returns++;
          }
        } catch (e) {
          throw new Error(`seed ${seed}, ${method}: ${(e as Error).message}`, { cause: e });
        }
      }
    }
    // The generator really reaches the cases that matter.
    expect(unknown).toBeGreaterThan(10);
    expect(returns).toBeGreaterThan(3);
  }, 60_000);
});
