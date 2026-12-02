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

beforeEach(() => {
  (globalThis as { __macrotideRateBuckets?: Map<string, unknown> }).__macrotideRateBuckets?.clear();
});

describe("a demo session", () => {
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
