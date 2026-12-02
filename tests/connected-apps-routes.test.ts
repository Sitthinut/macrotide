// The Account → Connected apps routes: owner accounts only, and each user can
// see and revoke only their own apps and keys.
import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { POST as undo } from "@/app/api/connected-apps/changes/[id]/undo/route";
import { GET as listChangesRoute } from "@/app/api/connected-apps/changes/route";
import { DELETE as deleteKey } from "@/app/api/connected-apps/keys/[id]/route";
import { POST as createKey } from "@/app/api/connected-apps/keys/route";
import { DELETE as disconnect, GET as list } from "@/app/api/connected-apps/route";
import { mcpResource } from "@/lib/auth/base-url";
import { appDb, appSqlite, marketDb, marketSqlite } from "@/lib/db/client";
import type { DbContext } from "@/lib/db/context";
import { mcpChange, oauthClient, oauthConsent, user as userTable } from "@/lib/db/schema";
import { createAppKey, listAppKeys } from "@/lib/mcp/app-keys";

const h = vi.hoisted(() => ({ ctx: null as DbContext | null }));

vi.mock("@/lib/auth/session", () => ({ hasFreshSession: async () => true }));
vi.mock("@/lib/api/with-db", () => ({
  withDb: async <T>(fn: (c: DbContext) => T | Promise<T>) => {
    const { runWithDbContext } = await import("@/lib/db/context");
    if (!h.ctx) throw new Error("test context not set");
    const c = h.ctx;
    return runWithDbContext(c, () => fn(c));
  },
}));

function actAs(userId: string | null, isDemo = false) {
  h.ctx = { appDb, appSqlite, marketDb, marketSqlite, isDemo, sessionId: "owner", userId };
}

function seedUser(): string {
  const id = `u-${randomUUID()}`;
  const now = new Date();
  appDb
    .insert(userTable)
    .values({
      id,
      name: id,
      email: `${id}@example.invalid`,
      emailVerified: true,
      createdAt: now,
      updatedAt: now,
    })
    .run();
  return id;
}

const CLIENT = "https://client.example/oauth/routes-test.json";

function grant(userId: string) {
  const now = new Date();
  appDb
    .insert(oauthClient)
    .values({
      id: randomUUID(),
      clientId: CLIENT,
      redirectUris: "[]",
      name: "Example",
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoNothing()
    .run();
  appDb
    .insert(oauthConsent)
    .values({
      id: randomUUID(),
      clientId: CLIENT,
      userId,
      scopes: '["macrotide:read"]',
      createdAt: now,
      updatedAt: now,
    })
    .run();
}

const json = (body: unknown) =>
  new Request("http://localhost/api/connected-apps", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

let alice: string;
let bob: string;

beforeEach(() => {
  alice = seedUser();
  bob = seedUser();
  grant(alice);
  grant(bob);
});

describe("who may use the routes", () => {
  it.each([
    ["a demo session", null, true],
    ["single-owner dev mode", null, false],
  ])("refuses %s with 403", async (_label, userId, isDemo) => {
    actAs(userId, isDemo);
    expect((await list()).status).toBe(403);
    expect((await createKey(json({ name: "x" }))).status).toBe(403);
    expect(
      (
        await undo(new Request("http://localhost", { method: "POST" }), {
          params: Promise.resolve({ id: "c1" }),
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await disconnect(
          new Request("http://localhost", {
            method: "DELETE",
            body: JSON.stringify({ clientId: CLIENT }),
          }),
        )
      ).status,
    ).toBe(403);
  });
});

describe("connected apps", () => {
  it("lists only the caller's grants", async () => {
    actAs(alice);
    const body = (await (await list()).json()) as { apps: { clientId: string }[] };
    expect(body.apps).toHaveLength(1);
    expect(body.apps[0].clientId).toBe(CLIENT);
  });

  it("disconnects the caller's app without touching another user's grant", async () => {
    actAs(alice);
    const del = () =>
      disconnect(
        new Request("http://localhost", {
          method: "DELETE",
          body: JSON.stringify({ clientId: CLIENT }),
        }),
      );
    expect((await del()).status).toBe(200);
    expect((await del()).status).toBe(404);
    actAs(bob);
    const body = (await (await list()).json()) as { apps: unknown[] };
    expect(body.apps).toHaveLength(1);
  });
});

describe("changes route", () => {
  function seedChanges(userId: string, n: number, clientId = "key:k1", label = "API key: One") {
    const base = Date.now() - n * 60_000;
    for (let i = 0; i < n; i++) {
      appDb
        .insert(mcpChange)
        .values({
          id: randomUUID(),
          userId,
          clientId,
          clientLabel: label,
          tool: "add_journal_entry",
          summary: `change ${i}`,
          undo: { kind: "journal", entry: { id: i } },
          createdAt: new Date(base + i * 60_000),
          undoneAt: null,
        })
        .run();
    }
  }
  const get = (qs = "") =>
    listChangesRoute(new Request(`http://localhost/api/connected-apps/changes${qs}`));

  it("pages newest first, 50 at a time, with the apps for the filter", async () => {
    seedChanges(alice, 52);
    seedChanges(alice, 3, "key:k2", "API key: Two");
    seedChanges(bob, 4);
    actAs(alice);
    const first = (await (await get()).json()) as {
      changes: { summary: string; clientId: string }[];
      nextBefore: string | null;
      clients: { clientId: string }[];
    };
    expect(first.changes).toHaveLength(50);
    expect(first.nextBefore).toBeTruthy();
    expect(first.clients.map((c) => c.clientId).sort()).toEqual(["key:k1", "key:k2"]);
    const second = (await (
      await get(`?before=${encodeURIComponent(first.nextBefore ?? "")}`)
    ).json()) as {
      changes: unknown[];
      nextBefore: string | null;
    };
    expect(second.changes).toHaveLength(5);
    expect(second.nextBefore).toBeNull();
    const onlyTwo = (await (await get("?client=key%3Ak2")).json()) as {
      changes: { clientId: string }[];
    };
    expect(onlyTwo.changes).toHaveLength(3);
    expect(onlyTwo.changes.every((c) => c.clientId === "key:k2")).toBe(true);
  });

  it("doesn't skip changes that share a millisecond at a page boundary", async () => {
    const at = new Date();
    for (let i = 0; i < 53; i++) {
      appDb
        .insert(mcpChange)
        .values({
          id: randomUUID(),
          userId: alice,
          clientId: "key:same",
          clientLabel: "API key: Same",
          tool: "add_journal_entry",
          summary: `same ${i}`,
          undo: { kind: "journal", entry: { id: i } },
          createdAt: at,
          undoneAt: null,
        })
        .run();
    }
    actAs(alice);
    const first = (await (await get()).json()) as { changes: { id: string }[]; nextBefore: string };
    const second = (await (
      await get(`?before=${encodeURIComponent(first.nextBefore)}`)
    ).json()) as {
      changes: { id: string }[];
    };
    const ids = new Set([...first.changes, ...second.changes].map((c) => c.id));
    expect(ids.size).toBe(53);
  });

  it("gives the canonical connector address", async () => {
    actAs(alice);
    const body = (await (await list()).json()) as { address: string };
    expect(body.address).toBe(mcpResource());
  });

  it("shows the latest three on the Connected apps summary", async () => {
    seedChanges(alice, 5);
    actAs(alice);
    const body = (await (await list()).json()) as { recentChanges: unknown[] };
    expect(body.recentChanges).toHaveLength(3);
  });

  it("refuses a demo session", async () => {
    actAs(null, true);
    expect((await get()).status).toBe(403);
  });
});

describe("undo route", () => {
  it("answers 404 for a change that isn't the caller's", async () => {
    actAs(alice);
    const res = await undo(new Request("http://localhost", { method: "POST" }), {
      params: Promise.resolve({ id: "not-a-change" }),
    });
    expect(res.status).toBe(404);
  });
});

describe("API keys", () => {
  it("creates a key, returns it once and lists it without the secret", async () => {
    actAs(alice);
    const res = await createKey(json({ name: "Server agent", expiresInDays: 30 }));
    expect(res.status).toBe(201);
    const { key } = (await res.json()) as { key: string };
    expect(key.startsWith("mtk_")).toBe(true);
    const listed = JSON.stringify(await (await list()).json());
    expect(listed).toContain("Server agent");
    expect(listed).not.toContain(key);
  });

  it("rejects a key with no name", async () => {
    actAs(alice);
    expect((await createKey(json({ name: "  " }))).status).toBe(400);
  });

  it("caps live keys per user", async () => {
    for (let i = 0; i < 20; i++) createAppKey({ userId: alice, name: `k${i}` });
    actAs(alice);
    expect((await createKey(json({ name: "one too many" }))).status).toBe(409);
  });

  it("lets a user revoke only their own key", async () => {
    const { summary } = createAppKey({ userId: alice, name: "Alice's" });
    const params = { params: Promise.resolve({ id: summary.id }) };
    actAs(bob);
    expect((await deleteKey(new Request("http://localhost"), params)).status).toBe(404);
    expect(listAppKeys(alice)).toHaveLength(1);
    actAs(alice);
    expect((await deleteKey(new Request("http://localhost"), params)).status).toBe(200);
    expect(listAppKeys(alice)).toHaveLength(0);
  });
});
