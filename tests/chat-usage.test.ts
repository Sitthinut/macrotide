// A chat turn counts against the user's day whatever happens to the chat while the
// reply streams, and a reply is kept even when counting it fails.

import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DbContext } from "@/lib/db/context";

const state = vi.hoisted(() => ({
  ctx: null as unknown,
  model: null as unknown,
}));

vi.mock("@/lib/api/with-db", async () => {
  const { runWithDbContext } = await import("@/lib/db/context");
  return {
    withDb: async <T>(fn: (ctx: DbContext) => T | Promise<T>) =>
      runWithDbContext(state.ctx as DbContext, () => fn(state.ctx as DbContext)),
  };
});
vi.mock("@/lib/ai/provider", async (original) => ({
  ...(await original<typeof import("@/lib/ai/provider")>()),
  resolveTierProvider: () => ({ ready: true, model: state.model, label: "test" }),
}));

import { POST } from "@/app/api/chat/route";
import { runWithDbContext } from "@/lib/db/context";
import { listMessages, purgeThread } from "@/lib/db/queries/chat";
import { getTodayUsage } from "@/lib/db/queries/usage";
import { makeTestDbContext } from "@/tests/db-helpers";
import { gate, REPLY_TEXT, replyAfter } from "@/tests/reply-model";

const ask = () =>
  POST(
    new Request("http://localhost/api/chat", {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.70" },
      body: JSON.stringify({ messages: [{ role: "user", content: "How are my fees?" }] }),
    }),
  );

let ctx: DbContext;
beforeEach(() => {
  (globalThis as { __macrotideRateBuckets?: Map<string, unknown> }).__macrotideRateBuckets?.clear();
  ctx = makeTestDbContext({ userId: "alice" });
  ctx.appSqlite
    .prepare(
      "INSERT INTO user (id, name, email, email_verified, created_at, updated_at) VALUES ('alice','A','a@example.com',1,0,0)",
    )
    .run();
  state.ctx = ctx;
});

describe("a chat turn", () => {
  it("counts when the chat is deleted while the reply streams", async () => {
    const { promise, open } = gate();
    state.model = replyAfter(promise);
    const res = await ask();
    const id = res.headers.get("x-thread-id") ?? "";
    runWithDbContext(ctx, () => purgeThread(id));
    open();
    await res.text();
    expect(runWithDbContext(ctx, () => getTodayUsage("alice").total)).toBe(1000);
  });

  it("keeps the reply when counting fails", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    ctx.appSqlite.exec(
      "DROP TABLE usage; CREATE VIEW usage AS SELECT 1 AS user_id, 1 AS date, 0 AS input_tokens, 0 AS output_tokens, 0 AS cost_micros",
    );
    state.model = replyAfter();
    const res = await ask();
    await res.text();
    const id = res.headers.get("x-thread-id") ?? "";
    const rows = runWithDbContext(ctx, () => listMessages(id)) as { content: string }[];
    expect(rows.map((m) => m.content)).toEqual(["How are my fees?", REPLY_TEXT]);
    expect(error).toHaveBeenCalled();
    error.mockRestore();
  });
});
