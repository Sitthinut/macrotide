// Who may run a paid model call, and that every one counts: the screenshot import.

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
      text: '{"docType":"holdings","confidence":"high","asOf":"2024-01-05"}',
      usage: { inputTokens: 700, outputTokens: 300 },
      response: { modelId: "google/gemini-2.5-flash-lite" },
    };
  },
}));

import { POST as importImage } from "@/app/api/import/image/route";
import { HELPER_TIMEOUT_MS } from "@/lib/ai/in-flight";
import { runWithDbContext } from "@/lib/db/context";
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

  it("gives each model call a deadline and counts it against the user's day", async () => {
    const ctx = user();
    state.ctx = ctx;
    await importImage(upload("203.0.113.5"));
    // One call to tell what the picture is, one to read it.
    expect(state.timeouts).toEqual([HELPER_TIMEOUT_MS, HELPER_TIMEOUT_MS]);
    expect(runWithDbContext(ctx, () => getTodayUsage("alice").total)).toBe(2000);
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
