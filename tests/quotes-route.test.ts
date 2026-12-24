// Without `refs`, the quotes route answers for what the caller holds and nothing else.
import { beforeEach, expect, it, vi } from "vitest";
import type { DbContext } from "@/lib/db/context";

const state = vi.hoisted(() => ({ ctx: null as unknown }));
vi.mock("@/lib/api/with-db", async () => {
  const { runWithDbContext } = await import("@/lib/db/context");
  return {
    withDb: async <T>(fn: (ctx: DbContext) => T) =>
      runWithDbContext(state.ctx as DbContext, () => fn(state.ctx as DbContext)),
  };
});

import { GET } from "@/app/api/quotes/route";
import { runWithDbContext } from "@/lib/db/context";
import { createBucket } from "@/lib/db/queries/buckets";
import { createHoldingViaLedger } from "@/lib/db/queries/project-holdings";
import { upsertFundQuote } from "@/lib/db/queries/quotes";
import { makeTestDbContext } from "@/tests/db-helpers";

const quotes = async (query = "") => {
  const res = await GET(new Request(`http://localhost/api/quotes${query}`));
  return ((await res.json()) as { ticker: string }[]).map((q) => q.ticker);
};

beforeEach(() => {
  const ctx = makeTestDbContext({});
  state.ctx = ctx;
  runWithDbContext(ctx, () => {
    for (const ticker of ["market:HELD", "market:OTHER"]) {
      upsertFundQuote({ ticker, nav: 10, updatedAt: "2026-01-02" });
    }
  });
});

it("returns the quotes of the caller's own holdings", async () => {
  runWithDbContext(state.ctx as DbContext, () => {
    const bucket = createBucket({ id: "b1", name: "Core", brokerage: "Example" });
    createHoldingViaLedger({
      bucketId: bucket.id,
      ticker: "HELD",
      englishName: "Held",
      units: 1,
      avgCost: 10,
      quoteSource: "market",
    });
  });
  expect(await quotes()).toEqual(["market:HELD"]);
});

it("returns none to a caller who holds nothing, or whose refs name nothing", async () => {
  expect(await quotes()).toEqual([]);
  expect(await quotes("?refs=nonsense")).toEqual([]);
});

it("returns the quotes a caller names", async () => {
  expect(await quotes("?refs=market:OTHER")).toEqual(["market:OTHER"]);
});
