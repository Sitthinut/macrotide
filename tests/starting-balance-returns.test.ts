import { beforeEach, describe, expect, it } from "vitest";
import { createAdvisorTools } from "@/lib/advisor/tools";
import { type DbContext, runWithDbContext } from "@/lib/db/context";
import { createBucket, listBuckets } from "@/lib/db/queries/buckets";
import { listHeldQuoteKeys, listHoldings } from "@/lib/db/queries/holdings";
import { listFundQuotes } from "@/lib/db/queries/quotes";
import { getHoldingValueSeries, getPortfolioSeries } from "@/lib/db/queries/series";
import {
  insertTransactions,
  listTransactionsForBuckets,
  type TransactionInsert,
} from "@/lib/db/queries/transactions";
import { fundQuotes, navHistory } from "@/lib/db/schema";
import { adaptAggregate, adaptPortfolios } from "@/lib/portfolio/adapter";
import { cashAccountKey } from "@/lib/portfolio/earmarks";
import { type LedgerTxn, reduceLots } from "@/lib/portfolio/lots";
import { noCostNote, portfolioReturn } from "@/lib/portfolio/return-view";
import {
  type AnalyticsOptions,
  computeTransactionAnalytics,
} from "@/lib/portfolio/transaction-analytics";
import { periodTwr } from "@/lib/portfolio/twr";
import { xirr } from "@/lib/portfolio/xirr";
import { makeTestDbContext } from "./db-helpers";

// A Balance (a starting balance, or a later one) states what was held; it is never
// profit. Every figure is checked where it is read: the screen's headline and its
// time-weighted return, History's money-weighted return, and both agent tools.

const A = "EXAMPLE-FUND-A";
const B = "EXAMPLE-FUND-B";
const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);
const TODAY = daysAgo(0);

/** NAV of each fund from `ago` days back until the next step. */
type Path = readonly (readonly [ago: number, nav: number])[];
const navOn = (path: Path, ago: number) => path.filter(([from]) => from >= ago).at(-1)?.[1] ?? 0;

// Fund A: ฿11,643 becomes ฿12,039. Fund B: ฿32,340 becomes ฿35,927.
const PATHS: Record<string, Path> = {
  [A]: [
    [420, 11.643],
    [300, 11.8],
    [20, 12.039],
  ],
  [B]: [
    [420, 32.34],
    [150, 34],
    [20, 35.927],
  ],
};

let ctx: DbContext;
const run = <T>(fn: () => T): T => runWithDbContext(ctx, fn) as T;

function newContext(paths: Record<string, Path> = PATHS) {
  ctx = makeTestDbContext();
  run(() => {
    for (const id of ["p1", "p2"]) createBucket({ id, name: id, brokerage: "Test" } as never);
  });
  const { marketDb } = ctx as unknown as { marketDb: typeof import("@/lib/db/client").marketDb };
  for (const [ticker, path] of Object.entries(paths)) {
    const key = `thai_mutual_fund:${ticker}`;
    marketDb
      .insert(fundQuotes)
      .values({ ticker: key, nav: navOn(path, 0), updatedAt: new Date().toISOString() })
      .run();
    const rows = [];
    for (let n = path[0][0]; n >= 0; n--)
      rows.push({ ticker: key, date: daysAgo(n), nav: navOn(path, n) });
    marketDb.insert(navHistory).values(rows).run();
  }
}
beforeEach(() => newContext());

/** ฿34 to the dollar, on every date. */
function seedDollars() {
  const { marketDb } = ctx as unknown as { marketDb: typeof import("@/lib/db/client").marketDb };
  const key = "market:THB=X";
  marketDb
    .insert(fundQuotes)
    .values({ ticker: key, nav: 34, updatedAt: new Date().toISOString() })
    .run();
  marketDb
    .insert(navHistory)
    .values([420, 20, 0].map((n) => ({ ticker: key, date: daysAgo(n), nav: 34 })))
    .run();
}

const row = (
  ticker: string,
  kind: string,
  ago: number,
  rest: Partial<TransactionInsert>,
): TransactionInsert =>
  ({
    bucketId: "p1",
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
  }) as TransactionInsert;

const buyA = (ago: number) => row(A, "buy", ago, { units: 1000, amount: -11_643 });
/** 1,000 units of fund B held on that date. `cost` per unit, null when not given. */
const balanceB = (ago: number, cost: number | null, rest: Partial<TransactionInsert> = {}) =>
  row(B, "opening", ago, {
    units: 1000,
    pricePerUnit: cost,
    amount: cost === null ? 0 : -cost * 1000,
    ...rest,
  });
const sellB = (ago: number, amount: number, units = 1000) => row(B, "sell", ago, { units, amount });
const bank = (ago: number, balance: number) =>
  row("Bank", "cash_balance", ago, { quoteSource: "cash", units: balance, value: balance });

const record = (...rows: TransactionInsert[]) => run(() => insertTransactions(rows));

/** What the Portfolio screen shows, for every portfolio together or for one. */
async function screen(
  bucketId?: string,
  mode: "incl" | "funds" = "incl",
  reservedAccounts?: ReadonlySet<string>,
) {
  const s = await run(() => getPortfolioSeries("max", { reservedAccounts }));
  const portfolios = run(() =>
    adaptPortfolios(listBuckets(), listHoldings(), listFundQuotes(listHeldQuoteKeys()), s),
  );
  const view = bucketId
    ? portfolios.find((p) => p.id === bucketId)
    : adaptAggregate(
        portfolios,
        s.aggregate,
        s.netInvested,
        s.cashDecomp,
        s.netInvestedForReturn,
        s.noCostValue,
        s.costCoverage,
      );
  if (!view) throw new Error(`no portfolio ${bucketId}`);
  const r = portfolioReturn(view, mode);
  const last = (l: { v: number }[]) => l.at(-1)?.v ?? Number.NaN;
  // The headline is the end of the Value chart: value line less contribution line.
  if (r.hero?.usesContribution)
    expect(last(r.money.series) - last(r.money.netInvested)).toBeCloseTo(r.hero.pnl, 4);
  return {
    balance: r.balance,
    inTransit: r.inTransit,
    chartEnd: last(view.series),
    gain: r.hero && Math.round(r.hero.pnl),
    gainPct: r.hero && Number(r.hero.pnlPct.toFixed(1)),
    timeWeighted: periodTwr(r.timeWeighted.series, r.timeWeighted.netInvested),
    leavesOut: r.noCostFunds,
    balanceOnly: r.balanceOnly,
  };
}
/** What History shows. */
const history = (ids = ["p1", "p2"]) =>
  run(() => computeTransactionAnalytics(listTransactionsForBuckets(ids), { asOf: TODAY }));
const pct = (irr: number | null) => (irr === null ? null : Number((irr * 100).toFixed(1)));

/** What an agent reads, as text. */
async function agent(tool: "read_portfolio" | "read_performance", args: object) {
  const t = createAdvisorTools({ userId: null } as never)[tool] as unknown as {
    execute: (args: object, opts: object) => Promise<Record<string, never>>;
    toModelOutput: (o: { output: unknown }) => { value: string };
  };
  const output = await run(() => t.execute(args, {}));
  return { output, text: t.toModelOutput({ output }).value };
}

/** Growth over the days both funds are held from `joined`, when A is held from the start. */
const both = (a: number, b: number) => 1000 * (a + b);
const TWR_JOINED_200 =
  ((11.8 / 11.643) *
    (both(11.8, 34) / both(11.8, 32.34)) *
    (both(12.039, 35.927) / both(11.8, 34)) -
    1) *
  100;

describe("a starting balance in the returns", () => {
  it("a buy alone, for reference", async () => {
    record(buyA(400));
    expect(await screen()).toMatchObject({ gain: 396, gainPct: 3.4, leavesOut: [] });
    expect((await screen()).timeWeighted).toBeCloseTo(3.4, 1);
    expect(pct((await history()).irr)).toBe(3.1);
  });

  it("a buy, then a balance with a cost: counts the cost as money in", async () => {
    record(buyA(400), balanceB(200, 32.34));
    // ฿3,983 on ฿43,983.
    const s = await screen();
    expect(s).toMatchObject({ gain: 3983, gainPct: 9.1, leavesOut: [] });
    expect(s.timeWeighted).toBeCloseTo(TWR_JOINED_200, 6);
    const h = await history();
    expect(pct(h.irr)).toBe(13.3);
    expect(h.noCostFunds).toEqual([]);

    const p = await agent("read_portfolio", {});
    expect(p.text).toContain("money-weighted return +13.3%.");
    const perf = await agent("read_performance", { range: "max" });
    expect(perf.output.periodReturnPct).toBeCloseTo(TWR_JOINED_200, 1);
    expect(perf.text).not.toContain("no cost");
  });

  it("a balance costed below market: the gain made before it is never one day's return", async () => {
    record(buyA(400), balanceB(200, 20));
    const s = await screen();
    expect(s).toMatchObject({ gain: 16_323, gainPct: 51.6 });
    expect(s.timeWeighted).toBeCloseTo(TWR_JOINED_200, 6);
  });

  for (const [how, given] of [
    ["units", {}],
    ["value", { units: null, value: 32_340 }],
  ] as const)
    it(`a buy, then a balance with no cost, by ${how}: leaves that fund out`, async () => {
      record(buyA(400), balanceB(200, null, given));
      const s = await screen();
      expect(s).toMatchObject({ gain: 396, gainPct: 3.4, leavesOut: [B], balanceOnly: false });
      expect(s.balance).toBeCloseTo(47_966, 4); // the balance still counts it
      // No cost is needed for a return over time: the fund joins at its value that day.
      expect(s.timeWeighted).toBeCloseTo(TWR_JOINED_200, 6);

      const h = await history();
      expect(pct(h.irr)).toBe(3.1);
      expect(h.noCostFunds).toEqual([B]);
      expect(h.marketValue).toBeCloseTo(47_966, 4);

      const p = await agent("read_portfolio", {});
      expect(p.text).toContain(
        `money-weighted return +3.1% (leaves out 1 fund with no cost: ${B}).`,
      );
      expect(p.output.ledger).toMatchObject({ irrPct: 3.1, noCostFunds: [B] });
      const perf = await agent("read_performance", { range: "max" });
      expect(perf.output.periodReturnPct).toBeCloseTo(TWR_JOINED_200, 1);
      expect(perf.output.noCostFunds).toEqual([B]);
      expect(perf.text).toContain(`1 fund has no cost on record (${B}).`);
    });

  it("a balance with no cost, then a buy: leaves that fund out", async () => {
    record(balanceB(400, null), row(A, "buy", 200, { units: 1000, amount: -11_800 }));
    const s = await screen();
    expect(s).toMatchObject({ gain: 239, gainPct: 2, leavesOut: [B] });
    expect(s.timeWeighted).toBeCloseTo(
      ((both(11.8, 34) / both(11.8, 32.34)) * (both(12.039, 35.927) / both(11.8, 34)) - 1) * 100,
      6,
    );
    expect(pct((await history()).irr)).toBe(3.7); // 239 on 11,800 over 200 days
    expect((await agent("read_portfolio", {})).text).toContain("+3.7% (leaves out 1 fund");
  });

  it("a balance with no cost alone: no return, only the balance", async () => {
    record(balanceB(200, null));
    const s = await screen();
    expect(s).toMatchObject({ gain: null, leavesOut: [B], balanceOnly: true });
    expect(s.timeWeighted).toBeCloseTo((35.927 / 32.34 - 1) * 100, 6);
    const h = await history();
    expect(h.irr).toBeNull();
    expect(h.irrUnavailable).toBe("Add an average cost to see a return.");
    const p = await agent("read_portfolio", {});
    expect(p.text).toContain("money-weighted return n/a (Add an average cost to see a return.)");
  });

  it("cash beside a fund with no cost is still no return to show", async () => {
    record(balanceB(200, null), bank(150, 5000));
    expect(await screen()).toMatchObject({ gain: null, balanceOnly: true });
    expect((await history()).irr).toBeNull();
  });

  it("units with their total cost: that total is the cost", async () => {
    record(buyA(400), balanceB(200, null, { amount: -40_000 }));
    expect(await screen()).toMatchObject({ gain: 396 + 35_927 - 40_000, leavesOut: [] });
    expect((await history()).noCostFunds).toEqual([]);
  });

  it("says how many funds it leaves out", () => {
    expect(noCostNote(1)).toBe("Leaves out 1 fund with no cost");
    expect(noCostNote(2)).toBe("Leaves out 2 funds with no cost");
  });
});

describe("money from a sale still waiting to be used", () => {
  const sellA = (ago: number, bucketId = "p1") =>
    row(A, "sell", ago, { units: 1000, amount: 12_039, bucketId });
  const inP2 = (r: TransactionInsert) => ({ ...r, bucketId: "p2" });
  const buyB = (ago: number, amount: number) =>
    row(B, "buy", ago, { units: amount / 35.927, amount: -amount });
  /** The balance and its sale money, checked against the chart's end and the agent. */
  const balances = async (bucketId?: string) => {
    const { balance, inTransit, chartEnd } = await screen(bucketId);
    expect(chartEnd).toBeCloseTo(balance, 4);
    const { output, text } = await agent("read_portfolio", bucketId ? { portfolio: bucketId } : {});
    expect(output.totalValue).toBeCloseTo(balance, 0);
    expect(output.recentSales ?? 0).toBeCloseTo(inTransit, 0);
    expect(text.split("\n")[0].includes("from recent sales")).toBe(inTransit > 0);
    return [Math.round(balance), Math.round(inTransit)];
  };

  it("stays in the headline, as it does in the chart", async () => {
    record(buyA(400), sellA(10));
    expect(await screen()).toMatchObject({ gain: 396, gainPct: 3.4 });
    expect(await balances()).toEqual([12_039, 12_039]);
    expect(await balances("p1")).toEqual([12_039, 12_039]);
  });

  it("is in the balance for 30 days, then counts as taken out", async () => {
    record(buyA(400), balanceB(200, 32.34), sellA(30));
    expect(await balances()).toEqual([35_927 + 12_039, 12_039]);
    newContext();
    record(buyA(400), balanceB(200, 32.34), sellA(31));
    expect(await balances()).toEqual([35_927, 0]);
  });

  it("moves to the account or fund that takes it in", async () => {
    record(buyA(400), sellA(10), buyB(8, 5000));
    expect(await balances()).toEqual([12_039, 7039]);
    record(bank(5, 7039));
    expect(await balances()).toEqual([12_039, 0]);
  });

  for (const [what, landing] of [
    ["a bank account", bank(5, 12_039)],
    ["a fund", buyB(5, 12_039)],
    [
      "a deposit",
      row("Bank", "deposit", 5, { quoteSource: "cash", units: 12_039, amount: -12_039 }),
    ],
  ] as const)
    it(`is counted once when it lands in another portfolio, in ${what}`, async () => {
      record(buyA(400), sellA(10), inP2(landing));
      expect(await balances()).toEqual([12_039, 0]);
      expect(await screen()).toMatchObject({ gain: 396, gainPct: 3.4 });
      expect((await screen()).timeWeighted).toBeCloseTo(3.4, 1);
      expect((await agent("read_portfolio", {})).text).toContain(
        "฿12,039 of sale money has arrived in another portfolio",
      );
      // An agent looking at one portfolio isn't led to record the money a second time.
      expect((await agent("read_portfolio", { portfolio: "p1" })).text).toContain(
        "may already be in another",
      );
      // Each portfolio alone still shows what it recorded.
      expect(await balances("p1")).toEqual([12_039, 12_039]);
      expect(await balances("p2")).toEqual([12_039, 0]);
    });

  // East of UTC, a trade recorded in the morning is dated a day ahead of the server.
  it("is counted once when the trade that used it is dated tomorrow in UTC", async () => {
    for (const landing of [buyB(-1, 12_039), bank(-1, 12_039), inP2(buyB(-1, 12_039))]) {
      newContext();
      record(buyA(400), sellA(5), landing);
      expect(await balances()).toEqual([12_039, 0]);
      expect(await screen()).toMatchObject({ gain: 396 });
    }
  });

  it("is in the balance when the sale is dated tomorrow in UTC", async () => {
    record(buyA(400), sellA(-1));
    expect(await balances()).toEqual([12_039, 12_039]);
  });

  it("is counted once when part of it lands in another portfolio", async () => {
    record(buyA(400), sellA(10), inP2(bank(5, 5000)));
    expect(await balances()).toEqual([12_039, 7039]);
  });

  it("stays whole when the other portfolio moved its own money, or added it before the sale", async () => {
    const own = (kind: string, ago: number, units: number, amount: number) =>
      inP2(row("Bank", kind, ago, { quoteSource: "cash", units, amount }));
    record(buyA(400), inP2(bank(20, 9000)), sellA(10), own("withdraw", 5, 9000, 9000));
    record(inP2(buyB(5, 9000)));
    expect(await balances()).toEqual([12_039 + 9000, 12_039]);
  });
});

describe("a fund Balance after a sale", () => {
  const sellA = row(A, "sell", 10, { units: 1000, amount: 12_039 });
  const inP2 = (r: TransactionInsert) => ({ ...r, bucketId: "p2" });

  it("leaves the sale money alone: the fund may have been held all along", async () => {
    for (const where of [(r: TransactionInsert) => r, inP2]) {
      newContext();
      record(buyA(400), sellA, where(balanceB(8, 32.34)));
      const all = await screen();
      expect(all).toMatchObject({ balance: 35_927 + 12_039, inTransit: 12_039, gain: 3983 });
      expect((await agent("read_portfolio", {})).output).toMatchObject({
        totalValue: 47_966,
        recentSales: 12_039,
      });
    }
  });

  it("a Buy uses it up, with the same gain", async () => {
    const units = 12_039 / 35.927;
    record(buyA(400), sellA, balanceB(8, 35.927, { units, amount: -12_039 }));
    expect(await screen()).toMatchObject({ gain: 396, inTransit: 12_039 });
    newContext();
    record(buyA(400), sellA, row(B, "buy", 8, { units, amount: -12_039 }));
    const bought = await screen();
    expect(bought).toMatchObject({ gain: 396, inTransit: 0 });
    expect(bought.balance).toBeCloseTo(12_039, 6);
  });
});

describe("a sale's profit in All, once its money is in another portfolio", () => {
  // Fund A cost ฿11,643 and sold for ฿11,800: ฿157 made. Fund B, still held, is up ฿3,587.
  const inP2 = (r: TransactionInsert) => ({ ...r, bucketId: "p2" });
  const sold = (ago: number, share = 1) =>
    row(A, "sell", ago, { units: 1000 * share, amount: 11_800 * share });
  const held = row(B, "buy", 200, { units: 1000, amount: -32_340 });
  const buyB = (ago: number, amount: number) =>
    row(B, "buy", ago, { units: amount / navOn(PATHS[B], ago), amount: -amount });
  const invested = (ago: number, amount: number) =>
    inP2(row("EXAMPLE-FUND-C", "buy", ago, { units: amount / 10, amount: -amount }));

  for (const [what, rows] of [
    ["in a cash account", (d: number) => [sold(d), inP2(bank(d - 5, 11_800))]],
    ["in a fund", (d: number) => [sold(d), inP2(buyB(d - 5, 11_800))]],
    ["in a fund with no cost", (d: number) => [sold(d), invested(d - 5, 11_800)]],
    ["from two sales", (d: number) => [sold(d, 0.5), sold(d - 3, 0.5), inP2(bank(d - 5, 11_800))]],
    ["among more money", (d: number) => [sold(d), inP2(bank(d - 5, 20_000))]],
  ] as const)
    it(`stays on day 31 and after: ${what}`, async () => {
      const on: Awaited<ReturnType<typeof screen>>[] = [];
      for (const day of [30, 31, 60]) {
        newContext();
        if (what.includes("no cost"))
          record(inP2(row("EXAMPLE-FUND-C", "opening", 300, { units: 5, amount: 0 })));
        record(buyA(400), held, ...rows(day));
        const inAll = await screen();
        // The same with the other portfolio's account left out of the return.
        expect((await screen(undefined, "funds")).gain).toBe(inAll.gain);
        expect((await agent("read_portfolio", {})).output.totalValue).toBeCloseTo(inAll.balance, 0);
        on.push(inAll);
      }
      expect(on[1].gain).toBe(on[0].gain);
      expect(on[1].gainPct).toBe(on[0].gainPct);
      expect(on[1].balance).toBeCloseTo(on[0].balance, 6);
      if (what !== "in a fund") expect(on.map((s) => s.gain)).toEqual([3744, 3744, 3744]);
    });

  it("is kept on the part that arrived; the rest counts as taken out", async () => {
    record(buyA(400), held, sold(31), inP2(bank(26, 5000)));
    expect(await screen()).toMatchObject({ gain: 3587 + Math.round((157 * 5000) / 11_800) });
  });

  it("is not claimed by money added before the sale, or moved between accounts", async () => {
    const moved = row("Bank", "withdraw", 27, { quoteSource: "cash", units: 11_800 });
    record(buyA(400), held, inP2(bank(40, 11_800)), sold(31));
    expect(await screen()).toMatchObject({ gain: 3587 });
    record(
      inP2({ ...moved, amount: 11_800 }),
      inP2(
        row("Savings", "deposit", 26, {
          quoteSource: "cash",
          units: 11_800,
          amount: -11_800,
        }),
      ),
    );
    expect(await screen()).toMatchObject({ gain: 3587 });
  });

  it("leaves a later sale's money alone when an older sale expires", async () => {
    // Half sold, then the other half two days on; ฿5,900 arrived, and it was the first half.
    for (const day of [30, 31]) {
      newContext();
      record(buyA(400), sold(day, 0.5), sold(day - 2, 0.5), inP2(bank(day - 5, 5900)));
      expect(await screen()).toMatchObject({ balance: 11_800, inTransit: 5900, gain: 157 });
    }
  });
});

describe("money from a sale, recorded in a cash account", () => {
  const sellA = (ago: number, units = 1000) =>
    row(A, "sell", ago, { units, amount: units * navOn(PATHS[A], ago) });
  const irr = async (opts: Partial<AnalyticsOptions> = {}) =>
    (
      await run(() =>
        computeTransactionAnalytics(listTransactionsForBuckets(["p1", "p2"]), {
          asOf: TODAY,
          ...opts,
        }),
      )
    ).irr;
  /** The return on these dated amounts, money in below zero. */
  const returnOn = (...flows: [ago: number, amount: number][]) =>
    xirr(flows.map(([ago, amount]) => ({ date: daysAgo(ago), amount }))) as number;
  const totals = async () => (await history()).contributions;

  it("in full: nothing left the portfolio, so the return is the same", async () => {
    record(buyA(400), sellA(10), bank(5, 12_039));
    expect(await irr()).toBeCloseTo(returnOn([400, -11_643], [0, 12_039]), 9);
    expect(await screen()).toMatchObject({ gain: 396, gainPct: 3.4 });
    expect(await totals()).toMatchObject({ totalInvested: 11_643, totalWithdrawn: 0 });
    expect((await agent("read_portfolio", {})).output.ledger).toMatchObject({ irrPct: 3.1 });
  });

  it("in part: the rest left at the sale", async () => {
    record(buyA(400), sellA(100), bank(95, 5000));
    expect(await irr()).toBeCloseTo(returnOn([400, -11_643], [100, 6800], [0, 5000]), 9);
    expect(await totals()).toMatchObject({ totalInvested: 11_643, totalWithdrawn: 6800 });
  });

  it("with more money beside it: only the extra is money in", async () => {
    record(buyA(400), sellA(100), bank(95, 20_000));
    expect(await irr()).toBeCloseTo(returnOn([400, -11_643], [95, -8200], [0, 20_000]), 9);
    expect(await totals()).toMatchObject({ totalInvested: 19_843, totalWithdrawn: 0 });
  });

  it("from two sales, over two balances", async () => {
    record(buyA(400), sellA(100, 500), sellA(90, 500), bank(85, 7000), bank(80, 11_800));
    expect(await irr()).toBeCloseTo(returnOn([400, -11_643], [0, 11_800]), 9);
    expect(await totals()).toMatchObject({ totalInvested: 11_643, totalWithdrawn: 0 });
  });

  it("then spent on another fund from that account", async () => {
    record(
      buyA(400),
      sellA(100),
      bank(95, 11_800),
      row("Bank", "withdraw", 50, { quoteSource: "cash", units: 11_800, amount: 11_800 }),
      row(B, "buy", 50, { units: 11_800 / 34, amount: -11_800 }),
    );
    expect(await irr()).toBeCloseTo(returnOn([400, -11_643], [0, (11_800 / 34) * 35.927]), 9);
  });

  it("and partly spent on another fund before that", async () => {
    record(buyA(400), sellA(100), row(B, "buy", 98, { units: 200, amount: -6800 }), bank(95, 5000));
    expect(await irr()).toBeCloseTo(
      returnOn([400, -11_643], [100, 6800], [98, -6800], [0, 5000 + 200 * 35.927]),
      9,
    );
  });

  it("set aside as reserved: that money left", async () => {
    record(buyA(400), sellA(100), bank(95, 11_800));
    const reservedAccounts = new Set([cashAccountKey("p1", "Bank")]);
    expect(await irr({ reservedAccounts })).toBeCloseTo(returnOn([400, -11_643], [100, 11_800]), 9);
  });

  it("with cash left out of the return: that money left", async () => {
    record(buyA(400), sellA(100), bank(95, 11_800));
    expect(await irr({ countUninvestedCash: false })).toBeCloseTo(
      returnOn([400, -11_643], [100, 11_800]),
      9,
    );
  });

  it("in another portfolio: out of one and into the other", async () => {
    record(buyA(400), sellA(100), { ...bank(95, 11_800), bucketId: "p2" });
    expect(await irr()).toBeCloseTo(
      returnOn([400, -11_643], [100, 11_800], [95, -11_800], [0, 11_800]),
      9,
    );
  });

  describe("with that account left out of the return, keeps the gain it was sold at", () => {
    // Fund A was sold for a ฿396 gain. Fund B, still held, is up ฿3,587.
    const held = row(B, "buy", 200, { units: 1000, amount: -32_340 });
    const dollars = row("Dollars", "cash_balance", 5, {
      quoteSource: "cash",
      units: 12_039 / 34,
      value: 12_039 / 34,
      tradeCurrency: "USD",
      fxToThb: 34,
    });
    const inP2 = (r: TransactionInsert) => ({ ...r, bucketId: "p2" });
    const noMove = (r: TransactionInsert) => ({ ...r, reconcile: true }) as TransactionInsert;
    const accounts = new Set(
      ["p1", "p2"].flatMap((p) => ["Bank", "Dollars"].map((name) => cashAccountKey(p, name))),
    );

    for (const [what, rows] of [
      ["the whole sale", [sellA(10), bank(5, 12_039)]],
      ["part of it", [sellA(10), bank(5, 5000)]],
      ["more than the sale", [sellA(10), bank(5, 20_000)]],
      ["two sales", [sellA(12, 500), sellA(10, 500), bank(5, 12_039)]],
      ["an account that had money before", [bank(50, 3000), sellA(10), bank(5, 15_039)]],
      ["a foreign account", [sellA(10), dollars]],
      ['an old "no money moved" row', [sellA(10), noMove(bank(5, 12_039))]],
      ["an account in another portfolio", [sellA(10), inP2(bank(5, 12_039))]],
    ] as const)
      it(what, async () => {
        seedDollars();
        record(buyA(400), held, ...rows);
        const on = await screen();
        expect(on).toMatchObject({ gain: 3983 });
        for (const out of [
          await screen(undefined, "funds"),
          await screen(undefined, "incl", accounts),
        ]) {
          expect(out).toMatchObject({ gain: 3983, balance: on.balance });
          // The funds' own return: idle money no longer dilutes it.
          expect(out.timeWeighted).toBeCloseTo(10.13, 1);
        }
      });

    it("long after the sale", async () => {
      record(buyA(400), held, sellA(100), bank(95, 11_800));
      expect(await screen()).toMatchObject({ gain: 157 + 3587 });
      expect(await screen(undefined, "funds")).toMatchObject({ gain: 157 + 3587, gainPct: 11.6 });
    });

    it("spent on another fund from there", async () => {
      record(buyA(400), sellA(100), bank(95, 11_800));
      record(row("Bank", "withdraw", 50, { quoteSource: "cash", units: 11_800, amount: 11_800 }));
      record(row(B, "buy", 50, { units: 11_800 / 34, amount: -11_800 }));
      const gain = Math.round(157 + (11_800 / 34) * 35.927 - 11_800);
      expect(await screen()).toMatchObject({ gain });
      expect(await screen(undefined, "funds")).toMatchObject({ gain });
    });
  });

  describe('on a row saved as "no money moved"', () => {
    const noMove = (ago: number, balance: number) => ({ ...bank(ago, balance), reconcile: true });

    it("is still held, like any other", async () => {
      record(buyA(400), sellA(100), noMove(95, 11_800));
      expect(await irr()).toBeCloseTo(returnOn([400, -11_643], [0, 11_800]), 9);
      expect(await totals()).toMatchObject({ totalInvested: 11_643, totalWithdrawn: 0 });
    });

    it("counts only what the balance went up by", async () => {
      record(buyA(400), bank(200, 3000), sellA(100), noMove(95, 8000));
      expect(await irr()).toBeCloseTo(
        returnOn([400, -11_643], [200, -3000], [100, 6800], [0, 8000]),
        9,
      );
    });

    it("from a fund with no cost, is money in when it lands", async () => {
      record(buyA(400), balanceB(200, null), sellB(100, 34_000), noMove(95, 34_000));
      expect(await irr()).toBeCloseTo(
        returnOn([400, -11_643], [95, -34_000], [0, 12_039 + 34_000]),
        9,
      );
      expect(await totals()).toMatchObject({ totalInvested: 11_643, totalWithdrawn: 0 });
    });
  });
});

describe("a fund with no cost, sold", () => {
  const notProfit = async (gain = 396) => {
    const s = await screen();
    expect(s).toMatchObject({ gain, leavesOut: [B] });
    const h = await history();
    expect(h.noCostFunds).toEqual([B]);
    return { s, h };
  };

  it("in full, and the money taken out", async () => {
    record(buyA(400), balanceB(200, null), sellB(100, 34_000));
    const { s, h } = await notProfit();
    expect(s.gainPct).toBe(3.4);
    expect(pct(h.irr)).toBe(3.1);
    expect(s.timeWeighted).toBeCloseTo(
      ((11.8 / 11.643) * (both(11.8, 34) / both(11.8, 32.34)) * (12.039 / 11.8) - 1) * 100,
      6,
    );
  });

  it("in full, and the money still waiting to be used", async () => {
    record(buyA(400), balanceB(200, null), sellB(10, 35_927));
    const { s } = await notProfit();
    expect(s.timeWeighted).toBeCloseTo(TWR_JOINED_200, 6);
  });

  it("in full, and the money put into another fund: that buy is money in", async () => {
    record(
      buyA(400),
      balanceB(200, null),
      sellB(100, 34_000),
      row(A, "buy", 98, { units: 34_000 / 11.8, amount: -34_000 }),
    );
    // Both buys of fund A against its value today.
    const { s } = await notProfit(Math.round((1000 + 34_000 / 11.8) * 12.039 - 45_643));
    expect(s.timeWeighted).toBeCloseTo(
      ((11.8 / 11.643) * (both(11.8, 34) / both(11.8, 32.34)) * (12.039 / 11.8) - 1) * 100,
      6,
    );
  });

  it("in full, and the money paid into a bank account", async () => {
    record(buyA(400), balanceB(200, null), sellB(100, 34_000), bank(95, 34_000));
    const { h } = await notProfit();
    expect(h.irr).toBeGreaterThan(0);
    expect(h.irr).toBeLessThan(0.031);
    expect(await screen(undefined, "funds")).toMatchObject({ gain: 396 });
  });

  it("in part", async () => {
    record(buyA(400), balanceB(200, null), sellB(100, 17_000, 500));
    const { h } = await notProfit();
    expect(pct(h.irr)).toBe(3.1);
  });

  it("and never another fund with a cost: no return", async () => {
    record(balanceB(200, null), sellB(100, 34_000));
    expect(await screen()).toMatchObject({ gain: null, leavesOut: [B] });
    expect((await history()).irr).toBeNull();
  });

  it("with a dividend before the balance, during it and after the sale", async () => {
    const dividend = (ago: number) => row(B, "dividend", ago, { amount: 500 });
    record(
      buyA(400),
      dividend(250),
      balanceB(200, null),
      dividend(150),
      sellB(100, 34_000),
      dividend(90),
    );
    const { h } = await notProfit();
    expect(pct(h.irr)).toBe(3.1);
    expect(h.incomeTotal).toBe(1500);
  });
});

describe("a later balance", () => {
  const restate = (ago: number, units: number, cost: number | null) =>
    row(B, "snapshot", ago, { units, pricePerUnit: cost });
  const moneyIn = async () =>
    (await run(() => getPortfolioSeries("max"))).netInvested.at(-1)?.value;

  it("adds nothing at the same cost, or when only the price is updated", async () => {
    record(balanceB(300, 32.34));
    const before = { screen: await screen(), irr: (await history()).irr };
    record(
      restate(250, 1000, 32.34),
      row(B, "snapshot", 100, { units: 1000, value: 34_000 }), // no cost given: carried
    );
    expect(await moneyIn()).toBeCloseTo(32_340, 6);
    expect({ screen: await screen(), irr: (await history()).irr }).toEqual(before);
  });

  it("adds only the increase in cost", async () => {
    record(balanceB(300, 32.34), restate(100, 1500, 32.8933333333));
    expect(await moneyIn()).toBeCloseTo(49_340, 2); // ฿17,000 more
    const s = await screen();
    expect(s.gain).toBe(Math.round(1500 * 35.927 - 49_340));
    // The units it adds enter at their value that day, so the return is the fund's own.
    expect(s.timeWeighted).toBeCloseTo((35.927 / 32.34 - 1) * 100, 6);
    const h = await history();
    expect(h.contributions.totalInvested).toBeCloseTo(49_340, 2);
    expect(pct(h.irr)).toBeGreaterThan(8);
    expect(pct(h.irr)).toBeLessThan(25);
  });

  it("that gives the missing cost brings the fund in from that day", async () => {
    record(buyA(400), balanceB(200, null), restate(100, 1000, 30));
    const s = await screen();
    expect(s).toMatchObject({ gain: 396 + 5927, leavesOut: [] });
    expect(s.timeWeighted).toBeCloseTo(TWR_JOINED_200, 6);
    expect((await history()).noCostFunds).toEqual([]);
    // No fund lacks a cost now, so an agent isn't told that one does.
    const { output, text } = await agent("read_performance", { range: "1y" });
    expect(output).not.toHaveProperty("noCostFunds");
    expect(text).not.toMatch(/no cost/);
  });

  it("counts buys made on top of a balance with no cost once, when the cost arrives", async () => {
    record(
      balanceB(300, null),
      row(B, "buy", 200, { units: 100, amount: -3234 }),
      restate(100, 1100, 32.34),
    );
    expect(await moneyIn()).toBeCloseTo(35_574, 6);
    expect((await history()).contributions.totalInvested).toBeCloseTo(35_574, 6);
  });
});

describe("one fund in two portfolios, its cost known in one", () => {
  it("leaves out only the part with no cost", async () => {
    record(balanceB(200, 32.34), balanceB(200, null, { bucketId: "p2" }));
    expect(await screen()).toMatchObject({ gain: 3587, leavesOut: [B], balance: 71_854 });
    expect(await screen("p1")).toMatchObject({ gain: 3587, leavesOut: [] });
    expect(await screen("p2")).toMatchObject({ gain: null, leavesOut: [B] });
    const all = await agent("read_portfolio", {});
    expect(all.text).toMatch(/- p1: .*money-weighted; /);
    expect(all.text).toMatch(/- p2: .*return n\/a/);
    const p2 = await agent("read_portfolio", { portfolio: "p2" });
    expect(p2.text).toContain("Add an average cost to see a return.");
    // The position page has no full cost line to draw.
    expect((await run(() => getHoldingValueSeries(B, "max"))).costKnown).toBe(false);
  });
});

describe("a balance brought in before its fund has a price", () => {
  it("enters the time-weighted return in full on the day it gets one", async () => {
    newContext({
      [A]: PATHS[A],
      [B]: [
        [150, 34],
        [20, 35.927],
      ],
    });
    record(buyA(400), balanceB(200, null));
    const s = await screen();
    expect(s.gain).toBe(396);
    expect(s.timeWeighted).toBeCloseTo(
      ((11.8 / 11.643) * (both(12.039, 35.927) / both(11.8, 34)) - 1) * 100,
      6,
    );
  });

  it("doesn't turn a cost carried until then into one day's return", async () => {
    newContext({
      [A]: PATHS[A],
      [B]: [
        [150, 34],
        [20, 35.927],
      ],
    });
    record(buyA(400), balanceB(200, 20));
    expect((await screen()).timeWeighted).toBeCloseTo(
      ((11.8 / 11.643) * (both(12.039, 35.927) / both(11.8, 34)) - 1) * 100,
      6,
    );
  });
});

// ── Any ledger ───────────────────────────────────────────────────────────────

/** Deterministic random numbers, so a failing seed can be replayed. */
function rng(seed: number) {
  let s = seed;
  return () => {
    s = (s * 1_664_525 + 1_013_904_223) % 4_294_967_296;
    return s / 4_294_967_296;
  };
}

describe("any ledger of balances and trades at the market price", () => {
  const kinds = ["buy", "buy", "opening", "snapshot", "sell"] as const;
  function randomLedger(seed: number, priceAt: (ago: number) => number, sells: boolean) {
    const r = rng(seed);
    const pick = <T>(xs: readonly T[]) => xs[Math.floor(r() * xs.length)];
    return Array.from({ length: 3 + Math.floor(r() * 8) }, () => {
      const kind = pick(sells ? kinds : kinds.slice(0, 4));
      const ago = 60 + Math.floor(r() * 300);
      const units = 10 + Math.floor(r() * 90);
      const price = priceAt(ago);
      const bucketId = pick(["p1", "p2"]);
      const fund = pick([A, B]);
      if (kind === "opening" || kind === "snapshot")
        return row(fund, kind, ago, { bucketId, units, pricePerUnit: r() < 0.4 ? null : price });
      return row(fund, kind, ago, {
        bucketId,
        units,
        amount: (kind === "sell" ? 1 : -1) * units * price,
      });
    });
  }

  it("shows no gain when no price ever moved", async () => {
    let leftOut = 0;
    for (let seed = 1; seed <= 80; seed++) {
      newContext({ [A]: [[420, 10]], [B]: [[420, 10]] });
      const rows = randomLedger(seed, () => 10, true);
      // A sale of more than was held has no right answer.
      const ledger = rows.map((t, id) => ({ ...t, id, amount: t.amount ?? 0 }) as LedgerTxn);
      if (reduceLots(ledger).warnings.some((w) => w.code === "oversell")) continue;
      record(...rows);
      const h = await history();
      const s = await screen();
      if (s.leavesOut.length > 0) leftOut++;
      expect([seed, s.gain ?? 0]).toEqual([seed, expect.closeTo(0, 6)]);
      expect([seed, s.timeWeighted ?? 0]).toEqual([seed, expect.closeTo(0, 6)]);
      expect([seed, h.irr ?? 0]).toEqual([seed, expect.closeTo(0, 6)]);
    }
    expect(leftOut).toBeGreaterThan(5);
  }, 60_000);

  it("returns over time what the market did, whatever the balances cost", async () => {
    const path: Path = [
      [420, 10],
      [340, 11],
      [270, 9],
      [180, 13],
      [90, 12],
      [30, 14],
    ];
    for (let seed = 1; seed <= 25; seed++) {
      newContext({ [A]: path, [B]: path });
      // Costs unrelated to the price that day; buys at the price.
      const r = rng(seed * 7);
      const rows = randomLedger(seed, (ago) => navOn(path, ago), false).map((t) =>
        t.pricePerUnit ? { ...t, pricePerUnit: 1 + r() * 20 } : t,
      );
      record(...rows);
      const first = Math.max(
        ...rows.map((t) => Math.round((Date.parse(TODAY) - Date.parse(t.tradeDate)) / 86_400_000)),
      );
      const s = await screen();
      expect([seed, s.timeWeighted]).toEqual([
        seed,
        expect.closeTo((14 / navOn(path, first) - 1) * 100, 6),
      ]);
    }
  }, 60_000);
});
