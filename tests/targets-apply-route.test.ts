// The Advisor card's accept route saves the user's own template (new, or an edit
// of one of theirs) and optionally makes it a target, in one transaction. A
// built-in, another user's template or portfolio, or a mix that doesn't add up
// is refused and nothing is saved.

import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/api/with-db", () => ({
  withDb: <T>(fn: () => T | Promise<T>) => fn(),
}));

import { POST as ESTIMATE } from "@/app/api/models/estimate/route";
import { POST } from "@/app/api/targets/apply/route";
import { getDb, runWithUserScope } from "@/lib/db/context";
import { createBucket, getBucket } from "@/lib/db/queries/buckets";
import { createModelPortfolio, getModelPortfolio } from "@/lib/db/queries/models";
import { getPlan } from "@/lib/db/queries/plan";
import { modelPortfolios, user } from "@/lib/db/schema";
import { withFreshContext } from "@/tests/db-helpers";

function seedUser(id: string): void {
  const now = new Date();
  getDb()
    .insert(user)
    .values({
      id,
      name: id,
      email: `${id}@example.test`,
      emailVerified: true,
      createdAt: now,
      updatedAt: now,
    })
    .run();
}

const post = (route: (r: Request) => Promise<Response>, body: unknown) =>
  route(
    new Request("http://localhost/api/targets/apply", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );

const MIX = [
  { label: "Equity", pct: 70, ticker: "EXAMPLE-FUND-A", assetClass: "equity" },
  { label: "Bonds", pct: 30, ticker: "EXAMPLE-FUND-B", assetClass: "bond" },
];

const models = () => getDb().select().from(modelPortfolios).all();

async function asAlice(fn: () => Promise<void>) {
  await withFreshContext(async () => {
    seedUser("alice");
    seedUser("bob");
    await runWithUserScope(null, async () => {
      createModelPortfolio({
        id: "bi",
        name: "Built-in",
        builtIn: true,
        allocation: [{ label: "Equity", pct: 100, color: "#000" }],
        blurb: "Shared description",
      });
    });
    await runWithUserScope("bob", async () => {
      createBucket({ id: "b-bob", name: "Bob's", brokerage: "-" });
      createModelPortfolio({
        id: "m-bob",
        name: "Bob's",
        allocation: MIX.map((s) => ({ ...s, color: "#000" })),
      });
    });
    await runWithUserScope("alice", async () => {
      createBucket({ id: "b-alice", name: "Tax", brokerage: "-" });
      await fn();
    });
  });
}

describe("POST /api/targets/apply", () => {
  it("creates the user's own template from a built-in's description and sets the plan's target", async () => {
    await asAlice(async () => {
      const res = await post(POST, {
        basedOn: "bi",
        name: "My 70/30",
        allocation: MIX,
        target: "plan",
      });
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body).toMatchObject({ name: "My 70/30", builtIn: false, blurb: "Shared description" });
      expect(getPlan()?.selectedModelId).toBe(body.id);
      expect(getModelPortfolio("bi")?.name).toBe("Built-in");
    });
  });

  it("edits one of the user's own templates and sets a portfolio's target", async () => {
    await asAlice(async () => {
      createModelPortfolio({
        id: "m-alice",
        name: "Mine",
        allocation: [{ label: "Cash", pct: 100, color: "#000" }],
      });
      const res = await post(POST, {
        modelId: "m-alice",
        name: "Mine, rebalanced",
        allocation: MIX,
        target: { portfolioId: "b-alice" },
      });
      expect(res.status).toBe(200);
      expect(getModelPortfolio("m-alice")?.name).toBe("Mine, rebalanced");
      expect(getBucket("b-alice")?.targetModelId).toBe("m-alice");
    });
  });

  it.each([
    ["a built-in", { modelId: "bi", name: "x", allocation: MIX }],
    ["another user's template", { modelId: "m-bob", name: "x", allocation: MIX }],
    ["another user's portfolio", { name: "x", allocation: MIX, target: { portfolioId: "b-bob" } }],
  ])("refuses %s with 409 and saves nothing", async (_label, body) => {
    await asAlice(async () => {
      const before = models().length;
      const res = await post(POST, body);
      expect(res.status).toBe(409);
      expect(models()).toHaveLength(before);
    });
  });

  it("refuses a mix that doesn't add up to 100% with 400", async () => {
    await asAlice(async () => {
      const res = await post(POST, { name: "x", allocation: MIX.slice(0, 1) });
      expect(res.status).toBe(400);
    });
  });
});

describe("POST /api/models/estimate", () => {
  it("estimates a partial mix without saving", async () => {
    await asAlice(async () => {
      const before = models().length;
      const res = await post(ESTIMATE, { allocation: MIX.slice(0, 1) });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ expectedReturn: 7, expectedVolatility: 16 });
      expect(models()).toHaveLength(before);
    });
  });
});
