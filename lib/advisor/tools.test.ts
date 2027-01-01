import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { describe, expect, it } from "vitest";
import { freshMarketDb } from "@/tests/db-helpers";
import { runWithDbContext } from "../db/context";
import { createBucket, updateBucket } from "../db/queries/buckets";
import { createJournalEntry } from "../db/queries/journal";
import { createModelPortfolio } from "../db/queries/models";
import { getPlan, upsertPlan } from "../db/queries/plan";
import { createHoldingViaLedger } from "../db/queries/project-holdings";
import { insertTransactions } from "../db/queries/transactions";
import { upsertUsSecurities } from "../db/queries/us-securities";
import * as schema from "../db/schema";
import { persistPlanEdit } from "../portfolio/apply-plan-edit";
import { type PortfolioOutput, portfolioModelText } from "./shape";
import { createAdvisorTools } from "./tools";

function freshDb() {
  const sqlite = new Database(":memory:");
  sqlite.pragma("foreign_keys = ON");
  const migrationsDir = resolve("lib/db/migrations/app");
  const files = readdirSync(migrationsDir)
    .filter((f) => f.endsWith(".sql"))
    .sort();
  const sql = files
    .map((f) => readFileSync(join(migrationsDir, f), "utf8"))
    .join("\n")
    .replace(/--> statement-breakpoint/g, ";");
  sqlite.exec(sql);
  const db = drizzle(sqlite, { schema });
  const market = freshMarketDb();
  return { sqlite, db, marketDb: market.db, marketSqlite: market.sqlite };
}

function withFresh<T>(fn: () => T): T {
  const { sqlite, db, marketDb, marketSqlite } = freshDb();
  return runWithDbContext(
    { appDb: db, appSqlite: sqlite, marketDb, marketSqlite, isDemo: true, sessionId: "test" },
    fn,
  ) as T;
}

const BUCKET = {
  id: "core",
  name: "Core",
  typeLabel: "Free",
  icon: "wallet",
  color: "#3b82f6",
  brokerage: "FNDQ",
  notes: null,
  goalText: null,
  targetModelId: null,
  targetAllocation: null,
};

// Tools are invoked through the AI SDK at runtime; in tests we call the
// `execute` directly. `as never` because the SDK's tool type expects extra
// runtime args (toolCallId / messages) we don't supply in unit tests.
type Exec<T> = (args: T, opts?: never) => Promise<unknown>;

function run<T>(tool: { execute?: unknown }, args: T): Promise<unknown> {
  return (tool.execute as Exec<T>)(args);
}

describe("read tools — read_portfolio", () => {
  it("computes allocation, concentration, and blended TER from real holdings", async () => {
    const out = (await withFresh(async () => {
      createBucket(BUCKET);
      // value = units * avgCost (no quote seeded → falls back to avgCost).
      createHoldingViaLedger({
        bucketId: "core",
        ticker: "VOO",
        englishName: "S&P 500",
        quoteSource: "market",
        units: 100,
        avgCost: 6, // value 600
        assetClass: "equity",
        region: "US",
        ter: 0.03,
      });
      createHoldingViaLedger({
        bucketId: "core",
        ticker: "BND",
        englishName: "Total Bond",
        quoteSource: "market",
        units: 100,
        avgCost: 4, // value 400
        assetClass: "bond",
        region: "US",
        ter: 0.05,
      });
      const tools = createAdvisorTools({ userId: null });
      return run(tools.read_portfolio, {});
    })) as {
      ok: boolean;
      hasHoldings: boolean;
      totalValue: number;
      byClass: { label: string; pct: number }[];
      blendedTer: number;
      concentration: { top: { ticker: string; pct: number } | null; holdingCount: number };
    };

    expect(out.ok).toBe(true);
    expect(out.hasHoldings).toBe(true);
    expect(out.totalValue).toBe(1000);
    // 60% equity / 40% bonds.
    const equity = out.byClass.find((s) => s.label === "Equity");
    expect(equity?.pct).toBe(60);
    // Blended TER = (600*0.03 + 400*0.05) / 1000 = 0.038.
    expect(out.blendedTer).toBeCloseTo(0.038, 3);
    expect(out.concentration.holdingCount).toBe(2);
    expect(out.concentration.top?.ticker).toBe("VOO");
  });

  it("reports no holdings cleanly on an empty portfolio", async () => {
    const out = (await withFresh(async () => {
      const tools = createAdvisorTools({ userId: null });
      return run(tools.read_portfolio, {});
    })) as { hasHoldings: boolean; totalValue: number; message: string };
    expect(out.hasHoldings).toBe(false);
    expect(out.totalValue).toBe(0);
    expect(out.message).toMatch(/no holdings/i);
  });

  it("surfaces lifetime ledger analytics, a per-fund block, and flags custom holdings", async () => {
    const out = (await withFresh(async () => {
      createBucket(BUCKET);
      insertTransactions([
        // A real contribution (buy) → counts as invested.
        {
          bucketId: "core",
          ticker: "VOO",
          englishName: "S&P 500",
          quoteSource: "market",
          kind: "buy",
          tradeDate: "2024-01-01",
          units: 100,
          pricePerUnit: 6,
          amount: -600,
          fxToThb: 1,
        },
        // A dividend → income (not a contribution).
        {
          bucketId: "core",
          ticker: "VOO",
          englishName: "S&P 500",
          quoteSource: "market",
          kind: "dividend",
          tradeDate: "2024-03-01",
          units: 0,
          amount: 50,
          fxToThb: 1,
        },
        // A custom / self-priced holding (manual source).
        {
          bucketId: "core",
          ticker: "GOLDSAVE",
          englishName: "Gold savings",
          quoteSource: "manual",
          kind: "opening",
          tradeDate: "2024-01-01",
          units: 10,
          pricePerUnit: 100,
          amount: -1000,
          marketPrice: 120,
          fxToThb: 1,
        },
      ]);
      const tools = createAdvisorTools({ userId: null });
      return run(tools.read_portfolio, { ticker: "VOO" });
    })) as {
      ledger: { invested: number; realized: number; income: number } | null;
      customHoldings: { ticker: string; pct: number }[];
      position: { ticker: string; invested: number; income: number } | null;
    };

    // Aggregate ledger: invested = cost basis of held units — the VOO buy (600)
    // plus the GOLDSAVE opening balance (1000), which is also invested capital.
    // The dividend is income, not cost basis.
    expect(out.ledger).not.toBeNull();
    expect(out.ledger?.invested).toBe(1600);
    expect(out.ledger?.income).toBe(50);
    // The manual holding is flagged as self-priced.
    expect(out.customHoldings.map((c) => c.ticker)).toContain("GOLDSAVE");
    // Per-fund block, scoped to VOO's own events.
    expect(out.position?.ticker).toBe("VOO");
    expect(out.position?.invested).toBe(600);
    expect(out.position?.income).toBe(50);
  });
});

describe("read tools — read_portfolio per-portfolio", () => {
  const TAX = { ...BUCKET, id: "tax", name: "Tax", typeLabel: "SSF" };

  async function seedTwoBuckets() {
    createBucket(BUCKET);
    createBucket(TAX);
    // Core: 600 of US equity.
    createHoldingViaLedger({
      bucketId: "core",
      ticker: "VOO",
      englishName: "S&P 500",
      quoteSource: "market",
      units: 100,
      avgCost: 6,
      assetClass: "equity",
      region: "US",
      ter: 0.03,
    });
    // Tax: 400 of a Thai bond fund.
    createHoldingViaLedger({
      bucketId: "tax",
      ticker: "K-TAX",
      englishName: "Tax fund",
      quoteSource: "market",
      units: 100,
      avgCost: 4,
      assetClass: "bond",
      region: "TH",
      ter: 0.5,
    });
  }

  type Agg = {
    totalValue: number;
    byBucket?: { name: string; totalValue: number; pctOfTotal: number; blendedTer: number }[];
    scope?: { name: string } | null;
  };

  it("aggregate returns a per-portfolio byBucket breakdown", async () => {
    const out = (await withFresh(async () => {
      await seedTwoBuckets();
      const tools = createAdvisorTools({ userId: null });
      return run(tools.read_portfolio, {});
    })) as Agg;
    expect(out.totalValue).toBe(1000);
    expect(out.byBucket).toBeDefined();
    expect(out.byBucket).toHaveLength(2);
    const tax = out.byBucket?.find((b) => b.name === "Tax");
    expect(tax?.totalValue).toBe(400);
    expect(tax?.pctOfTotal).toBe(40);
    // Per-bucket blended fee uses only that bucket's holdings (Tax = 0.5%).
    expect(tax?.blendedTer).toBeCloseTo(0.5, 3);
  });

  describe("tracking gap", () => {
    // Targets half VOO, half a fund nobody holds. The book is VOO 600 / K-TAX 400:
    // VOO is 10pp over and K-TAX 40pp over, so the whole-portfolio gap is 50pp.
    const seedTarget = () =>
      createModelPortfolio({
        id: "half-half",
        name: "Half and Half",
        builtIn: false,
        allocation: [
          { label: "US", pct: 50, ticker: "VOO", color: "#000" },
          { label: "Bonds", pct: 50, ticker: "EXAMPLE-FUND-A", color: "#fff" },
        ],
      });

    async function read(
      setup: () => void,
      args: { portfolio?: string } = {},
    ): Promise<{ out: PortfolioOutput; text: string }> {
      const out = (await withFresh(async () => {
        await seedTwoBuckets();
        setup();
        return run(createAdvisorTools({ userId: null }).read_portfolio, args);
      })) as PortfolioOutput;
      return { out, text: portfolioModelText(out) };
    }

    it("a plan target without per-portfolio targets scores only the whole portfolio", async () => {
      const { out, text } = await read(() => {
        seedTarget();
        upsertPlan({ markdown: "# Plan", selectedModelId: "half-half" });
      });
      expect(out.trackingGapPp).toBe(50);
      expect(out.byBucket?.map((b) => b.trackingGapPp)).toEqual([null, null]);
      expect(text).toContain("vs the plan's target (Half and Half)");
      expect(text).toContain("whole-portfolio tracking gap 50pp");
      expect(text.match(/no target of its own/g)).toHaveLength(2);
      expect(text).not.toMatch(/gap 0pp/);
    });

    it("a per-portfolio target without a plan target scores only that portfolio", async () => {
      const setup = () => {
        seedTarget();
        updateBucket("core", { targetModelId: "half-half" });
      };
      const { out, text } = await read(setup);
      expect(out.trackingGapPp).toBeNull();
      expect(Object.fromEntries(out.byBucket?.map((b) => [b.name, b.trackingGapPp]) ?? [])).toEqual(
        { Core: 50, Tax: null },
      );
      expect(text).toContain("no target is set in the plan");
      expect(text).toContain("gap 50pp vs its Half and Half target");

      const core = await read(setup, { portfolio: "Core" });
      expect(core.out.trackingGapPp).toBe(50);
      expect(core.text).toContain("vs this portfolio's target (Half and Half)");
    });

    it("no target anywhere gives null gaps and never says on target", async () => {
      for (const args of [{}, { portfolio: "Tax" }]) {
        const { out, text } = await read(() => {}, args);
        expect(out.trackingGapPp).toBeNull();
        for (const b of out.byBucket ?? []) expect(b.trackingGapPp).toBeNull();
        expect(text).toMatch(/no target (is set|of its own)/);
        expect(text).not.toMatch(/on target|gap 0pp/i);
      }
    });
  });

  it("counts a holding split over two portfolios once in the concentration", async () => {
    const out = (await withFresh(async () => {
      await seedTwoBuckets();
      for (const bucketId of ["core", "tax"])
        createHoldingViaLedger({
          bucketId,
          ticker: "My Gold",
          englishName: "My Gold",
          quoteSource: "manual",
          units: 100,
          avgCost: 4,
          assetClass: "alternative",
        });
      const tools = createAdvisorTools({ userId: null });
      return run(tools.read_portfolio, {});
    })) as Agg & {
      concentration: {
        top: { ticker: string; pct: number } | null;
        holdingCount: number;
        status: string;
      };
      customHoldings: { ticker: string; pct: number }[];
    };
    const pct = Math.round((800 / out.totalValue) * 1000) / 10;
    expect(pct).toBeGreaterThan(35);
    expect(out.concentration.top).toMatchObject({ ticker: "My Gold", pct });
    expect(out.concentration).toMatchObject({ holdingCount: 3, status: "action" });
    expect(out.customHoldings).toMatchObject([{ ticker: "My Gold", pct }]);
  });

  it("scopes to one portfolio by name — its own holdings, no byBucket", async () => {
    const out = (await withFresh(async () => {
      await seedTwoBuckets();
      const tools = createAdvisorTools({ userId: null });
      return run(tools.read_portfolio, { portfolio: "Tax" });
    })) as Agg & { concentration: { top: { ticker: string } | null } };
    expect(out.totalValue).toBe(400);
    expect(out.scope?.name).toBe("Tax");
    expect(out.byBucket).toBeUndefined();
    expect(out.concentration.top?.ticker).toBe("K-TAX");
  });

  it("matches a portfolio by partial name", async () => {
    const out = (await withFresh(async () => {
      await seedTwoBuckets();
      const tools = createAdvisorTools({ userId: null });
      return run(tools.read_portfolio, { portfolio: "ta" });
    })) as Agg;
    expect(out.scope?.name).toBe("Tax");
  });

  it("returns a helpful not-found message listing the user's portfolios", async () => {
    const out = (await withFresh(async () => {
      await seedTwoBuckets();
      const tools = createAdvisorTools({ userId: null });
      return run(tools.read_portfolio, { portfolio: "crypto" });
    })) as { hasHoldings: boolean; message: string };
    expect(out.hasHoldings).toBe(false);
    expect(out.message).toMatch(/No portfolio matching/i);
    expect(out.message).toMatch(/Tax/);
  });

  it("a single-portfolio user gets no byBucket (the aggregate IS that portfolio)", async () => {
    const out = (await withFresh(async () => {
      createBucket(BUCKET);
      createHoldingViaLedger({
        bucketId: "core",
        ticker: "VOO",
        englishName: "S&P 500",
        quoteSource: "market",
        units: 100,
        avgCost: 6,
        assetClass: "equity",
      });
      const tools = createAdvisorTools({ userId: null });
      return run(tools.read_portfolio, {});
    })) as Agg;
    expect(out.byBucket).toBeUndefined();
  });
});

describe("read tools — read_performance per-portfolio", () => {
  it("doesn't read money added as a gain", async () => {
    const day = (ago: number) => new Date(Date.now() - ago * 86_400_000).toISOString().slice(0, 10);
    const row = {
      bucketId: "core",
      ticker: "EXAMPLE-FUND-A",
      quoteSource: "manual",
      kind: "buy",
      tradeCurrency: "THB",
      fxToThb: 1,
    } as const;
    const out = (await withFresh(async () => {
      createBucket(BUCKET);
      // 1,000 at 10, then 9,000 more at 11: the price rose 10%, the value tenfold and more.
      insertTransactions([
        { ...row, tradeDate: day(100), units: 100, pricePerUnit: 10, amount: -1000 },
        { ...row, tradeDate: day(40), units: 900, pricePerUnit: 11, amount: -9900 },
      ]);
      const tools = createAdvisorTools({ userId: null });
      return {
        all: await run(tools.read_performance, { range: "6mo" }),
        one: await run(tools.read_performance, { range: "6mo", portfolio: "core" }),
      };
    })) as Record<
      "all" | "one",
      { startValue: number; endValue: number; moneyAdded: number; periodReturnPct: number }
    >;
    for (const r of [out.all, out.one]) {
      expect(r).toMatchObject({ startValue: 1000, endValue: 11_000, moneyAdded: 9900 });
      expect(r.periodReturnPct).toBeCloseTo(10, 1);
    }
  });

  it("an unknown portfolio returns hasData=false with a matching message", async () => {
    const out = (await withFresh(async () => {
      createBucket(BUCKET);
      const tools = createAdvisorTools({ userId: null });
      return run(tools.read_performance, { portfolio: "nope" });
    })) as { hasData: boolean; message: string };
    expect(out.hasData).toBe(false);
    expect(out.message).toMatch(/No portfolio matching/i);
  });
});

describe("read tools — read_plan", () => {
  it("returns markdown plus parsed spine sections", async () => {
    const out = (await withFresh(async () => {
      upsertPlan({ markdown: "## Risk\n- max 30% drawdown\n\n## Principles\n- index only" });
      const tools = createAdvisorTools({ userId: null });
      return run(tools.read_plan, {});
    })) as { hasPlan: boolean; spine: { risk: string | null; principles: string | null } };
    expect(out.hasPlan).toBe(true);
    expect(out.spine.risk).toContain("30% drawdown");
    expect(out.spine.principles).toContain("index only");
  });
});

describe("read tools — journal", () => {
  it("read_journal filters by tag and by kind, and says who wrote an entry", async () => {
    const out = (await withFresh(async () => {
      createJournalEntry({
        kind: "decision",
        title: "Rebalanced",
        body: "Trimmed VOO back to target.",
        tags: ["rebalance"],
        source: "connected_app",
      });
      createJournalEntry({ kind: "note", body: "Untagged note." });
      createJournalEntry({ kind: "question", body: "Asked in chat.", source: "advisor_tool" });
      const tools = createAdvisorTools({ userId: null });
      const tagged = await run(tools.read_journal, { tag: "rebalance" });
      const notes = await run(tools.read_journal, { kind: "note" });
      const asked = await run(tools.read_journal, { kind: "question" });
      return { tagged, notes, asked };
    })) as Record<
      "tagged" | "notes" | "asked",
      { count: number; entries: Record<string, unknown>[] }
    >;
    expect(out.tagged.count).toBe(1);
    expect(out.tagged.entries[0]).toMatchObject({
      tags: ["rebalance"],
      writtenBy: "a connected app, not the user",
    });
    expect(out.notes.count).toBe(1);
    expect(out.notes.entries[0].writtenBy).toBe("the user");
    expect(out.asked.entries[0].writtenBy).toContain("not the user");
  });
});

describe("persistPlanEdit", () => {
  it("applies an additive edit into an existing section and persists it", async () => {
    const md = await withFresh(async () => {
      upsertPlan({ markdown: "## Principles\n- index only\n" });
      persistPlanEdit({ section: "Principles", add: "- no individual stocks", rm: null });
      return getPlan()?.markdown ?? "";
    });
    expect(md).toContain("- index only");
    expect(md).toContain("- no individual stocks");
  });

  it("creates the section when it doesn't exist and preserves selectedModelId", async () => {
    const plan = await withFresh(async () => {
      upsertPlan({ markdown: "## Principles\n- index only\n", selectedModelId: "balanced-60-40" });
      persistPlanEdit({ section: "Risk", add: "- max 30% drawdown", rm: null });
      return getPlan();
    });
    expect(plan?.markdown).toContain("## Risk");
    expect(plan?.markdown).toContain("- max 30% drawdown");
    // selectedModelId carried through the edit (not cleared).
    expect(plan?.selectedModelId).toBe("balanced-60-40");
  });
});

describe("read tools — find_us_securities", () => {
  const SEED = [
    {
      symbol: "AAPL",
      name: "Apple Inc. - Common Stock",
      securityType: "stock" as const,
      exchange: "Nasdaq",
    },
    {
      symbol: "VOO",
      name: "Vanguard S&P 500 ETF",
      securityType: "etf" as const,
      exchange: "NYSE Arca",
    },
    { symbol: "QQQ", name: "Invesco QQQ Trust", securityType: "etf" as const, exchange: "Nasdaq" },
  ];

  it("resolves a symbol and cleans the stock-class suffix", async () => {
    const out = (await withFresh(async () => {
      upsertUsSecurities(SEED, "2026-06-25T00:00:00Z");
      const tools = createAdvisorTools({ userId: null });
      return run(tools.find_us_securities, { query: "AAPL" });
    })) as { count: number; securities: { symbol: string; name: string; type: string }[] };
    expect(out.securities[0].symbol).toBe("AAPL");
    expect(out.securities[0].name).toBe("Apple Inc.");
    expect(out.securities[0].type).toBe("stock");
  });

  it("filters to ETFs only", async () => {
    const out = (await withFresh(async () => {
      upsertUsSecurities(SEED, "2026-06-25T00:00:00Z");
      const tools = createAdvisorTools({ userId: null });
      return run(tools.find_us_securities, { type: "etf" });
    })) as { securities: { symbol: string; type: string }[] };
    expect(out.securities.map((s) => s.symbol).sort()).toEqual(["QQQ", "VOO"]);
    expect(out.securities.every((s) => s.type === "etf")).toBe(true);
  });

  it("returns a helpful message when nothing matches", async () => {
    const out = (await withFresh(async () => {
      upsertUsSecurities(SEED, "2026-06-25T00:00:00Z");
      const tools = createAdvisorTools({ userId: null });
      return run(tools.find_us_securities, { query: "NOTREAL" });
    })) as { count: number; message: string };
    expect(out.count).toBe(0);
    expect(out.message).toMatch(/find_funds/);
  });
});
