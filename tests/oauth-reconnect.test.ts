// Reconnecting an app the user already approved: a recent sign-in gets a code at
// once, an older one goes through the consent screen and its "confirm it's you",
// whichever way the request arrives. Drives the real auth route; only the client's
// metadata document is stubbed.
import { createHash, randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";

const CLIENT_ID = "https://client.example/oauth/client-metadata.json";
const REDIRECT = "http://127.0.0.1:33418/callback";

vi.mock("@better-auth/cimd/node", () => ({
  fetchClientMetadataResource: async () =>
    new Response(
      JSON.stringify({
        client_id: CLIENT_ID,
        client_name: "Example Agent",
        redirect_uris: ["http://127.0.0.1/callback"],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    ),
}));

const { GET, POST } = await import("@/app/api/auth/[...all]/route");
const { auth } = await import("@/lib/auth");
const { baseURL, mcpResource } = await import("@/lib/auth/base-url");
const { oauthContinueUrl } = await import("@/lib/auth/oauth-continue");
const { placeholderEmail } = await import("@/lib/auth/placeholder-email");
const { appDb } = await import("@/lib/db/client");
const { session: sessionTable } = await import("@/lib/db/schema");
const { MCP_READ_SCOPE, MCP_WRITE_SCOPE } = await import("@/lib/mcp/scopes");

const origin = baseURL();
const verifier = randomBytes(32).toString("base64url");
const scope = `offline_access ${MCP_READ_SCOPE}`;

const request = (extra: Record<string, string> = {}) =>
  new URLSearchParams({
    response_type: "code",
    client_id: CLIENT_ID,
    redirect_uri: REDIRECT,
    scope,
    state: "s1",
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
    resource: mcpResource(),
    ...extra,
  });

/** Where an answer sends the browser, whether by redirect or in JSON. */
async function target(res: Response): Promise<URL> {
  const location =
    res.headers.get("location") ?? ((await res.json()) as { url?: string }).url ?? "";
  return new URL(location, origin);
}

const authorizeGet = async (cookie: string, q: URLSearchParams) =>
  target(
    await GET(
      new Request(`${origin}/api/auth/oauth2/authorize?${q}`, {
        headers: { cookie, accept: "text/html" },
      }),
    ),
  );

const authorizePost = async (cookie: string, q: URLSearchParams) =>
  target(
    await POST(
      new Request(`${origin}/api/auth/oauth2/authorize`, {
        method: "POST",
        headers: { cookie, origin, accept: "text/html" },
        body: q,
      }),
    ),
  );

const call = (cookie: string, path: string, body: unknown) =>
  POST(
    new Request(`${origin}/api/auth${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", origin, cookie },
      body: JSON.stringify(body),
    }),
  );

const allow = (cookie: string, consent: URL) =>
  call(cookie, "/oauth2/consent", { accept: true, oauth_query: consent.search.slice(1), scope });

const age = (userId: string, hours: number) =>
  appDb
    .update(sessionTable)
    .set({ createdAt: new Date(Date.now() - hours * 3_600_000) })
    .where(eq(sessionTable.userId, userId))
    .run();

/** A user who has approved the app, with a session this many hours old. */
async function connected(hours: number) {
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
  const consent = await authorizeGet(cookie, request());
  expect(consent.pathname).toBe("/oauth/consent");
  const answer = await allow(cookie, consent);
  expect((await target(answer)).searchParams.get("code")).toBeTruthy();
  age(response.user.id, hours);
  return { cookie, userId: response.user.id };
}

/** The security log's events while `run` runs. */
async function events(run: () => Promise<unknown>): Promise<Record<string, unknown>[]> {
  const out = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    await run();
    return out.mock.calls
      .map((c) => String(c[0]))
      .filter((l) => l.startsWith('{"log":"security"'))
      .map((l) => JSON.parse(l));
  } finally {
    out.mockRestore();
  }
}

beforeEach(() => {
  (globalThis as { __macrotideRateBuckets?: Map<string, unknown> }).__macrotideRateBuckets?.clear();
});

describe("a recent sign-in", () => {
  it("reconnects an approved app without asking, however the request arrives", async () => {
    const { cookie, userId } = await connected(23);
    for (const send of [authorizeGet, authorizePost]) {
      for (const extra of [{}, { prompt: "none" }] as Record<string, string>[]) {
        let to: URL | undefined;
        const logged = await events(async () => {
          to = await send(cookie, request(extra));
        });
        expect(to?.searchParams.get("code")).toBeTruthy();
        expect(to?.searchParams.get("state")).toBe("s1");
        expect(logged).toEqual([
          expect.objectContaining({ event: "app_reconnected", outcome: "ok", user: userId }),
        ]);
      }
    }
  });

  it("logs a code from the consent screen as a connection, not a reconnection", async () => {
    const { cookie } = await connected(1);
    const consent = await authorizeGet(cookie, request({ prompt: "consent" }));
    expect(consent.pathname).toBe("/oauth/consent");
    const logged = await events(() => allow(cookie, consent));
    expect(logged.map((l) => l.event)).toEqual(["app_connected"]);
  });
});

describe("an older sign-in", () => {
  it("goes to the consent screen instead of getting a code", async () => {
    const { cookie } = await connected(25);
    for (const send of [authorizeGet, authorizePost]) {
      for (const extra of [{}, { prompt: "consent" }, { max_age: "99999999" }] as Record<
        string,
        string
      >[]) {
        const to = await send(cookie, request(extra));
        expect(to.pathname, JSON.stringify(extra)).toBe("/oauth/consent");
        expect(to.searchParams.get("sig")).toBeTruthy();
        expect(to.searchParams.has("code")).toBe(false);
        // Allowing it there needs the recent sign-in.
        const res = await allow(cookie, to);
        expect(res.status).toBe(403);
        expect((await res.json()).code).toBe("SESSION_NOT_FRESH");
      }
    }
  });

  it("answers prompt=none with an error the app can act on", async () => {
    const { cookie } = await connected(25);
    for (const send of [authorizeGet, authorizePost]) {
      const to = await send(cookie, request({ prompt: "none" }));
      expect(`${to.origin}${to.pathname}`).toBe(REDIRECT);
      expect(to.searchParams.get("error")).toBe("interaction_required");
      expect(to.searchParams.get("state")).toBe("s1");
      expect(to.searchParams.has("code")).toBe(false);
    }
  });

  it("can't turn a signed request into a code through another endpoint", async () => {
    const { cookie } = await connected(25);
    // Signed for a signed-out visitor, so it carries no consent prompt.
    const login = await authorizeGet("", request());
    expect(login.pathname).toBe("/login");
    const oauth_query = login.search.slice(1);
    const logged = await events(async () => {
      for (const [path, body] of [
        ["/oauth2/continue", { created: true }],
        ["/oauth2/continue", { selected: true }],
        ["/oauth2/continue", { postLogin: true }],
        // Renews the session cookie, which resumes a request sent along with it.
        ["/update-user", { name: "Tester" }],
      ] as const) {
        const res = await call(cookie, path, { ...body, oauth_query });
        expect(await res.text(), path).not.toContain("code=");
      }
    });
    expect(logged.map((l) => l.event)).not.toContain("app_reconnected");
  });

  it("can't carry on with a request let through while the sign-in was recent", async () => {
    const { cookie, userId } = await connected(1);
    // Asks for more than was approved, so it reaches the consent screen, cleared.
    const more = `${scope} ${MCP_WRITE_SCOPE}`;
    const consent = await authorizeGet(cookie, request({ scope: more }));
    expect(consent.pathname).toBe("/oauth/consent");
    const oauth_query = consent.search.slice(1);
    const answer = await call(cookie, "/oauth2/consent", {
      accept: true,
      oauth_query,
      scope: more,
    });
    expect((await target(answer)).searchParams.get("code")).toBeTruthy();

    age(userId, 25);
    const res = await call(cookie, "/oauth2/continue", { postLogin: true, oauth_query });
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe("SESSION_NOT_FRESH");
  });

  it("reconnects in one pass once the user confirms, and the code works", async () => {
    const { cookie, userId } = await connected(25);
    const consent = await authorizeGet(cookie, request());
    expect((await allow(cookie, consent)).status).toBe(403);
    // "Confirm it's you" signs in again: the same page then answers the same request.
    age(userId, 0);
    const back = await target(await allow(cookie, consent));
    expect(`${back.origin}${back.pathname}`).toBe(REDIRECT);
    const token = await POST(
      new Request(`${origin}/api/auth/oauth2/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code: back.searchParams.get("code") ?? "",
          redirect_uri: REDIRECT,
          client_id: CLIENT_ID,
          code_verifier: verifier,
          resource: mcpResource(),
        }),
      }),
    );
    expect(token.status).toBe(200);
    expect((await token.json()).refresh_token).toBeTruthy();
  });

  it("can still turn the app down", async () => {
    const { cookie } = await connected(25);
    const consent = await authorizeGet(cookie, request());
    const res = await call(cookie, "/oauth2/consent", {
      accept: false,
      oauth_query: consent.search.slice(1),
    });
    expect((await target(res)).searchParams.get("error")).toBe("access_denied");
  });
});

describe("signing in on the way", () => {
  it("resumes with a code for an approved app, whatever prompt it asked for", async () => {
    for (const prompt of ["", "login", "create"]) {
      const { cookie } = await connected(0);
      const login = await authorizeGet("", request(prompt ? { prompt } : {}));
      expect(login.pathname).toBe("/login");
      // What the sign-in page opens once the user is signed in.
      const next = new URL(oauthContinueUrl(login.searchParams) ?? "", origin);
      const to = await authorizeGet(cookie, next.searchParams);
      expect(to.searchParams.get("code"), prompt).toBeTruthy();
    }
  });
});
