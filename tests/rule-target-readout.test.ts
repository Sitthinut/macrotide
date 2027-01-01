// A target made of rules, from the database to what the screens, the analysis route and
// connected apps read: never as drift, never as "on target" because there is none to show.

import { beforeEach, describe, expect, it, vi } from "vitest";
import { GET as getAnalysis } from "@/app/api/analysis/route";
import { type PortfolioOutput, portfolioModelText } from "@/lib/advisor/shape";
import { createAdvisorTools } from "@/lib/advisor/tools";
import { runWithDbContext } from "@/lib/db/context";
import { createBucket, updateBucket } from "@/lib/db/queries/buckets";
import { createCustomModel, prepareRules, TargetError } from "@/lib/db/queries/models";
import { upsertPlan } from "@/lib/db/queries/plan";
import { createHoldingViaLedger } from "@/lib/db/queries/project-holdings";
import { upsertFundQuote } from "@/lib/db/queries/quotes";
import { quoteCacheKey } from "@/lib/market/sources";
import { buildNamedChecks } from "@/lib/portfolio/checks";
import type { HealthSignals } from "@/lib/portfolio/health";
import type { PortfolioScore } from "@/lib/portfolio/score";
import type { TargetRulesInput } from "@/lib/portfolio/target-rules";
import { makeTestDbContext } from "@/tests/db-helpers";

const h = vi.hoisted(() => ({ ctx: null as ReturnType<typeof makeTestDbContext> | null }));
function ctx() {
  if (!h.ctx) throw new Error("test DB context not set");
  return h.ctx;
}
vi.mock("@/lib/api/with-db", () => ({
  withDb: async <T>(fn: () => T | Promise<T>) => {
    const { runWithDbContext } = await import("@/lib/db/context");
    return runWithDbContext(ctx(), fn);
  },
}));
const inDb = <T>(fn: () => T): T => runWithDbContext(ctx(), fn) as T;
const bucket = (id: string) =>
  createBucket({ id, name: id, typeLabel: "Free", icon: "wallet", color: "", brokerage: "X" });
const hold = (bucketId: string, ticker: string, value: number, assetClass = "equity") => {
  const quoteSource = "thai_mutual_fund";
  upsertFundQuote({
    ticker: quoteCacheKey(quoteSource, ticker),
    nav: 10,
    updatedAt: "2026-01-02",
  });
  createHoldingViaLedger({
    bucketId,
    ticker,
    englishName: ticker,
    quoteSource,
    units: value / 10,
    avgCost: 10,
    assetClass,
  });
};

const RULES: TargetRulesInput = {
  mix: { stocks: 80, min: 70, max: 90 },
  parts: [
    {
      name: "World",
      band: 5,
      groups: [
        { name: "US", pct: 60, funds: [{ code: "EXAMPLE-US" }] },
        { name: "Rest", pct: 40, funds: [{ code: "EXAMPLE-REST" }] },
      ],
    },
  ],
};
function target(rules: TargetRulesInput, name = "Plan"): string {
  const { id } = createCustomModel({ name, rules: prepareRules(rules) });
  return id;
}

async function read(args: { portfolio?: string } = {}) {
  const tool = createAdvisorTools({ userId: null }).read_portfolio;
  const out = (await inDb(() =>
    (tool.execute as unknown as (a: unknown) => Promise<unknown>)(args),
  )) as PortfolioOutput;
  return { out, text: portfolioModelText(out) };
}
const analysis = async () =>
  (await (await getAnalysis()).json()) as {
    score: PortfolioScore;
    health: HealthSignals;
    targetName: string;
  };

beforeEach(() => {
  h.ctx = makeTestDbContext();
  inDb(() => {
    upsertPlan({ markdown: "", selectedModelId: target(RULES) });
    bucket("Core");
    hold("Core", "EXAMPLE-US", 480);
    hold("Core", "EXAMPLE-REST", 320);
    hold("Core", "EXAMPLE-BOND", 200, "bond");
  });
});

describe("a target made of rules", () => {
  it("reads as on plan, with each rule and no drift", async () => {
    const { out, text } = await read();
    expect(out).toMatchObject({ targetKind: "rules", drift: [], trackingGapPp: null });
    expect(out.targetTer).toBeNull();
    expect(out.rulesCheck).toMatchObject({ headline: "On plan", state: "inside", base: 1000 });
    expect(text).toContain("made of rules, not a list of funds");
    expect(text).toContain("- Stocks: 80% now. Target 80%, from 70% to 90%. inside.");
    expect(text).toContain("- Split inside World: US 60%, Rest 40% now.");
    expect(text).not.toMatch(/on target|tracking gap|off target|Drift/);
    expect(out.headline.title).not.toMatch(/Closely tracking|looks balanced/);
  });

  it("says which rule is past its limits, and by what", async () => {
    inDb(() => hold("Core", "EXAMPLE-BOND-2", 600, "bond"));
    const { out, text } = await read();
    expect(out.headline).toMatchObject({
      tone: "watch",
      title: "Plan: Stocks are under their limit",
    });
    expect(text).toContain("OUTSIDE (Stocks are 50%, under the 70% limit)");
  });

  it("asks for what it needs rather than calling it on plan", async () => {
    inDb(() => hold("Core", "EXAMPLE-NEW", 500));
    const { out, text } = await read();
    expect(out.headline.title).toBe("Plan: 1 holding to sort");
    expect(out.rulesCheck?.toSort).toMatchObject([{ code: "EXAMPLE-NEW", needs: "needs a group" }]);
    expect(text).toContain("Holdings to sort, for the user to decide: EXAMPLE-NEW ฿500");
  });

  it("is left out of the score, and keeps its own line among the checks", async () => {
    const { score, health, targetName } = await analysis();
    expect(score.hasTarget).toBe(false);
    expect(score.components[0]).toMatchObject({
      score: 0,
      detail: "Not scored — your target is made of rules. On plan.",
    });
    expect(health).toMatchObject({ trackingGapPp: null, drift: [] });
    expect(buildNamedChecks(health, targetName)[0]).toMatchObject({
      label: "Target",
      value: "On plan",
      status: "good",
    });
  });

  it("checks each portfolio against its own, and ignores it where nothing has a target", async () => {
    inDb(() => {
      bucket("Side");
      hold("Side", "EXAMPLE-SIDE", 100, "bond");
      updateBucket("Side", { targetModelId: target({ mix: { stocks: 50, min: 40 } }, "Half") });
      bucket("Kept");
      hold("Kept", "EXAMPLE-KEPT", 100);
      updateBucket("Kept", { targetModelId: target(RULES, "Other"), noTarget: true });
    });
    const { out, text } = await read();
    const row = (name: string) => out.byBucket?.find((b) => b.name === name);
    expect(row("Side")).toMatchObject({
      targetKind: "rules",
      rules: "Stocks are under their limit",
    });
    expect(text).toContain("Half target: Stocks are under their limit");
    expect(row("Core")).not.toHaveProperty("targetKind");
    expect(row("Kept")).not.toHaveProperty("rules");
    expect((await read({ portfolio: "Side" })).out.rulesCheck?.rules).toHaveLength(1);
    expect((await read({ portfolio: "Kept" })).out.rulesCheck).toBeUndefined();
  });

  it("measures nothing against rules from a newer version, and can't be set to them", async () => {
    const id = inDb(() => target(RULES, "Later"));
    ctx().appSqlite.prepare("UPDATE model_portfolios SET rules = ?").run('{"version":2}');
    const { out, text } = await read();
    expect(out).toMatchObject({ targetKind: "unreadable", drift: [], trackingGapPp: null });
    expect(out.rulesCheck).toBeUndefined();
    expect(text).toContain("made by a newer version");
    expect((await analysis()).score.hasTarget).toBe(false);
    const { assignTarget } = await import("@/lib/db/queries/models");
    expect(() => inDb(() => assignTarget({ scope: "plan" }, id))).toThrow(TargetError);
  });
});
