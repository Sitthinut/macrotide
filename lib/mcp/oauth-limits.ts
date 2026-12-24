import "server-only";
// Rate limits for the OAuth endpoints apps call without a session. Two things are
// shared by everyone and so bounded for everyone: fetching a new app's metadata
// document, and redeeming grants. Each caller has a smaller part of both, and
// a request that can't succeed, or that costs nothing shared, doesn't draw on them.
import { createHash } from "node:crypto";
import { isCimdClientIdUrlCandidate, validateClientIdUrl } from "@better-auth/cimd";
import {
  clientIp,
  type RateLimitConfig,
  type RateLimitResult,
  rateLimit,
  sharedRateLimit,
} from "@/lib/api/rate-limit";
import { grantOwner, isApprovedClient } from "./connected-apps";

const MINUTE = 60_000;

/** Starting to connect an app (or asking about a token), per address. */
const AUTHORIZE: RateLimitConfig = { scope: "oauth-authorize", limit: 15, windowMs: MINUTE };

/**
 * Requests naming an app nobody here has approved yet: the server fetches that app's
 * metadata document and keeps a row for it, before anyone has signed in. An approved
 * app never waits behind them. The plugin itself stops at 120 fetches a minute, and
 * 30 from one host, for all apps; these stay well under, so approved apps can always
 * refresh theirs. An address gets a sixth of it, enough for five tries at connecting
 * (each is two requests, before and after signing in).
 */
const NEW_APP_ALL: RateLimitConfig = { scope: "oauth-new-app-all", limit: 60, windowMs: MINUTE };
const NEW_APP_HOST: RateLimitConfig = { scope: "oauth-new-app-host", limit: 20, windowMs: MINUTE };
const NEW_APP: RateLimitConfig = { scope: "oauth-new-app", limit: 10, windowMs: MINUTE };

/**
 * Token calls per address that redeem nothing this server issued. A real grant never
 * waits behind them: a hosted app such as Claude refreshes every user's tokens from one
 * shared range of server addresses. It has its own limits below.
 */
const TOKEN_IP: RateLimitConfig = { scope: "oauth-token-ip", limit: 300, windowMs: MINUTE };
/** Per grant being redeemed (the refresh token or authorization code). */
const TOKEN_GRANT: RateLimitConfig = { scope: "oauth-token", limit: 20, windowMs: MINUTE };
/**
 * Redeeming real grants, in all and per user. Access tokens last 15 minutes, so one
 * user's apps need a few calls a minute at most; 60 is a tenth of the ceiling.
 */
const TOKEN_ALL: RateLimitConfig = { scope: "oauth-token-global", limit: 600, windowMs: MINUTE };
const TOKEN_USER: RateLimitConfig = { scope: "oauth-token-user", limit: 60, windowMs: MINUTE };

export type OAuthEndpoint = "authorize" | "token" | "revoke" | "introspect";

/** Which of these endpoints a request is for, if any. */
export function oauthEndpoint(req: Request): OAuthEndpoint | null {
  const match = /\/oauth2\/(authorize|token|revoke|introspect)$/.exec(new URL(req.url).pathname);
  return (match?.[1] as OAuthEndpoint | undefined) ?? null;
}

async function paramsOf(req: Request): Promise<URLSearchParams> {
  if (req.method === "GET") return new URL(req.url).searchParams;
  try {
    return new URLSearchParams(await req.clone().text()); // a copy: the handler reads it too
  } catch {
    return new URLSearchParams();
  }
}

/** Every app a request says it is from; each would have its document fetched. */
function namedClients(req: Request, params: URLSearchParams): Set<string> {
  const ids = params.getAll("client_id");
  const assertion = params.get("client_assertion")?.split(".")[1];
  if (assertion) {
    try {
      const claims = JSON.parse(Buffer.from(assertion, "base64url").toString());
      ids.push(String(claims?.sub ?? ""), String(claims?.iss ?? ""));
    } catch {
      // Not a signed assertion; the OAuth server refuses it.
    }
  }
  const basic = /^basic +(.+)$/i.exec(req.headers.get("authorization") ?? "")?.[1];
  if (basic) {
    const id = Buffer.from(basic, "base64").toString().split(":")[0];
    // A URL's own colon is escaped there (RFC 6749 §2.3.1).
    try {
      ids.push(decodeURIComponent(id));
    } catch {
      ids.push(id);
    }
  }
  return new Set(ids.filter(isCimdClientIdUrlCandidate));
}

/** The answer to a request over one of these limits, or null to let it through. */
export async function oauthRefusal(
  req: Request,
  endpoint: OAuthEndpoint,
): Promise<Response | null> {
  const tooMany = (rl: RateLimitResult): Response => {
    const headers = { "retry-after": String(Math.ceil(rl.resetMs / 1000)) };
    // A person's browser opens authorize; apps call the others.
    return endpoint === "authorize"
      ? new Response("Too many connection attempts. Try again in a minute.", {
          status: 429,
          headers: { ...headers, "content-type": "text/plain" },
        })
      : Response.json(
          { error: "rate_limited", message: "Too many auth attempts. Try again shortly." },
          { status: 429, headers },
        );
  };
  const redeems = endpoint === "token" || endpoint === "revoke";
  const ip = clientIp(req);
  const params = await paramsOf(req);
  const grant = redeems
    ? (params.get("refresh_token") ?? params.get("code") ?? params.get("token"))
    : null;
  const owner = grant ? grantOwner(grant) : null;
  let rl: RateLimitResult;
  if (!owner) {
    rl = rateLimit(ip, redeems ? TOKEN_IP : AUTHORIZE);
    if (!rl.ok) return tooMany(rl);
  }
  for (const clientId of namedClients(req, params)) {
    if (isApprovedClient(clientId)) continue;
    // Can't name an app, so there is nothing to fetch.
    if (validateClientIdUrl(clientId)) {
      return Response.json({ error: "invalid_client" }, { status: 400 });
    }
    rl = sharedRateLimit(NEW_APP_ALL, [
      { key: ip, cfg: NEW_APP },
      { key: new URL(clientId).host, cfg: NEW_APP_HOST },
    ]);
    if (!rl.ok) return tooMany(rl);
  }
  if (!redeems) return null;

  const key = grant ? createHash("sha256").update(grant).digest("hex") : `ip:${ip}`;
  rl = rateLimit(key, TOKEN_GRANT);
  if (rl.ok && owner) rl = sharedRateLimit(TOKEN_ALL, [{ key: owner, cfg: TOKEN_USER }]);
  return rl.ok ? null : tooMany(rl);
}
