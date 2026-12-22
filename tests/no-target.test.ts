import { beforeEach, describe, expect, it, vi } from "vitest";
import { PATCH as patchBucket } from "@/app/api/buckets/[id]/route";
import { PATCH as patchHolding } from "@/app/api/holdings/[id]/route";
import { GET as getSeries } from "@/app/api/portfolios/series/route";
import { type PortfolioOutput, portfolioModelText } from "@/lib/advisor/shape";
import { createAdvisorTools } from "@/lib/advisor/tools";
import { runWithDbContext } from "@/lib/db/context";
import { createBucket, getBucket, updateBucket } from "@/lib/db/queries/buckets";
import { listEarmarks, setAccountEarmark } from "@/lib/db/queries/earmarks";
import { listHoldings, setHoldingNoTarget } from "@/lib/db/queries/holdings";
import { createModelPortfolio } from "@/lib/db/queries/models";
import { upsertPlan } from "@/lib/db/queries/plan";
import { createHoldingViaLedger } from "@/lib/db/queries/project-holdings";
import { insertTransactions, listTransactionsByBucket } from "@/lib/db/queries/transactions";
import { reservedAccountKeys } from "@/lib/portfolio/earmarks";
import { computeTransactionAnalytics } from "@/lib/portfolio/transaction-analytics";
import { makeTestDbContext } from "@/tests/db-helpers";

// "No target" and reserved cash from the database to what the screens, the
// Advisor and connected apps read. Synthetic figures only.

const h = vi.hoisted(() => ({ ctx: null as ReturnType<typeof makeTestDbContext> | null }));
function ctx() {
  if (!h.ctx) throw new Error("test DB context not set");
  return h.ctx;
}
vi.mock("@/lib/api/with-db", () => ({
  withDb: async <T>(fn: (c: unknown) => T | Promise<T>) => {
    const { runWithDbContext } = await import("@/lib/db/context");
    return runWithDbContext(ctx(), () => fn(ctx()));
  },
}));

const inDb = <T>(fn: () => T): T => runWithDbContext(ctx(), fn) as T;
const bucket = (id: string) =>
  createBucket({ id, name: id, typeLabel: "Free", icon: "wallet", color: "", brokerage: "X" });
const hold = (bucketId: string, ticker: string, value: number, quoteSource = "market") =>
  createHoldingViaLedger({
    bucketId,
    ticker,
    englishName: ticker,
    quoteSource,
    units: quoteSource === "cash" ? value : value / 10,
    avgCost: quoteSource === "cash" ? 1 : 10,
    assetClass: quoteSource === "cash" ? "cash" : "equity",
    region: "Global",
    ter: 0.2,
  });

async function read(args: { portfolio?: string } = {}) {
  const tool = createAdvisorTools({ userId: null }).read_portfolio;
  const out = (await inDb(() =>
    (tool.execute as unknown as (a: unknown) => Promise<unknown>)(args),
  )) as PortfolioOutput;
  return { out, text: portfolioModelText(out) };
}

beforeEach(() => {
  h.ctx = makeTestDbContext();
  inDb(() => {
    createModelPortfolio({
      id: "rest",
      name: "World and US",
      builtIn: false,
      allocation: [
        { label: "World", pct: 75, ticker: "EXAMPLE-WORLD", color: "" },
        { label: "US", pct: 25, ticker: "EXAMPLE-US", color: "" },
      ],
    });
    upsertPlan({ markdown: "", selectedModelId: "rest" });
    bucket("Core");
    hold("Core", "EXAMPLE-WORLD", 600);
    hold("Core", "EXAMPLE-US", 400);
  });
});

describe("read_portfolio", () => {
  it("shows drift only for what has a target, and says what is", async () => {
    inDb(() => {
      bucket("Managed");
      hold("Managed", "EXAMPLE-MANAGED", 1000);
      updateBucket("Managed", { noTarget: true, targetModelId: "rest" });
    });
    const { out, text } = await read();
    expect(out.totalValue).toBe(2000);
    expect(Object.fromEntries(out.drift.map((d) => [d.ticker, d.drift]))).toEqual({
      "EXAMPLE-WORLD": -15,
      "EXAMPLE-US": 15,
    });
    expect(out.trackingGapPp).toBe(15);
    expect(out.withoutTarget).toEqual({ value: 1000, pct: 50, items: ['the "Managed" portfolio'] });
    expect(out.reservedCash).toBeUndefined();
    expect(text).toContain("don't suggest buying or selling it");
    expect(`${out.headline.title} ${out.headline.body}`).not.toContain("EXAMPLE-MANAGED");

    const managed = out.byBucket?.find((b) => b.name === "Managed");
    expect(managed).toMatchObject({ noTarget: true, targetModel: null, trackingGapPp: null });
    expect(text).toContain('marked "no target"');

    // Its own target is kept but ignored.
    const scoped = await read({ portfolio: "Managed" });
    expect(scoped.out).toMatchObject({ targetModel: null, drift: [], nothingToScore: true });
    expect(scoped.text).toContain('everything here is marked "no target" or is reserved cash');
    expect(inDb(() => getBucket("Managed")?.targetModelId)).toBe("rest");
  });

  it("reports reserved cash apart from no-target money, and never as cash to deploy", async () => {
    inDb(() => {
      hold("Core", "EXAMPLE-OTHER", 500);
      hold("Core", "Reserve", 400, "cash");
      hold("Core", "Idle", 100, "cash");
      setAccountEarmark({ bucketId: "Core", ticker: "Reserve", role: "reserved", amount: null });
      const other = listHoldings("Core").find((x) => x.ticker === "EXAMPLE-OTHER");
      ctx().appSqlite.prepare("UPDATE holdings SET no_target = 1 WHERE id = ?").run(other?.id);
    });
    const { out, text } = await read();
    expect(out.withoutTarget).toEqual({ value: 500, pct: 25, items: ['EXAMPLE-OTHER in "Core"'] });
    expect(out.reservedCash).toEqual({ value: 400, pct: 20 });
    // 100 investable over the 1,600 that isn't reserved.
    expect(out.cashPct).toBe(6.3);
    expect(out.drift.find((d) => d.ticker === "Idle")?.current).toBe(9.1);
    expect(out.drift.map((d) => d.ticker)).not.toContain("Reserve");
    expect(text).toContain("don't suggest investing it");
  });

  it("marks a target sleeve that is held only as a no-target holding", async () => {
    const world = inDb(() => listHoldings("Core").find((x) => x.ticker === "EXAMPLE-WORLD"));
    inDb(() => setHoldingNoTarget(world?.id ?? 0, true));
    const { out, text } = await read();
    expect(out.drift.find((d) => d.ticker === "EXAMPLE-WORLD")).toMatchObject({
      drift: -75,
      noTarget: true,
    });
    expect(out.drift.find((d) => d.ticker === "EXAMPLE-US")).not.toHaveProperty("noTarget");
    expect(text).toContain("EXAMPLE-WORLD -75pp (held with no target, not to buy)");
  });

  it("says nothing new for a book with nothing left out", async () => {
    const { out, text } = await read();
    for (const key of ["withoutTarget", "reservedCash", "nothingToScore"])
      expect(out).not.toHaveProperty(key);
    expect(text).not.toMatch(/marked "no target"|reserved/i);
  });
});

describe("reserved cash is keyed on the portfolio and the account", () => {
  beforeEach(() => {
    inDb(() => {
      bucket("Home");
      hold("Core", "Savings", 300, "cash");
      hold("Home", "Savings", 200, "cash");
      setAccountEarmark({ bucketId: "Home", ticker: "savings", role: "reserved", amount: null });
    });
  });

  it("reserves only the marked account in drift", async () => {
    expect(
      inDb(() => listHoldings())
        .filter((x) => x.quoteSource === "cash")
        .map((x) => [x.bucketId, x.reservedUnits]),
    ).toEqual([
      ["Core", undefined],
      ["Home", 200],
    ]);
    const { out } = await read();
    expect(out.reservedCash?.value).toBe(200);
    expect(out.drift.find((d) => d.ticker === "Savings")?.current).toBe(23.1); // 300 / 1300
  });

  it("reserves only the marked account in the chart series", async () => {
    const res = await getSeries(new Request("http://localhost/api/portfolios/series?range=1mo"));
    const { cashDecompByBucket } = await res.json();
    const last = (id: string) => cashDecompByBucket[id].reservedCashValue.at(-1)?.value;
    expect(last("Core")).toBe(0);
    expect(last("Home")).toBe(200);
  });

  it("honours a partial amount", async () => {
    inDb(() =>
      setAccountEarmark({ bucketId: "Home", ticker: "Savings", role: "reserved", amount: 50 }),
    );
    expect((await read()).out.reservedCash?.value).toBe(50);
  });

  it("leaves a reserved account named in mixed case out of the return", async () => {
    // A fund that doubled in a year, beside an account that earned nothing for two.
    const row = {
      bucketId: "Solo",
      ticker: "EXAMPLE-GROW",
      englishName: "Grow",
      quoteSource: "market",
      units: 10,
      tradeCurrency: "THB",
      fxToThb: 1,
      importBatchId: "t",
    };
    inDb(() => {
      bucket("Solo");
      insertTransactions([
        { ...row, kind: "buy", tradeDate: "2024-01-01", pricePerUnit: 10, amount: -100 },
        { ...row, kind: "sell", tradeDate: "2025-01-01", pricePerUnit: 20, amount: 200 },
        {
          ...row,
          ticker: "Rainy Day",
          quoteSource: "cash",
          kind: "cash_balance",
          tradeDate: "2024-01-01",
          units: 1000,
          pricePerUnit: null,
          amount: 0,
        },
      ]);
    });
    const irr = (role: "reserved" | "investable") =>
      inDb(async () => {
        setAccountEarmark({ bucketId: "Solo", ticker: "Rainy Day", role, amount: null });
        const a = await computeTransactionAnalytics(listTransactionsByBucket("Solo"), {
          method: "average",
          asOf: "2026-01-01",
          reservedAccounts: reservedAccountKeys(listEarmarks()),
        });
        return a.irr;
      });
    expect(await irr("reserved")).toBeGreaterThan(0.5);
    expect(await irr("investable")).toBeLessThan(0.1);
  });
});

describe("setting the mark in the app", () => {
  const patch = async (id: number, body: unknown) =>
    patchHolding(
      new Request(`http://localhost/api/holdings/${id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
      { params: Promise.resolve({ id: String(id) }) },
    );
  const find = (ticker: string) => {
    const found = inDb(() => listHoldings()).find((x) => x.ticker === ticker);
    if (!found) throw new Error(`no ${ticker}`);
    return found;
  };

  it("marks a holding, and the mark survives a ledger rebuild", async () => {
    expect((await patch(find("EXAMPLE-US").id, { noTarget: true })).status).toBe(200);
    inDb(() => hold("Core", "EXAMPLE-NEW", 100));
    expect(find("EXAMPLE-US").noTarget).toBe(true);
    await patch(find("EXAMPLE-US").id, { ter: 0.1 });
    expect(find("EXAMPLE-US").noTarget).toBe(true);
    await patch(find("EXAMPLE-US").id, { noTarget: false });
    expect(find("EXAMPLE-US").noTarget).toBe(false);
  });

  it("refuses a cash account", async () => {
    inDb(() => hold("Core", "Savings", 100, "cash"));
    const res = await patch(find("Savings").id, { noTarget: true });
    expect(res.status).toBe(400);
    expect(find("Savings").noTarget).toBe(false);
  });

  it("marks a portfolio and keeps its target", async () => {
    inDb(() => updateBucket("Core", { targetModelId: "rest" }));
    const res = await patchBucket(
      new Request("http://localhost/api/buckets/Core", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ noTarget: true }),
      }),
      { params: Promise.resolve({ id: "Core" }) },
    );
    expect(res.status).toBe(200);
    expect(inDb(() => getBucket("Core"))).toMatchObject({ noTarget: true, targetModelId: "rest" });
  });
});
