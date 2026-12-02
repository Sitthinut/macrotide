// The actions that give or take away a lasting way into an account need a sign-in
// from the last day, and "Sign out everywhere" ends every way in.

import { randomBytes, randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";

const request = vi.hoisted(() => ({ headers: new Headers() }));
vi.mock("next/headers", () => ({
  headers: async () => request.headers,
  cookies: async () => ({ get: () => undefined }),
}));

import { POST as authPost } from "@/app/api/auth/[...all]/route";
import { POST as createKey } from "@/app/api/connected-apps/keys/route";
import { auth } from "@/lib/auth";
import { baseURL } from "@/lib/auth/base-url";
import { placeholderEmail } from "@/lib/auth/placeholder-email";
import { appDb } from "@/lib/db/client";
import { brokerTokenSettingKey } from "@/lib/db/queries/broker-token";
import { oauthClient, oauthConsent, session as sessionTable, settings } from "@/lib/db/schema";
import { listAppKeys } from "@/lib/mcp/app-keys";
import { listConnectedApps } from "@/lib/mcp/connected-apps";

async function signedIn(hoursAgo: number) {
  const { headers, response } = await auth.api.signUpEmail({
    body: {
      email: placeholderEmail(),
      name: "Tester",
      password: randomBytes(24).toString("base64url"),
    },
    returnHeaders: true,
  });
  const cookie = headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");
  const userId = response.user.id;
  appDb
    .update(sessionTable)
    .set({ createdAt: new Date(Date.now() - hoursAgo * 3_600_000) })
    .where(eq(sessionTable.userId, userId))
    .run();
  request.headers = new Headers({ cookie });
  return { cookie, userId };
}

const call = (cookie: string, path: string, body: unknown) =>
  authPost(
    new Request(`${baseURL()}/api/auth${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: baseURL(), cookie },
      body: JSON.stringify(body),
    }),
  );
const key = () =>
  createKey(
    new Request(`${baseURL()}/api/connected-apps/keys`, {
      method: "POST",
      body: JSON.stringify({ name: "A key", access: "read" }),
    }),
  );

beforeEach(() => {
  (globalThis as { __macrotideRateBuckets?: Map<string, unknown> }).__macrotideRateBuckets?.clear();
});

describe("a sign-in more than a day old", () => {
  it("can't link a provider, remove a passkey, connect an app or create a key", async () => {
    const { cookie, userId } = await signedIn(25);
    for (const [path, body] of [
      ["/link-social", { provider: "google", callbackURL: "/" }],
      ["/passkey/delete-passkey", { id: "x" }],
      ["/oauth2/consent", { accept: true, oauth_query: "x" }],
    ] as const) {
      const res = await call(cookie, path, body);
      expect(res.status, path).toBe(403);
      expect((await res.json()).code, path).toBe("SESSION_NOT_FRESH");
    }
    const res = await key();
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe("SESSION_NOT_FRESH");
    expect(listAppKeys(userId)).toHaveLength(0);
  });

  it("can still turn an app down", async () => {
    const { cookie } = await signedIn(25);
    const res = await call(cookie, "/oauth2/consent", { accept: false, oauth_query: "x" });
    expect((await res.json().catch(() => ({}))).code).not.toBe("SESSION_NOT_FRESH");
  });
});

describe("a recent sign-in", () => {
  it("creates a key and gets past the check", async () => {
    const { cookie, userId } = await signedIn(23);
    expect((await key()).status).toBe(201);
    expect(listAppKeys(userId)).toHaveLength(1);
    const res = await call(cookie, "/passkey/delete-passkey", { id: "x" });
    expect((await res.json().catch(() => ({}))).code).not.toBe("SESSION_NOT_FRESH");
  });
});

describe("sign out everywhere", () => {
  it("ends the user's sessions, apps and keys, and nobody else's", async () => {
    const clientId = `https://client-${randomUUID()}.example/metadata.json`;
    const now = new Date();
    appDb
      .insert(oauthClient)
      .values({ id: randomUUID(), clientId, redirectUris: "[]", createdAt: now, updatedAt: now })
      .run();
    const connect = async () => {
      const who = await signedIn(1);
      expect((await key()).status).toBe(201);
      appDb
        .insert(oauthConsent)
        .values({
          id: randomUUID(),
          clientId,
          userId: who.userId,
          scopes: "[]",
          createdAt: now,
          updatedAt: now,
        })
        .run();
      return who;
    };
    const other = await connect();
    const me = await connect();

    const token = (userId: string) =>
      appDb
        .select()
        .from(settings)
        .where(eq(settings.key, brokerTokenSettingKey(userId)))
        .all();
    for (const { userId } of [me, other]) {
      appDb
        .insert(settings)
        .values({ key: brokerTokenSettingKey(userId), value: "t" })
        .run();
    }

    expect((await call(me.cookie, "/revoke-sessions", {})).status).toBe(200);
    expect(token(me.userId)).toHaveLength(0);
    expect(token(other.userId)).toHaveLength(1);

    expect(listAppKeys(me.userId)).toHaveLength(0);
    expect(listConnectedApps(me.userId)).toHaveLength(0);
    expect(
      appDb.select().from(sessionTable).where(eq(sessionTable.userId, me.userId)).all(),
    ).toEqual([]);
    expect(listAppKeys(other.userId)).toHaveLength(1);
    expect(listConnectedApps(other.userId)).toHaveLength(1);
  });
});
