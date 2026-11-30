// The model-portfolio edit route type-checks its body: malformed JSON is a 400
// bad_request, an invalid field a 400 validation_failed, and neither stores
// anything. Only the editable fields pass; ownership and builtIn stay
// server-managed.

import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/api/with-db", () => ({
  withDb: <T>(fn: () => T | Promise<T>) => fn(),
}));

import { PATCH } from "@/app/api/models/[id]/route";
import { getDb, runWithUserScope } from "@/lib/db/context";
import { createModelPortfolio, getModelPortfolio } from "@/lib/db/queries/models";
import { user } from "@/lib/db/schema";
import { withFreshContext } from "@/tests/db-helpers";

function seedUser(id: string): void {
  const now = new Date();
  getDb()
    .insert(user)
    .values({
      id,
      name: id,
      email: `${id}@example.test`,
      emailVerified: true,
      createdAt: now,
      updatedAt: now,
    })
    .run();
}

function patch(body: unknown, id = "m-alice"): Promise<Response> {
  return PATCH(
    new Request(`http://localhost/api/models/${id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
    { params: Promise.resolve({ id }) },
  );
}

const ALLOCATION = [
  { label: "Global equity", pct: 60, color: "#3b82f6" },
  { label: "Bonds", pct: 40, ticker: "EXAMPLE-FUND-A", color: "#10b981" },
];

/** Run `fn` signed in as alice, who owns model `m-alice`, in a fresh DB. */
async function asAlice(fn: () => Promise<void>) {
  await withFreshContext(async () => {
    seedUser("alice");
    seedUser("bob");
    await runWithUserScope("alice", async () => {
      createModelPortfolio({
        id: "m-alice",
        name: "Mine",
        allocation: ALLOCATION,
        builtIn: false,
      });
      await fn();
    });
  });
}

describe("PATCH /api/models/[id]", () => {
  it("updates the editable fields and ignores owner, builtIn and unknown keys", async () => {
    await asAlice(async () => {
      const res = await patch({
        name: "Renamed",
        tagline: null,
        allocation: [{ label: "All equity", pct: 100, color: "#3b82f6" }],
        ter: 0.25,
        pros: ["Cheap"],
        userId: "bob",
        builtIn: true,
        id: "m-other",
        extra: "x",
      });
      expect(res.status).toBe(200);
      expect(getModelPortfolio("m-alice")).toMatchObject({
        name: "Renamed",
        tagline: null,
        allocation: [{ label: "All equity", pct: 100, color: "#3b82f6" }],
        ter: 0.25,
        pros: ["Cheap"],
        userId: "alice",
        builtIn: false,
      });
    });
  });

  it("answers malformed JSON with 400 bad_request", async () => {
    await asAlice(async () => {
      const res = await patch("{not json");
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "bad_request" });
      expect(getModelPortfolio("m-alice")?.name).toBe("Mine");
    });
  });

  it.each([
    ["a null name", { name: null }],
    ["an empty name", { name: "  " }],
    ["a null allocation", { allocation: null }],
    ["an allocation that isn't a list", { allocation: "60/40" }],
    ["a slice without a share", { allocation: [{ label: "Equity", color: "#000" }] }],
    ["a share over 100", { allocation: [{ label: "Equity", pct: 150, color: "#000" }] }],
    ["a non-numeric fee", { ter: "cheap" }],
    ["pros that aren't text", { pros: [1, 2] }],
  ])("refuses %s with 400 validation_failed and stores nothing", async (_label, body) => {
    await asAlice(async () => {
      const res = await patch(body);
      expect(res.status).toBe(400);
      expect((await res.json()).error).toBe("validation_failed");
      expect(getModelPortfolio("m-alice")).toMatchObject({
        name: "Mine",
        allocation: ALLOCATION,
        ter: null,
        pros: null,
      });
    });
  });

  it("returns 404 for a model the caller doesn't own", async () => {
    await withFreshContext(async () => {
      seedUser("alice");
      seedUser("bob");
      await runWithUserScope("bob", async () => {
        createModelPortfolio({ id: "m-bob", name: "Bob's", allocation: ALLOCATION });
      });
      await runWithUserScope("alice", async () => {
        const res = await patch({ name: "Taken" }, "m-bob");
        expect(res.status).toBe(404);
      });
      await runWithUserScope("bob", async () => {
        expect(getModelPortfolio("m-bob")?.name).toBe("Bob's");
      });
    });
  });
});
