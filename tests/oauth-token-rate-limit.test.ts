// The OAuth endpoints apps call without a session. Redeeming grants and fetching a
// new app's document are bounded for everyone together, so nobody gets to use up the
// rest's share: not with made-up grants, not from one or two addresses, and an app
// people already use never waits behind new ones. Only the route's own limiter is
// asserted (`rate_limited`); the OAuth server refuses these grants for other reasons.
import { createHash, randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

const fetched = vi.hoisted(() => ({ urls: [] as string[] }));
vi.mock("@better-auth/cimd/node", () => ({
  fetchClientMetadataResource: async (url: string | URL) => {
    fetched.urls.push(String(url));
    return new Response("not found", { status: 404 });
  },
}));

import { GET, POST } from "@/app/api/auth/[...all]/route";
import { auth } from "@/lib/auth";
import { baseURL } from "@/lib/auth/base-url";
import { placeholderEmail } from "@/lib/auth/placeholder-email";
import { appDb } from "@/lib/db/client";
import { oauthClient, oauthConsent, oauthRefreshToken, user } from "@/lib/db/schema";

const APPROVED = "https://approved.example/app.json";
const now = new Date();

function newUser(): string {
  const id = randomUUID();
  appDb
    .insert(user)
    .values({
      id,
      name: "A",
      email: `${id}@example.com`,
      emailVerified: true,
      createdAt: now,
      updatedAt: now,
    })
    .run();
  return id;
}
/** A refresh token this server issued to `userId`. */
function grantFor(userId: string): string {
  const token = randomUUID();
  appDb
    .insert(oauthRefreshToken)
    .values({
      id: randomUUID(),
      token: createHash("sha256").update(token).digest("base64url"),
      clientId: APPROVED,
      userId,
      scopes: "[]",
      createdAt: now,
      expiresAt: new Date(now.getTime() - 1000),
    })
    .run();
  return token;
}

const redeem = (refreshToken: string, ip: string, extra: Record<string, string> = {}) =>
  POST(
    new Request(`${baseURL()}/api/auth/oauth2/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", "x-real-ip": ip },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: refreshToken,
        client_id: APPROVED,
        ...extra,
      }),
    }),
  ).then(limited);
const connect = (clientId: string, ip: string) =>
  GET(
    new Request(
      `${baseURL()}/api/auth/oauth2/authorize?${new URLSearchParams({ client_id: clientId, response_type: "code" })}`,
      { headers: { "x-real-ip": ip } },
    ),
  ).then((res) => res.status === 429);

/** True when the route's own limiter refused the call. */
async function limited(res: Response): Promise<boolean> {
  if (res.status !== 429) return false;
  const body = (await res.json().catch(() => ({}))) as { error?: string };
  return body.error === "rate_limited";
}
/** How many of these went through before one was refused. */
async function until(max: number, call: (i: number) => Promise<boolean>): Promise<number> {
  for (let i = 0; i < max; i++) if (await call(i)) return i;
  return max;
}

appDb
  .insert(oauthClient)
  .values({
    id: randomUUID(),
    clientId: APPROVED,
    redirectUris: "[]",
    createdAt: now,
    updatedAt: now,
  })
  .run();
appDb
  .insert(oauthConsent)
  .values({
    id: randomUUID(),
    clientId: APPROVED,
    userId: newUser(),
    scopes: "[]",
    createdAt: now,
    updatedAt: now,
  })
  .run();

beforeEach(() => {
  (globalThis as { __macrotideRateBuckets?: Map<string, unknown> }).__macrotideRateBuckets?.clear();
  fetched.urls.length = 0;
});

describe("redeeming a grant", () => {
  it("is limited per grant, not at the sign-in rate per address", async () => {
    const me = newUser();
    const [a, b] = [grantFor(me), grantFor(me)];
    expect(await until(30, () => redeem(a, "198.51.100.1"))).toBe(20);
    expect(await redeem(b, "198.51.100.1")).toBe(false);
  });

  it("isn't blocked by made-up grants, from however many addresses", async () => {
    for (const ip of ["198.51.100.2", "198.51.100.3", "198.51.100.4"]) {
      expect(await until(301, (i) => redeem(`made-up-${ip}-${i}`, ip))).toBe(300);
    }
    expect(await redeem(grantFor(newUser()), "198.51.100.5")).toBe(false);
  });

  it("still works from an address that has used up its made-up ones", async () => {
    expect(await until(301, (i) => redeem(`made-up-shared-${i}`, "198.51.100.7"))).toBe(300);
    expect(await redeem(grantFor(newUser()), "198.51.100.7")).toBe(false);
  });

  it("isn't counted by the auth library's own limit per address", async () => {
    const { rateLimit } = await auth.$context;
    const was = rateLimit.enabled;
    rateLimit.enabled = true; // as in production
    try {
      const call = () =>
        POST(
          new Request(`${baseURL()}/api/auth/oauth2/token`, {
            method: "POST",
            headers: {
              "content-type": "application/x-www-form-urlencoded",
              "cf-connecting-ip": "198.51.100.8",
            },
            body: new URLSearchParams({
              grant_type: "refresh_token",
              refresh_token: "made-up",
              client_id: APPROVED,
            }),
          }),
        );
      for (let i = 0; i < 120; i++) {
        (
          globalThis as { __macrotideRateBuckets?: Map<string, unknown> }
        ).__macrotideRateBuckets?.clear();
        expect((await call()).status, String(i)).not.toBe(429);
      }
    } finally {
      rateLimit.enabled = was;
    }
  });

  it("gives one user only a part of what everyone shares", async () => {
    const me = newUser();
    expect(await until(100, (i) => redeem(grantFor(me), `198.51.101.${i}`))).toBe(60);
    expect(await redeem(grantFor(newUser()), "198.51.100.6")).toBe(false);
  });
});

describe("connecting an app nobody has approved", () => {
  it("gives one address only a part, and never holds up an approved app", async () => {
    const app = (i: number | string) => `https://app-${i}.example/app.json`;
    expect(await until(15, (i) => connect(app(i), "203.0.113.1"))).toBe(10);
    expect(await connect(app("other"), "203.0.113.2")).toBe(false);
    // Everyone's part used up: an app in use still connects and refreshes.
    for (let n = 3; n < 12; n++)
      await until(10, (i) => connect(app(`${n}-${i}`), `203.0.113.${n}`));
    expect(await connect(app("late"), "203.0.113.20")).toBe(true);
    expect(fetched.urls.filter((url) => url !== APPROVED)).toHaveLength(60);
    expect(await connect(APPROVED, "203.0.113.20")).toBe(false);
    expect(await redeem(grantFor(newUser()), "203.0.113.20")).toBe(false);
  });

  it("leaves room on an app's host for the apps in use there", async () => {
    let through = 0;
    for (let n = 1; n < 5; n++) {
      through += await until(10, (i) =>
        connect(`https://approved.example/${n}-${i}.json`, `203.0.113.${n}`),
      );
    }
    expect(through).toBe(20);
    expect(await connect(APPROVED, "203.0.113.20")).toBe(false);
  });

  it("counts an app named in a token call too, however it is named", async () => {
    const claims = Buffer.from(JSON.stringify({ sub: "https://b.example/app.json" }));
    const basic = Buffer.from(`${encodeURIComponent("https://c.example/app.json")}:x`);
    const named: [Record<string, string>, Record<string, string>][] = [
      [{ client_id: "https://a.example/app.json" }, {}],
      [{ client_assertion: `x.${claims.toString("base64url")}.x` }, {}],
      [{}, { authorization: `Basic ${basic.toString("base64")}` }],
    ];
    for (const [n, [body, headers]] of named.entries()) {
      const call = () =>
        POST(
          new Request(`${baseURL()}/api/auth/oauth2/token`, {
            method: "POST",
            headers: {
              "content-type": "application/x-www-form-urlencoded",
              "x-real-ip": `203.0.113.${30 + n}`,
              ...headers,
            },
            body: new URLSearchParams({ grant_type: "refresh_token", ...body }),
          }),
        ).then(limited);
      expect(await until(15, call), String(n)).toBe(10);
    }
  });

  it("can't have an app's document fetched any other way", async () => {
    const { headers } = await auth.api.signUpEmail({
      body: { email: placeholderEmail(), name: "A", password: randomUUID() },
      returnHeaders: true,
    });
    const cookie = headers
      .getSetCookie()
      .map((c) => c.split(";")[0])
      .join("; ");
    for (const path of ["public-client", "end-session", "get-client"]) {
      const clientId = encodeURIComponent(`https://${path}.example/app.json`);
      const res = await GET(
        new Request(`${baseURL()}/api/auth/oauth2/${path}?client_id=${clientId}`, {
          headers: { cookie, "x-real-ip": "203.0.113.50" },
        }),
      );
      expect(res.status, path).toBeGreaterThanOrEqual(400);
    }
    expect(fetched.urls).toEqual([]);
  });

  it("refuses what can't name an app without spending anyone's part", async () => {
    for (const bad of [
      "https://127.0.0.1/app.json",
      "https://app.example",
      "https://a@b.example/c",
    ]) {
      const res = await GET(
        new Request(
          `${baseURL()}/api/auth/oauth2/authorize?${new URLSearchParams({ client_id: bad })}`,
          { headers: { "x-real-ip": "203.0.113.40" } },
        ),
      );
      expect(res.status, bad).toBe(400);
    }
    expect(await until(12, (i) => connect(`https://x${i}.example/a.json`, "203.0.113.40"))).toBe(
      10,
    );
    expect(fetched.urls.some((url) => url.includes("127.0.0.1"))).toBe(false);
  });
});
