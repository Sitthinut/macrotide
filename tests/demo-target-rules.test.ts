// A target made of rules in the demo: made, sorted and read in the visitor's own session, and
// never written to the owner's database.
import { expect, it, vi } from "vitest";

const jar = vi.hoisted(() => ({ value: undefined as string | undefined }));
vi.mock("next/headers", () => ({
  headers: async () => new Headers(),
  cookies: async () => ({ get: () => (jar.value ? { value: jar.value } : undefined) }),
}));
// The real session loads its sample data with a `require` only the built app resolves.
vi.mock("@/lib/db/demo", async (original) => {
  const real = await original<typeof import("@/lib/db/demo")>();
  const { makeTestDbContext } = await import("@/tests/db-helpers");
  const { appDb: db, appSqlite: sqlite } = makeTestDbContext();
  return { ...real, getDemoSession: () => ({ db, sqlite }) };
});

import { PATCH } from "@/app/api/models/[id]/route";
import { GET, POST } from "@/app/api/models/route";
import { appSqlite } from "@/lib/db/client";

const json = (method: string, body: unknown) =>
  new Request("http://localhost/api/models", { method, body: JSON.stringify(body) });

it("keeps a visitor's rules and sorting in their own session", async () => {
  jar.value = "demo-rules";
  const made = await (
    await POST(
      json("POST", {
        name: "Demo rules",
        rules: { parts: [{ name: "Core", maxHolding: 10, groups: [{ name: "Core" }] }] },
      }),
    )
  ).json();
  const groupId = made.rules.parts[0].groups[0].id;
  const sort = [{ place: { fund: { code: "EXAMPLE-FUND-A" }, groupId } }];
  const res = await PATCH(json("PATCH", { sort }), { params: Promise.resolve({ id: made.id }) });
  expect(res.status).toBe(200);
  const list = (await (await GET()).json()) as { id: string; rules: typeof made.rules }[];
  const mine = list.find((m) => m.id === made.id);
  expect(mine?.rules.parts[0].groups[0].funds).toMatchObject([{ code: "EXAMPLE-FUND-A" }]);
  const owner = appSqlite.prepare("SELECT count(*) AS n FROM model_portfolios WHERE id = ?");
  expect(owner.get(made.id)).toEqual({ n: 0 });
});
