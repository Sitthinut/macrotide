// A user can have only a few AI requests running at once, so requests sent together
// can't all pass the daily limit before any is counted. Every outcome gives the
// place back.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DbContext } from "@/lib/db/context";

const state = vi.hoisted(() => ({
  ctx: null as unknown,
  model: null as unknown,
  read: async () => {},
}));

vi.mock("@/lib/api/with-db", async () => {
  const { runWithDbContext } = await import("@/lib/db/context");
  return {
    withDb: async <T>(fn: (ctx: DbContext) => T | Promise<T>) => {
      const ctx = state.ctx as DbContext;
      return runWithDbContext(ctx, () => fn(ctx));
    },
  };
});
vi.mock("@/lib/ai/provider", async (original) => ({
  ...(await original<typeof import("@/lib/ai/provider")>()),
  resolveTierProvider: () => ({ ready: Boolean(state.model), model: state.model, label: "test" }),
}));
vi.mock("@/lib/portfolio/ocr", async (original) => ({
  ...(await original<typeof import("@/lib/portfolio/ocr")>()),
  classifyImportImage: async () => {
    await state.read();
    return { docType: "transactions", confidence: "high", asOf: null };
  },
  extractTransactionRows: async () => [],
}));

import { POST as chatPost } from "@/app/api/chat/route";
import { POST as importImage } from "@/app/api/import/image/route";
import { startAiWork } from "@/lib/ai/in-flight";
import { makeTestDbContext } from "@/tests/db-helpers";
import { gate, replyAfter } from "@/tests/reply-model";

const BUSY = "still working on your other requests";
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);

const chat = (messages: unknown = [{ role: "user", content: "How are my fees?" }]) =>
  chatPost(
    new Request("http://localhost/api/chat", {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.80" },
      body: JSON.stringify({ messages }),
    }),
  );
function upload(): Promise<Response> {
  const fd = new FormData();
  fd.append("image", new File([new Uint8Array(PNG)], "a.png", { type: "image/png" }));
  return importImage(
    new Request("http://localhost/api/import/image", {
      method: "POST",
      body: fd,
      headers: { "cf-connecting-ip": "203.0.113.80" },
    }),
  ) as Promise<Response>;
}

function user(id: string): DbContext {
  const ctx = makeTestDbContext({ userId: id });
  ctx.appSqlite
    .prepare(
      "INSERT INTO user (id, name, email, email_verified, created_at, updated_at) VALUES (?, 'A', ?, 1, 0, 0)",
    )
    .run(id, `${id}@example.com`);
  return ctx;
}

/** How many places this user has left. */
function free(userId: string): number {
  const taken: (() => void)[] = [];
  for (;;) {
    const release = startAiWork(userId, "turn");
    if (!release) break;
    taken.push(release);
  }
  for (const release of taken) release();
  return taken.length;
}

const clearLimits = () =>
  (globalThis as { __macrotideRateBuckets?: Map<string, unknown> }).__macrotideRateBuckets?.clear();

beforeEach(() => {
  clearLimits();
  vi.stubEnv("OPENROUTER_API_KEY", "test-key");
  state.ctx = user("alice");
  state.model = replyAfter();
  state.read = async () => {};
});
afterEach(() => {
  expect(free("alice"), "every place is given back").toBe(3);
  vi.unstubAllEnvs();
});

describe("AI requests running at once", () => {
  it("stops a user's fourth, and nobody else's", async () => {
    const { promise, open } = gate();
    state.model = replyAfter(promise);
    state.read = () => promise;
    const replies = await Promise.all([chat(), chat()]);
    const reading = upload();
    await vi.waitFor(() => expect(free("alice")).toBe(0));

    expect(await (await chat()).text()).toContain(BUSY);
    const refused = await upload();
    expect(refused.status).toBe(429);
    expect((await refused.json()).error).toBe("ai_busy");

    state.ctx = user("bob");
    const bob = await chat();
    state.ctx = user("alice");

    open();
    expect((await reading).status).toBe(200);
    for (const res of [...replies, bob]) expect(await res.text()).toContain("Your fees are low.");
    expect(await (await chat()).text()).toContain("Your fees are low.");
  });

  it("gives the place back when a request is refused or fails", async () => {
    expect((await chat([])).status).toBe(400);
    state.model = null;
    expect(await (await chat()).text()).toContain("isn't configured");
    state.model = replyAfter(Promise.reject(new Error("provider down")));
    await (await chat()).text();
    state.read = async () => {
      throw new Error("provider down");
    };
    await expect(upload()).rejects.toThrow();
  });

  it("holds the place until the model is done when the reader leaves", async () => {
    const { promise, open } = gate();
    state.model = replyAfter(promise);
    const res = await chat();
    await res.body?.cancel();
    expect(free("alice")).toBe(2);
    open();
    await vi.waitFor(() => expect(free("alice")).toBe(3));
  });

  it("forgets a call that never ended", () => {
    vi.useFakeTimers();
    try {
      for (let i = 0; i < 3; i++) startAiWork("carol", "turn");
      expect(startAiWork("carol", "turn")).toBeNull();
      expect(startAiWork("carol", "background"), "its own count").not.toBeNull();
      vi.advanceTimersByTime(11 * 60_000);
      expect(startAiWork("carol", "turn")).not.toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("the per-minute AI limits", () => {
  it("count each signed-in user apart behind one address", async () => {
    for (let i = 0; i < 20; i++) await (await chat()).text();
    expect((await chat()).status).toBe(429);
    state.ctx = user("bob");
    expect((await chat()).status).toBe(200);
  });
});

describe("the model calls all screenshots share", () => {
  it("are left for others when one user reads a great many", async () => {
    const limits = globalThis as { __macrotideRateBuckets?: Map<string, unknown> };
    // A new minute before every read: only the limits that outlast it are left.
    const read = async () => {
      for (const scope of [
        "import-image:user:alice",
        "import-image:user:bob",
        "ocr-global:__all__",
      ])
        limits.__macrotideRateBuckets?.delete(scope);
      return upload();
    };
    for (let i = 0; i < 60; i++) expect((await read()).status, String(i)).toBe(200);
    const refused = await read();
    expect(refused.status).toBe(429);
    expect((await refused.json()).message).toContain("Too many screenshots");
    state.ctx = user("bob");
    expect((await read()).status).toBe(200);
  });
});
