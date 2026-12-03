// The chat route decides who is asking from the DB context alone, so a leftover
// demo cookie changes nothing for a signed-in user, and it checks every limit
// before the first model call.

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DbContext } from "@/lib/db/context";

const state = vi.hoisted(() => ({
  ctx: null as unknown,
  summaries: 0,
  demoTurns: 0,
  model: null as unknown,
}));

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

vi.mock("@/lib/ai/provider", async (original) => ({
  ...(await original<typeof import("@/lib/ai/provider")>()),
  resolveDemoProvider: () => ({ ready: Boolean(state.model), model: state.model, label: "test" }),
}));
vi.mock("@/lib/db/demo", async (original) => ({
  ...(await original<typeof import("@/lib/db/demo")>()),
  getChatTurnsUsed: () => state.demoTurns,
}));

import { POST } from "@/app/api/chat/route";
import { runWithDbContext } from "@/lib/db/context";
import { DEMO_CHAT_TURN_CAP } from "@/lib/db/demo";
import { recordUsage } from "@/lib/db/queries/usage";
import { makeTestDbContext } from "@/tests/db-helpers";
import { replyAfter } from "@/tests/reply-model";

let ip = 0;
/** One message, from a new address unless one is given. */
function chat(messages: unknown, from?: string): Promise<Response> {
  ip += 1;
  return POST(
    new Request("http://localhost/api/chat", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "cf-connecting-ip": from ?? `198.51.${100 + (ip >> 8)}.${ip & 255}`,
      },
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
  (globalThis as { __macrotideRateBuckets?: Map<string, unknown> }).__macrotideRateBuckets?.clear();
  state.model = replyAfter();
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

describe("the turns all demos share", () => {
  const BUSY = "very busy";
  const demo = () => {
    state.ctx = makeTestDbContext({ isDemo: true, sessionId: "demo" });
  };

  it("aren't spent on a message that can't be answered", async () => {
    demo();
    const picture = [
      {
        role: "user",
        parts: [{ type: "file", mediaType: "image/png", url: "data:image/png;base64,AA==" }],
      },
    ];
    for (let i = 0; i < 110; i++) {
      expect(await (await chat(picture)).text()).toContain("isn't available in the demo");
      expect(await (await chat(say("x".repeat(300_000)))).text()).toContain("too much text");
    }
    expect(await (await chat(say("hello"))).text()).toContain("Your fees are low.");
  });

  it("leave most to others when one address takes all it can", async () => {
    demo();
    const limits = globalThis as { __macrotideRateBuckets?: Map<string, unknown> };
    let answered = 0;
    for (let i = 0; i < 60; i++) {
      limits.__macrotideRateBuckets?.delete("chat:203.0.113.9"); // the per-minute limit
      const text = await (await chat(say("hello"), "203.0.113.9")).text();
      if (!text.includes(BUSY)) answered += 1;
    }
    expect(answered).toBe(40);
    for (let i = 0; i < 160; i++) {
      expect(await (await chat(say("hello"))).text(), String(i)).not.toContain(BUSY);
    }
    expect(await (await chat(say("hello"))).text()).toContain(BUSY);
  });
});
