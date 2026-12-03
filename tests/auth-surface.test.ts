// What the auth server accepts from a caller who skips the app's own pages.

import { randomBytes, randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { GET, POST } from "@/app/api/auth/[...all]/route";
import { baseURL } from "@/lib/auth/base-url";
import { appDb } from "@/lib/db/client";
import { user } from "@/lib/db/schema";

const post = (path: string, body: unknown, ip = "203.0.113.50") =>
  POST(
    new Request(`${baseURL()}/api/auth${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: baseURL(), "cf-connecting-ip": ip },
      body: JSON.stringify(body),
    }),
  );
const signUp = (email: string) =>
  post("/sign-up/email", { email, name: "Someone", password: randomBytes(24).toString("hex") });

beforeEach(() => {
  (globalThis as { __macrotideRateBuckets?: Map<string, unknown> }).__macrotideRateBuckets?.clear();
});

describe("signing up", () => {
  it("takes no address but the placeholder the login page mints", async () => {
    const before = appDb.select().from(user).all().length;
    for (const email of [
      "victim@example.com",
      "owner@passkey.invalid",
      `${randomUUID()}@passkey.invalid.example.com`,
      `x${randomUUID()}@passkey.invalid`,
    ]) {
      const res = await signUp(email);
      expect(res.status, email).toBe(403);
      expect(res.headers.get("set-cookie"), email).toBeNull();
    }
    expect(appDb.select().from(user).all()).toHaveLength(before);
  });

  it("still creates a passkey account, and says so in the security log", async () => {
    const out = vi.spyOn(console, "log").mockImplementation(() => {});
    const res = await signUp(`${randomUUID()}@passkey.invalid`);
    const logged = out.mock.calls.map((c) => String(c[0]));
    out.mockRestore();
    expect(res.status).toBe(200);
    const line = logged.map((l) => JSON.parse(l)).find((l) => l.event === "account_created");
    expect(line).toMatchObject({ log: "security", outcome: "ok" });
    expect(logged.join()).not.toContain("passkey.invalid");
  });
});

describe("endpoints the app never uses", () => {
  it("are gone", async () => {
    for (const path of [
      "/sign-in/email",
      "/change-password",
      "/verify-password",
      "/get-access-token",
      "/refresh-token",
      "/token",
      "/oauth2/delete-consent",
      "/oauth2/update-consent",
      "/oauth2/public-client-prelogin",
      "/oauth2/end-session/confirm",
    ]) {
      expect((await post(path, {})).status, path).toBe(404);
    }
  });
});

describe("connecting an app", () => {
  it("is limited per address before anyone has signed in", async () => {
    const start = () =>
      GET(
        new Request(`${baseURL()}/api/auth/oauth2/authorize?client_id=nope`, {
          headers: { "cf-connecting-ip": "203.0.113.51" },
        }),
      );
    let last = 0;
    for (let i = 0; i < 16; i++) last = (await start()).status;
    expect(last).toBe(429);
  });
});
