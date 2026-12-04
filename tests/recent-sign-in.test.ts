// The actions that give or take away a lasting way into an account need a sign-in
// from the last day, and "Sign out everywhere" ends every way in.

import { randomBytes, randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const request = vi.hoisted(() => ({
  headers: new Headers(),
  demoId: undefined as string | undefined,
}));
vi.mock("next/headers", () => ({
  headers: async () => request.headers,
  cookies: async () => ({ get: () => (request.demoId ? { value: request.demoId } : undefined) }),
}));
vi.mock("@/lib/db/demo", async (original) => ({
  ...(await original<typeof import("@/lib/db/demo")>()),
  getDemoSession: (id: string) => (id === request.demoId ? { db: {}, sqlite: {} } : undefined),
}));
const broker = vi.hoisted(() => ({ configured: true }));
vi.mock("@/lib/portfolio/connector", () => {
  const list = () =>
    broker.configured
      ? [
          {
            id: "example",
            sourceTag: "example-broker",
            displayName: "Example Broker",
            host: "broker.example.test",
            planPath: "/plan",
            historyPath: "/history",
            openUrl: "https://broker.example.test/orders",
            loginUrl: "https://broker.example.test/login",
          },
        ]
      : [];
  return { getConnectors: async () => list(), getConnector: async () => list()[0] ?? null };
});

import { POST as authPost } from "@/app/api/auth/[...all]/route";
import { POST as createKey } from "@/app/api/connected-apps/keys/route";
import { GET as getConnections } from "@/app/api/import/broker/connections/route";
import { GET as getBrokers } from "@/app/api/import/broker/connectors/route";
import { POST as ingest } from "@/app/api/import/broker/ingest/route";
import { GET as getRuntime } from "@/app/api/import/broker/runtime/route";
import { GET as getToken, POST as replaceToken } from "@/app/api/import/broker/token/route";
import { GET as getUserscript } from "@/app/api/import/broker/userscript/[token]/[name]/route";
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

const savedToken = (userId: string) =>
  appDb
    .select()
    .from(settings)
    .where(eq(settings.key, brokerTokenSettingKey(userId)))
    .get()?.value as string | undefined;
const viewToken = () => getToken(new Request(`${baseURL()}/api/import/broker/token`));

beforeEach(() => {
  request.demoId = undefined;
  broker.configured = true;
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

describe("the broker import token", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("isn't shown, made or replaced on an old sign-in", async () => {
    const { userId } = await signedIn(25);
    const first = await viewToken();
    expect(first.status).toBe(403);
    expect((await first.json()).code).toBe("SESSION_NOT_FRESH");
    expect(savedToken(userId)).toBeUndefined();

    const value = randomBytes(16).toString("hex");
    appDb
      .insert(settings)
      .values({ key: brokerTokenSettingKey(userId), value })
      .run();
    for (const res of [await viewToken(), await replaceToken()]) {
      expect(res.status).toBe(403);
      const body = await res.text();
      expect(JSON.parse(body).code).toBe("SESSION_NOT_FRESH");
      expect(body).not.toContain(value);
    }
    expect(savedToken(userId)).toBe(value);
  });

  it("leaves the rest of the panel working on an old sign-in, without the token", async () => {
    const { userId } = await signedIn(25);
    const value = randomBytes(16).toString("hex");
    appDb
      .insert(settings)
      .values({ key: brokerTokenSettingKey(userId), value })
      .run();
    const brokers = await getBrokers();
    expect(brokers.status).toBe(200);
    expect(await brokers.json()).toEqual([
      {
        id: "example",
        source: "example-broker",
        displayName: "Example Broker",
        host: "broker.example.test",
        openUrl: "https://broker.example.test/orders",
        loginUrl: "https://broker.example.test/login",
      },
    ]);
    const connections = await getConnections();
    expect(connections.status).toBe(200);
    expect(await connections.text()).not.toContain(value);
  });

  it("is shown, with the install link, and replaced on a recent sign-in", async () => {
    const { userId } = await signedIn(23);
    const shown = await viewToken();
    expect(shown.status).toBe(200);
    const body = await shown.json();
    expect(body.token).toBe(savedToken(userId));
    expect(body.installUrl).toContain(body.token);

    const replaced = await replaceToken();
    expect(replaced.status).toBe(200);
    const { token } = await replaced.json();
    expect(token).not.toBe(body.token);
    expect(savedToken(userId)).toBe(token);
  });

  it("keeps working for an installed userscript with no sign-in or an old one", async () => {
    const { cookie, userId } = await signedIn(1);
    const { token } = await (await viewToken()).json();
    appDb
      .update(sessionTable)
      .set({ createdAt: new Date(Date.now() - 25 * 3_600_000) })
      .where(eq(sessionTable.userId, userId))
      .run();
    for (const headers of [new Headers(), new Headers({ cookie })]) {
      request.headers = headers;
      for (const name of ["macrotide-connector.user.js", "macrotide-connector.meta.js"]) {
        const script = await getUserscript(
          new Request(`${baseURL()}/api/import/broker/userscript/${token}/${name}`),
          { params: Promise.resolve({ token, name }) },
        );
        expect(script.status, name).toBe(200);
        expect(await script.text(), name).toContain(token);
      }
      const config = await getRuntime(
        new Request(`${baseURL()}/api/import/broker/runtime?host=broker.example.test`, {
          headers: { "x-import-token": token },
        }),
      );
      expect(config.status).toBe(200);
      const sync = await ingest(
        new Request(`${baseURL()}/api/import/broker/ingest`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-import-token": token },
          body: JSON.stringify({
            source: "example-broker",
            accounts: [
              {
                account_code: "000000000001",
                name: "Growth",
                history: [
                  {
                    ref: "r1",
                    order_type: "buy",
                    fund_name: "EXAMPLE-FUND-A",
                    status: "SUCCESS",
                    trade_date: "2024-01-10",
                    net_transaction_amount: 1000,
                    net_transaction_unit: 50,
                  },
                ],
              },
            ],
          }),
        }),
      );
      expect(sync.ok).toBe(true);
    }
  });

  it("is still not found in a demo session or with no broker configured", async () => {
    request.headers = new Headers();
    request.demoId = randomUUID();
    expect((await viewToken()).status).toBe(404);
    expect((await replaceToken()).status).toBe(404);
    expect((await getBrokers()).status).toBe(404);

    request.demoId = undefined;
    broker.configured = false;
    await signedIn(25);
    expect((await viewToken()).status).toBe(404);
  });

  it("needs no confirming on an install without sign-in", async () => {
    vi.stubEnv("AUTH_DISABLED", "1");
    request.headers = new Headers();
    const shown = await viewToken();
    expect(shown.status).toBe(200);
    const { token } = await shown.json();
    const replaced = await replaceToken();
    expect(replaced.status).toBe(200);
    expect((await replaced.json()).token).not.toBe(token);
  });
});
