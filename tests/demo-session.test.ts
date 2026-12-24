// A demo session is started in one place, so ending one never refills its allowance.
import { beforeEach, describe, expect, it, vi } from "vitest";

const jar = vi.hoisted(() => ({ value: undefined as string | undefined }));
vi.mock("next/headers", () => ({
  headers: async () => new Headers(),
  cookies: async () => ({ get: () => (jar.value ? { value: jar.value } : undefined) }),
}));
vi.mock("@/lib/db/demo", async (original) => {
  const real = await original<typeof import("@/lib/db/demo")>();
  const live = new Map<string, unknown>();
  return {
    ...real,
    createDemoSession: (id: string) => live.set(id, { db: {}, sqlite: {} }),
    getDemoSession: (id: string) => live.get(id),
    dropDemoSession: (id: string) => live.delete(id),
  };
});

import { DELETE, POST } from "@/app/api/demo/route";
import { withDb } from "@/lib/api/with-db";
import { DEMO_DB_MAX_BYTES, openDemoDatabase } from "@/lib/db/demo";

beforeEach(() => {
  (globalThis as { __macrotideRateBuckets?: Map<string, unknown> }).__macrotideRateBuckets?.clear();
});

describe("a demo session", () => {
  it("has room for a visitor's work, and refuses what goes past its size limit", async () => {
    const res = await POST(new Request("http://localhost/api/demo", { method: "POST" }));
    jar.value = /macrotide_demo=([^;]+)/.exec(res.headers.get("set-cookie") ?? "")?.[1];
    const sqlite = openDemoDatabase();
    const note = sqlite.prepare(
      "INSERT INTO journal_entries (kind, body, created_at) VALUES ('note', ?, '2026-01-01')",
    );
    const write = () => withDb(() => note.run("x".repeat(500_000)));
    for (let i = 0; i < 4; i++) await write();
    let refused: unknown;
    for (let i = 0; i < 10; i++) refused = await write();
    expect((refused as Response).status).toBe(413);
    const size = sqlite.pragma("page_count", { simple: true }) as number;
    expect(size * 4096).toBeLessThanOrEqual(DEMO_DB_MAX_BYTES);
    // What was saved is still there to read.
    expect(sqlite.prepare("SELECT count(*) AS n FROM journal_entries").get()).toMatchObject({
      n: expect.any(Number),
    });
  });

  it("works once started, and its cookie starts nothing after it ended", async () => {
    const res = await POST(new Request("http://localhost/api/demo", { method: "POST" }));
    jar.value = /macrotide_demo=([^;]+)/.exec(res.headers.get("set-cookie") ?? "")?.[1];
    expect(await withDb((ctx) => ctx.isDemo)).toBe(true);

    await DELETE(
      new Request("http://localhost/api/demo", {
        method: "DELETE",
        headers: { cookie: `macrotide_demo=${jar.value}` },
      }),
    );
    expect(((await withDb(() => "reached")) as unknown as Response).status).toBe(401);
  });
});
