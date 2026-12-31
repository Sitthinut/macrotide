// A user can have only a few AI requests running at once, so requests sent together
// can't all pass the daily limit before any is counted. Every outcome gives the
// place back.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DbContext } from "@/lib/db/context";

const state = vi.hoisted(() => ({
  ctx: null as unknown,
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
vi.mock("@/lib/portfolio/ocr", async (original) => ({
  ...(await original<typeof import("@/lib/portfolio/ocr")>()),
  classifyImportImage: async () => {
    await state.read();
    return { docType: "transactions", confidence: "high", asOf: null };
  },
  extractTransactionRows: async () => [],
}));

import { POST as importImage } from "@/app/api/import/image/route";
import { HELPER_TIMEOUT_MS, startAiWork } from "@/lib/ai/in-flight";
import { makeTestDbContext } from "@/tests/db-helpers";

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);

/** A promise and the call that settles it. */
function gate(): { promise: Promise<void>; open: () => void } {
  let open = () => {};
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, open };
}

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
    const release = startAiWork(userId);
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
  state.read = async () => {};
});
afterEach(() => {
  expect(free("alice"), "every place is given back").toBe(3);
  vi.unstubAllEnvs();
});

describe("AI requests running at once", () => {
  it("stops a user's fourth, and nobody else's", async () => {
    const { promise, open } = gate();
    state.read = () => promise;
    const reading = [upload(), upload(), upload()];
    await vi.waitFor(() => expect(free("alice")).toBe(0));

    const refused = await upload();
    expect(refused.status).toBe(429);
    expect((await refused.json()).error).toBe("ai_busy");

    state.ctx = user("bob");
    const bob = upload();
    await vi.waitFor(() => expect(free("bob")).toBe(2));
    state.ctx = user("alice");

    open();
    for (const res of await Promise.all([...reading, bob])) expect(res.status).toBe(200);
    expect((await upload()).status).toBe(200);
  });

  it("gives the place back when a request fails", async () => {
    state.read = async () => {
      throw new Error("provider down");
    };
    await expect(upload()).rejects.toThrow();
  });

  it("forgets a call that never ended", () => {
    vi.useFakeTimers();
    try {
      for (let i = 0; i < 3; i++) startAiWork("carol");
      expect(startAiWork("carol")).toBeNull();
      vi.advanceTimersByTime(11 * 60_000);
      expect(startAiWork("carol")).not.toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("a call that never answers", () => {
  it("is given up on well before its place is", () => {
    vi.useFakeTimers();
    try {
      for (let i = 0; i < 3; i++) startAiWork("dave");
      // A picture read twice by each of two models.
      vi.advanceTimersByTime(4 * HELPER_TIMEOUT_MS + 60_000);
      expect(startAiWork("dave")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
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
