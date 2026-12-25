import "server-only";
// The MCP endpoint's request pipeline: authenticate, scope to one user, rate
// limit, then serve the MCP protocol for that user.
//
// Two credentials reach it, both as `Authorization: Bearer …`:
//   - an OAuth access token from macrotide's own authorization server (Claude,
//     Codex and other clients that sign in through a browser). `requireMcpAuth`
//     verifies its signature, issuer, audience, expiry and scope; this module
//     then requires a live consent row for (user, client), because a signed
//     token can't be revoked any other way before it expires.
//   - an API key (`mtk_…`) the user created in Settings, for clients with no
//     browser.
// Nothing else authenticates here. In particular the browser session cookie is
// never read, so a web page can't make a signed-in browser call these tools.
//
// The resolved user id is never null: a null id would make the query layer
// fall back to the shared `user_id IS NULL` rows. Demo sessions have no user
// row and no tokens, so they can't reach this endpoint at all.
import { AsyncLocalStorage } from "node:async_hooks";
import { requireMcpAuth } from "@better-auth/mcp";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { clientIp, type RateLimitConfig, rateLimit } from "@/lib/api/rate-limit";
import { readJsonBody } from "@/lib/api/read-json-body";
import { SlowBodyError } from "@/lib/api/work-turns";
import { auth } from "@/lib/auth";
import { baseURL, mcpEnabled, mcpResource } from "@/lib/auth/base-url";
import { appDb, appSqlite, marketDb, marketSqlite } from "@/lib/db/client";
import type { DbContext } from "@/lib/db/context";
import { noteRequestUser } from "@/lib/request-info";
import { APP_KEY_PREFIX, resolveAppKey } from "./app-keys";
import { hostOf, liveGrant, pruneSpentOAuthTokens } from "./connected-apps";
import { MCP_EDIT_SCOPE, MCP_PATH, MCP_READ_SCOPE, MCP_WRITE_SCOPE } from "./scopes";
import { buildMcpServer, type McpPrincipal } from "./server";

/** One MCP request's body: far more than the largest write (200 transactions) needs. */
const MAX_MCP_BODY_BYTES = 2 * 1024 * 1024;

/** Calls per minute per user, across all of their clients and keys. */
export const MCP_RATE_LIMIT: RateLimitConfig = {
  scope: "mcp",
  limit: 120,
  windowMs: 60_000,
};

/**
 * Failed authentications per minute per IP before the endpoint stops checking
 * credentials from that address. Counts only rejected credentials, so a hosted
 * client's shared address serving many signed-in users isn't throttled by
 * their successful calls or by OAuth discovery.
 */
export const MCP_AUTH_FAILURE_LIMIT: RateLimitConfig = {
  scope: "mcp-auth-fail",
  limit: 30,
  windowMs: 60_000,
};

/** RFC 9728 metadata URL for the MCP resource (path-inserted form). */
export function resourceMetadataUrl(): string {
  return `${baseURL()}/.well-known/oauth-protected-resource${MCP_PATH}`;
}

function jsonRpcError(status: number, message: string, headers: Record<string, string> = {}) {
  return new Response(
    JSON.stringify({ jsonrpc: "2.0", error: { code: -32001, message }, id: null }),
    { status, headers: { "content-type": "application/json", ...headers } },
  );
}

/** 401 for a credential that was presented but isn't (or is no longer) valid. */
function invalidToken(description: string): Response {
  return jsonRpcError(401, description, {
    "www-authenticate": `Bearer error="invalid_token", error_description="${description}", resource_metadata="${resourceMetadataUrl()}"`,
  });
}

function insufficientScope(scope: string): Response {
  return jsonRpcError(403, `This connection lacks the ${scope} permission.`, {
    "www-authenticate": `Bearer error="insufficient_scope", scope="${scope}", resource_metadata="${resourceMetadataUrl()}"`,
  });
}

function ownerContext(userId: string): DbContext {
  return { appDb, appSqlite, marketDb, marketSqlite, isDemo: false, sessionId: "owner", userId };
}

const requestPrincipal = new AsyncLocalStorage<{ principal: McpPrincipal; ctx: DbContext }>();

// One protocol handler for the process; each request builds a fresh server for
// its own principal. It answers both the 2026-07-28 protocol and 2025-era
// clients (stateless, no sessions): several clients still default to 2025.
const protocolHandler = createMcpHandler(
  () => {
    const current = requestPrincipal.getStore();
    if (!current) throw new Error("MCP request without a principal");
    return buildMcpServer(current.principal, current.ctx);
  },
  { responseMode: "json" },
);

/** Serve one MCP request for an authenticated principal. */
export async function serveForPrincipal(req: Request, principal: McpPrincipal): Promise<Response> {
  if (!principal.userId) return invalidToken("The credential names no user.");
  if (!principal.scopes.has(MCP_READ_SCOPE)) return insufficientScope(MCP_READ_SCOPE);
  noteRequestUser(principal.userId);
  const body = await readJsonBody(req, MAX_MCP_BODY_BYTES).catch((e) => {
    if (e instanceof SlowBodyError) return e;
    throw e;
  });
  if (body instanceof SlowBodyError) return jsonRpcError(408, body.message);
  if (!body.ok) {
    return body.reason === "too_large"
      ? jsonRpcError(413, "The request is too large.")
      : jsonRpcError(400, "Expected a JSON body.");
  }
  // One HTTP request can carry a batch of calls; each counts.
  const calls = Array.isArray(body.value) ? Math.max(1, body.value.length) : 1;
  let rl = rateLimit(principal.userId, MCP_RATE_LIMIT);
  for (let i = 1; i < calls && rl.ok; i++) rl = rateLimit(principal.userId, MCP_RATE_LIMIT);
  if (!rl.ok) {
    const retry = Math.ceil(rl.resetMs / 1000);
    return jsonRpcError(429, `Rate limit exceeded. Retry after ${retry} seconds.`, {
      "retry-after": String(retry),
    });
  }
  pruneSpentOAuthTokens();
  const ctx = ownerContext(principal.userId);
  const read = new Request(req.url, {
    method: req.method,
    headers: req.headers,
    body: JSON.stringify(body.value),
    signal: req.signal,
  });
  return requestPrincipal.run({ principal, ctx }, () => protocolHandler.fetch(read));
}

/** Resolve verified OAuth claims to a principal, requiring a live grant. */
export function principalFromClaims(claims: Record<string, unknown>): McpPrincipal | null {
  const userId = typeof claims.sub === "string" ? claims.sub : "";
  const clientId =
    typeof claims.azp === "string"
      ? claims.azp
      : typeof claims.client_id === "string"
        ? claims.client_id
        : "";
  if (!userId || !clientId) return null;
  const grant = liveGrant(userId, clientId);
  if (!grant) return null;
  const tokenScopes = typeof claims.scope === "string" ? claims.scope.split(" ") : [];
  // A token never carries more than the user currently grants.
  const scopes = new Set(tokenScopes.filter((s) => grant.scopes.has(s)));
  const clientLabel = grant.clientName ?? hostOf(clientId) ?? clientId;
  return { userId, clientId, clientLabel, scopes };
}

// Built on first use: requireMcpAuth validates the resource URL when created,
// and on an instance whose URL can't serve MCP the endpoint answers 404 first.
let oauthGateFn: ((req: Request) => Promise<Response>) | null = null;
function oauthGate(req: Request): Promise<Response> {
  oauthGateFn ??= requireMcpAuth(
    auth,
    async (req, claims) => {
      const principal = principalFromClaims(claims as Record<string, unknown>);
      if (!principal) return invalidToken("This connection was revoked. Reconnect to continue.");
      return serveForPrincipal(req, principal);
    },
    {
      resource: mcpResource(),
      requiredScopes: [MCP_READ_SCOPE],
      // Clients request the challenged scopes; the consent screen lets the user
      // turn adding, and editing and deleting, off before granting.
      challengeScopes: [MCP_READ_SCOPE, MCP_WRITE_SCOPE, MCP_EDIT_SCOPE],
    },
  );
  return oauthGateFn(req);
}

function bearerOf(req: Request): string | null {
  const header = req.headers.get("authorization");
  if (!header) return null;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match ? match[1].trim() : null;
}

/** The MCP endpoint (POST only). */
export async function handleMcpRequest(req: Request): Promise<Response> {
  if (process.env.AUTH_DISABLED === "1") {
    // Single-owner dev mode has no users to scope to.
    return jsonRpcError(404, "The MCP endpoint is off when auth is disabled.");
  }
  if (!mcpEnabled()) {
    return jsonRpcError(404, "Connected apps are off: this instance's public URL isn't HTTPS.");
  }
  const res = await authenticateAndServe(req);
  // Count only a presented credential that failed: a bare request is the
  // normal first step of a client's OAuth discovery, not a guess. A valid one is
  // always served, since hosted apps call for many users from one address.
  if (res.status !== 401 || !req.headers.has("authorization")) return res;
  const failures = rateLimit(clientIp(req), MCP_AUTH_FAILURE_LIMIT);
  if (failures.ok) return res;
  return jsonRpcError(429, "Too many failed sign-in attempts. Retry in a minute.", {
    "retry-after": "60",
  });
}

async function authenticateAndServe(req: Request): Promise<Response> {
  const bearer = bearerOf(req);
  if (bearer?.startsWith(APP_KEY_PREFIX)) {
    const key = resolveAppKey(bearer);
    if (!key) return invalidToken("This API key is unknown, revoked or expired.");
    return serveForPrincipal(req, {
      userId: key.userId,
      clientId: `key:${key.keyId}`,
      clientLabel: `API key: ${key.name}`,
      scopes: new Set(key.scopes),
    });
  }
  return oauthGate(req);
}
