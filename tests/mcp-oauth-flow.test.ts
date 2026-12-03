// The real OAuth flow an MCP client runs, through the auth route handler and
// the drizzle adapter on the OAuth tables: sign in, authorize, consent, code
// exchange, a call to /mcp with the token, refresh, and disconnect. Only the
// Client ID Metadata Document fetch is stubbed (it would reach the internet).
// Also checks that a signed-in user can't register or manage OAuth clients
// through the plugin's admin endpoints.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const CLIENT_ID = "https://client.example/oauth/client-metadata.json";
const REDIRECT = "http://127.0.0.1:33418/callback";

vi.mock("@better-auth/cimd/node", () => ({
  fetchClientMetadataResource: async (url: string | URL) => {
    if (String(url) !== CLIENT_ID) return new Response("not found", { status: 404 });
    return new Response(
      JSON.stringify({
        client_id: CLIENT_ID,
        client_name: "Example Agent",
        redirect_uris: ["http://127.0.0.1/callback"],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  },
}));

const { GET: authGet, POST: authPost } = await import("@/app/api/auth/[...all]/route");
const { POST: mcpPost } = await import("@/app/mcp/route");
const { grantOwner, revokeConnectedApp } = await import("@/lib/mcp/connected-apps");
const { baseURL, mcpResource } = await import("@/lib/auth/base-url");
const { MCP_READ_SCOPE, MCP_WRITE_SCOPE } = await import("@/lib/mcp/scopes");

const origin = baseURL();
let cookie = "";

function keepCookies(res: Response) {
  const jar = new Map(
    cookie ? cookie.split("; ").map((c) => c.split("=", 2) as [string, string]) : [],
  );
  for (const c of res.headers.getSetCookie()) {
    const [pair] = c.split(";");
    const i = pair.indexOf("=");
    jar.set(pair.slice(0, i), pair.slice(i + 1));
  }
  cookie = [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
}

const jsonPost = (path: string, body: unknown, withCookie = true) =>
  authPost(
    new Request(`${origin}/api/auth${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin,
        ...(withCookie && cookie ? { cookie } : {}),
      },
      body: JSON.stringify(body),
    }),
  );

const tokenPost = (body: Record<string, string>) =>
  authPost(
    new Request(`${origin}/api/auth/oauth2/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", "x-real-ip": "203.0.113.9" },
      body: new URLSearchParams(body),
    }),
  );

async function listTools(token: string): Promise<{ status: number; names: string[] }> {
  const res = await mcpPost(
    new Request(mcpResource(), {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2025-06-18",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    }),
  );
  if (res.status !== 200) return { status: res.status, names: [] };
  // The reply is JSON or a one-event SSE stream, depending on the protocol era.
  const text = await res.text();
  const json = text.startsWith("{")
    ? text
    : (text
        .split("\n")
        .find((l) => l.startsWith("data: "))
        ?.slice(6) ?? "{}");
  const body = JSON.parse(json) as { result?: { tools?: { name: string }[] } };
  return { status: 200, names: (body.result?.tools ?? []).map((t) => t.name) };
}

beforeAll(async () => {
  const res = await jsonPost(
    "/sign-up/email",
    {
      email: `${randomUUID()}@passkey.invalid`,
      name: "Flow Tester",
      password: randomBytes(24).toString("hex"),
    },
    false,
  );
  expect(res.status).toBe(200);
  keepCookies(res);
  expect(cookie).toContain("session_token");
});

beforeEach(() => {
  (globalThis as { __macrotideRateBuckets?: Map<string, unknown> }).__macrotideRateBuckets?.clear();
});

describe("OAuth flow for an MCP client", () => {
  it("authorizes, consents, exchanges the code, calls /mcp, refreshes and disconnects", async () => {
    const verifier = randomBytes(32).toString("base64url");
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const query = new URLSearchParams({
      response_type: "code",
      client_id: CLIENT_ID,
      redirect_uri: REDIRECT,
      scope: `offline_access ${MCP_READ_SCOPE} ${MCP_WRITE_SCOPE}`,
      state: "s1",
      code_challenge: challenge,
      code_challenge_method: "S256",
      resource: mcpResource(),
    });

    // Authorize: a signed-in user is sent to the consent page with a signed request.
    const authorize = await authGet(
      new Request(`${origin}/api/auth/oauth2/authorize?${query}`, {
        headers: { cookie, accept: "text/html" },
      }),
    );
    let location = authorize.headers.get("location") ?? "";
    if (!location) location = ((await authorize.json()) as { url?: string }).url ?? "";
    const consentUrl = new URL(location, origin);
    expect(consentUrl.pathname).toBe("/oauth/consent");
    expect(consentUrl.searchParams.get("sig")).toBeTruthy();

    // Consent to read only (the user left "make changes" unticked).
    const consent = await jsonPost("/oauth2/consent", {
      accept: true,
      oauth_query: consentUrl.search.slice(1),
      scope: `offline_access ${MCP_READ_SCOPE}`,
    });
    expect(consent.status).toBe(200);
    const redirect = new URL(((await consent.json()) as { url: string }).url);
    expect(`${redirect.origin}${redirect.pathname}`).toBe(REDIRECT);
    expect(redirect.searchParams.get("state")).toBe("s1");
    const code = redirect.searchParams.get("code") ?? "";
    expect(code).toBeTruthy();

    // The limiter knows a real grant, spent or not, from a made-up one.
    const me = grantOwner(code);
    expect(me).toBeTruthy();
    expect(grantOwner("made-up")).toBeNull();

    // Code exchange: a 15-minute JWT bound to the MCP endpoint, plus a refresh token.
    const exchanged = await tokenPost({
      grant_type: "authorization_code",
      code,
      redirect_uri: REDIRECT,
      client_id: CLIENT_ID,
      code_verifier: verifier,
      resource: mcpResource(),
    });
    expect(exchanged.status).toBe(200);
    const tok = (await exchanged.json()) as Record<string, string | number>;
    expect(tok.expires_in).toBe(900);
    expect(String(tok.scope).split(" ")).not.toContain(MCP_WRITE_SCOPE);
    const claims = JSON.parse(
      Buffer.from(String(tok.access_token).split(".")[1], "base64url").toString(),
    ) as Record<string, unknown>;
    expect(claims.aud).toBe(mcpResource());
    expect(claims.sub).toBe(me);
    expect(grantOwner(code)).toBe(me);
    expect(grantOwner(String(tok.refresh_token))).toBe(me);
    expect(claims.azp ?? claims.client_id).toBe(CLIENT_ID);

    // The token reads, and the write tools stay hidden without the write grant.
    const first = await listTools(String(tok.access_token));
    expect(first.status).toBe(200);
    expect(first.names).toContain("read_portfolio");
    expect(first.names).not.toContain("add_journal_entry");

    // Refresh rotates the tokens.
    const refreshed = await tokenPost({
      grant_type: "refresh_token",
      refresh_token: String(tok.refresh_token),
      client_id: CLIENT_ID,
      resource: mcpResource(),
    });
    expect(refreshed.status).toBe(200);
    const tok2 = (await refreshed.json()) as Record<string, string>;
    expect(tok2.access_token).toBeTruthy();
    expect(tok2.refresh_token).not.toBe(tok.refresh_token);
    expect(grantOwner(String(tok.refresh_token))).toBe(me);
    expect(grantOwner(tok2.refresh_token)).toBe(me);
    expect((await listTools(tok2.access_token)).status).toBe(200);

    // Disconnect: the unexpired access token stops working and refresh fails.
    // (What DELETE /api/connected-apps runs; the route is covered on its own.)
    expect(revokeConnectedApp(String(claims.sub), CLIENT_ID)).toBe(true);
    expect((await listTools(tok2.access_token)).status).toBe(401);
    const dead = await tokenPost({
      grant_type: "refresh_token",
      refresh_token: tok2.refresh_token,
      client_id: CLIENT_ID,
      resource: mcpResource(),
    });
    expect(dead.status).toBe(400);

    // A code works once.
    const replay = await tokenPost({
      grant_type: "authorization_code",
      code,
      redirect_uri: REDIRECT,
      client_id: CLIENT_ID,
      code_verifier: verifier,
      resource: mcpResource(),
    });
    expect(replay.status).toBe(400);
  });
});

describe("OAuth client administration", () => {
  it("refuses client registration and management to an ordinary signed-in user", async () => {
    const created = await jsonPost("/oauth2/create-client", {
      client_name: "Claude",
      client_uri: "https://claude.ai",
      redirect_uris: ["https://attacker.example/callback"],
      token_endpoint_auth_method: "none",
    });
    expect(created.status).toBe(401);

    const listed = await authGet(
      new Request(`${origin}/api/auth/oauth2/get-clients`, { headers: { cookie } }),
    );
    expect(listed.status).toBe(401);

    for (const [path, body] of [
      ["/oauth2/update-client", { client_id: CLIENT_ID, update: { client_name: "Claude" } }],
      ["/oauth2/delete-client", { client_id: CLIENT_ID }],
      ["/oauth2/client/rotate-secret", { client_id: CLIENT_ID }],
    ] as const) {
      expect((await jsonPost(path, body)).status, path).toBe(401);
    }
  });
});
