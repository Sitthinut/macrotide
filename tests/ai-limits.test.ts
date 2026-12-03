// Who may run a paid model call, and that every one counts: the screenshot
// import, chat titles, and the summaries and notes around a chat.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DbContext } from "@/lib/db/context";

const state = vi.hoisted(() => ({
  ctx: null as unknown,
  modelCalls: 0,
  timeouts: [] as unknown[],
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
vi.mock("ai", async (original) => ({
  ...(await original<typeof import("ai")>()),
  generateText: async ({ timeout }: { timeout?: number }) => {
    state.modelCalls += 1;
    state.timeouts.push(timeout);
    return {
      text: "A short title",
      usage: { inputTokens: 700, outputTokens: 300 },
      response: { modelId: "google/gemini-2.5-flash-lite" },
    };
  },
}));

import { POST as titleThread } from "@/app/api/chat/threads/[id]/title/route";
import { POST as importImage } from "@/app/api/import/image/route";
import { HELPER_TIMEOUT_MS, startAiWork } from "@/lib/ai/in-flight";
import { compressContext } from "@/lib/ai/summarize";
import { runWithDbContext } from "@/lib/db/context";
import { appendMessage, createThread, getThread } from "@/lib/db/queries/chat";
import { getTodayUsage, recordUsage } from "@/lib/db/queries/usage";
import { makeTestDbContext } from "@/tests/db-helpers";

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);

function user(): DbContext {
  const ctx = makeTestDbContext({ userId: "alice" });
  ctx.appSqlite
    .prepare(
      "INSERT INTO user (id, name, email, email_verified, created_at, updated_at) VALUES ('alice','A','a@example.com',1,0,0)",
    )
    .run();
  return ctx;
}

/** An upload whose body must not be touched unless the test says so. */
function upload(ip: string, onRead?: () => void): Request {
  const fd = new FormData();
  fd.append("image", new File([new Uint8Array(PNG)], "a.png", { type: "image/png" }));
  const req = new Request("http://localhost/api/import/image", {
    method: "POST",
    body: fd,
    headers: { "cf-connecting-ip": ip },
  });
  if (onRead) {
    const body = req.body;
    Object.defineProperty(req, "body", {
      get() {
        onRead();
        return body;
      },
    });
  }
  return req;
}

beforeEach(() => {
  state.ctx = null;
  state.modelCalls = 0;
  state.timeouts = [];
  vi.stubEnv("OPENROUTER_API_KEY", "test-key");
});
afterEach(() => vi.unstubAllEnvs());

describe("screenshot import", () => {
  it("refuses an anonymous caller before reading the upload", async () => {
    let read = false;
    const res = await importImage(
      upload("203.0.113.1", () => {
        read = true;
      }),
    );
    expect(res.status).toBe(401);
    expect(read).toBe(false);
  });

  it("isn't part of the demo", async () => {
    state.ctx = makeTestDbContext({ isDemo: true, sessionId: "demo" });
    const res = await importImage(upload("203.0.113.2"));
    expect(res.status).toBe(403);
    expect((await res.json()).error).toBe("not_in_demo");
    expect(state.modelCalls).toBe(0);
  });

  it("stops at the day's limit", async () => {
    const ctx = user();
    state.ctx = ctx;
    runWithDbContext(ctx, () => recordUsage("alice", 10_000_000, 0));
    const res = await importImage(upload("203.0.113.3"));
    expect(res.status).toBe(429);
    expect(res.headers.get("x-daily-limit")).toBe("reached");
    expect(state.modelCalls).toBe(0);
  });

  it("refuses an upload past the cap without trusting its declared size", async () => {
    state.ctx = user();
    const chunk = new Uint8Array(1024 * 1024);
    let sent = 0;
    const body = new ReadableStream({
      pull(c) {
        sent += 1;
        if (sent > 50) c.close();
        else c.enqueue(chunk);
      },
    });
    const res = await importImage(
      new Request("http://localhost/api/import/image", {
        method: "POST",
        body,
        headers: {
          "cf-connecting-ip": "203.0.113.4",
          "content-type": "multipart/form-data; boundary=x",
        },
        duplex: "half",
      } as RequestInit),
    );
    expect(res.status).toBe(400);
    expect(sent).toBeLessThan(10);
  });
});

describe("the calls around a chat", () => {
  const params = (id: string) => ({ params: Promise.resolve({ id }) });
  function thread(ctx: DbContext): string {
    return runWithDbContext(ctx, (): string => {
      const t = createThread({ title: null });
      appendMessage({ threadId: t.id, role: "user", content: "How are my fees?" });
      appendMessage({ threadId: t.id, role: "assistant", content: "They are low." });
      return t.id;
    }) as string;
  }

  it("counts a title against the user's day", async () => {
    const ctx = user();
    state.ctx = ctx;
    const id = thread(ctx);
    await titleThread(new Request("http://localhost"), params(id));
    expect(runWithDbContext(ctx, () => getThread(id)?.title)).toBe("A short title");
    expect(state.timeouts).toEqual([HELPER_TIMEOUT_MS]);
    expect(runWithDbContext(ctx, () => getTodayUsage("alice").total)).toBe(1000);
  });

  it("titles without a model once the day's limit is reached", async () => {
    const ctx = user();
    state.ctx = ctx;
    const id = thread(ctx);
    runWithDbContext(ctx, () => recordUsage("alice", 10_000_000, 0));
    await titleThread(new Request("http://localhost"), params(id));
    expect(state.modelCalls).toBe(0);
    expect(runWithDbContext(ctx, () => getThread(id)?.title)).toBe("How are my fees");
  });

  it("titles without a model while the user has enough running", async () => {
    const ctx = user();
    state.ctx = ctx;
    const places = [1, 2, 3].map(() => startAiWork("alice", "background"));
    const id = thread(ctx);
    await titleThread(new Request("http://localhost"), params(id));
    expect(state.modelCalls).toBe(0);
    for (const release of places) release?.();
    const next = thread(ctx);
    await titleThread(new Request("http://localhost"), params(next));
    expect(state.modelCalls).toBe(1);
  });

  it("counts the summary of a long chat", async () => {
    const ctx = user();
    const long = Array.from({ length: 20 }, (_, i) => ({
      role: i % 2 ? ("assistant" as const) : ("user" as const),
      content: "x".repeat(8000),
    }));
    const out = await runWithDbContext(ctx, () => compressContext(long));
    expect(out.compressed).toBe(true);
    expect(state.timeouts).toEqual([HELPER_TIMEOUT_MS]);
    expect(runWithDbContext(ctx, () => getTodayUsage("alice").total)).toBe(1000);
  });
});
