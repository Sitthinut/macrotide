// The chat route decides who is asking from the DB context alone, so a leftover
// demo cookie changes nothing for a signed-in user, and it checks every limit
// before the first model call.

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DbContext } from "@/lib/db/context";

const state = vi.hoisted(() => ({ ctx: null as unknown, summaries: 0, demoTurns: 0 }));

vi.mock("@/lib/api/with-db", async () => {
  const { runWithDbContext } = await import("@/lib/db/context");
  return {
    withDb: async <T>(fn: (ctx: DbContext) => T | Promise<T>) => {
      const ctx = state.ctx as DbContext | null;
      if (!ctx) return Response.json({ error: "unauthorized" }, { status: 401 });
      return runWithDbContext(ctx, () => fn(ctx));
    },
  };
});
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: () => ({ value: "a-leftover-demo-cookie" }) }),
}));
vi.mock("@/lib/ai/summarize", async (original) => {
  const real = await original<typeof import("@/lib/ai/summarize")>();
  return {
    ...real,
    compressContext: async (...args: Parameters<typeof real.compressContext>) => {
      state.summaries += 1;
      return real.compressContext(args[0], { ...args[1], summarize: async () => "" });
    },
  };
});

vi.mock("@/lib/db/demo", async (original) => ({
  ...(await original<typeof import("@/lib/db/demo")>()),
  getChatTurnsUsed: () => state.demoTurns,
}));

import { POST } from "@/app/api/chat/route";
import { runWithDbContext } from "@/lib/db/context";
import { DEMO_CHAT_TURN_CAP } from "@/lib/db/demo";
import { recordUsage } from "@/lib/db/queries/usage";
import { makeTestDbContext } from "@/tests/db-helpers";

let ip = 0;
function chat(messages: unknown): Promise<Response> {
  ip += 1;
  return POST(
    new Request("http://localhost/api/chat", {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": `198.51.100.${ip}` },
      body: JSON.stringify({ messages }),
    }),
  );
}
const say = (text: string) => [{ role: "user", parts: [{ type: "text", text }] }];

function user(): DbContext {
  const ctx = makeTestDbContext({ userId: "alice" });
  ctx.appSqlite
    .prepare(
      "INSERT INTO user (id, name, email, email_verified, created_at, updated_at) VALUES ('alice','A','a@example.com',1,0,0)",
    )
    .run();
  return ctx;
}

beforeEach(() => {
  state.ctx = null;
  state.summaries = 0;
  state.demoTurns = 0;
});

describe("chat limits", () => {
  it("a signed-in user keeps their daily limit whatever demo cookie lingers", async () => {
    const ctx = user();
    state.ctx = ctx;
    runWithDbContext(ctx, () => recordUsage("alice", 10_000_000, 0));
    const res = await chat(say("hello"));
    expect(res.headers.get("x-daily-limit")).toBe("reached");
    expect(await res.text()).toContain("today's usage limit");
    expect(state.summaries, "no model call before the limit").toBe(0);
  });

  it("a demo session stops at its turns", async () => {
    state.demoTurns = DEMO_CHAT_TURN_CAP;
    state.ctx = makeTestDbContext({ isDemo: true, sessionId: "demo" });
    expect(await (await chat(say("hello"))).text()).toContain("demo chat turns");
  });

  it("a wall of text is refused instead of sent", async () => {
    state.ctx = user();
    const res = await chat(say("x".repeat(300_000)));
    expect(await res.text()).toContain("too much text");
  });

  it("a body that isn't a list of messages is a 400", async () => {
    state.ctx = user();
    for (const bad of [[], "x", [1], [null], undefined]) expect((await chat(bad)).status).toBe(400);
  });
});
