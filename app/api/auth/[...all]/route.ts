import { createHash } from "node:crypto";
import { toNextJsHandler } from "better-auth/next-js";
import {
  AUTH_RATE_LIMIT,
  clientAddress,
  clientIp,
  globalRateLimit,
  OAUTH_AUTHORIZE_GLOBAL_RATE_LIMIT,
  OAUTH_AUTHORIZE_RATE_LIMIT,
  OAUTH_TOKEN_GLOBAL_RATE_LIMIT,
  OAUTH_TOKEN_IP_RATE_LIMIT,
  OAUTH_TOKEN_RATE_LIMIT,
  type RateLimitResult,
  rateLimit,
} from "@/lib/api/rate-limit";
import { auth } from "@/lib/auth";
import { verifyTurnstile } from "@/lib/auth/turnstile";
import { logSecurityEvent } from "@/lib/security-log";

const handlers = toNextJsHandler(auth);

// Account-creation paths that the Turnstile signup gate protects. better-auth
// routes everything under /api/auth/*; we only gate the path that mints a new
// account directly. OAuth (`/sign-in/social`) is deliberately NOT gated: that
// POST only generates a redirect to the provider's consent screen — no account
// is minted until the callback, after the provider has authenticated the user
// (the provider's own bot defenses are the real gate). Redirect spam is covered
// by the IP rate limit above.
function isGatedSignupPath(url: string): boolean {
  const path = new URL(url).pathname;
  return path.endsWith("/sign-up/email");
}

/** OAuth endpoints MCP clients call from their own servers. */
function isOAuthTokenPath(url: string): boolean {
  return /\/oauth2\/(token|revoke)$/.test(new URL(url).pathname);
}

/**
 * Rate-limit key for a token-endpoint call: a hash of the grant being redeemed
 * (refresh token or authorization code), falling back to the IP. Reads a clone
 * so the handler still gets the body.
 */
async function oauthTokenKey(req: Request, ip: string): Promise<string> {
  try {
    const form = await req.clone().formData();
    const grant = form.get("refresh_token") ?? form.get("code") ?? form.get("token");
    if (typeof grant === "string" && grant) {
      return createHash("sha256").update(grant).digest("hex");
    }
  } catch {
    // Not a form body: fall through to the IP.
  }
  return `ip:${ip}`;
}

/**
 * An app asking to connect makes the server fetch that app's metadata document and
 * keep a row for it, before anyone has signed in.
 */
function authorizeRefusal(req: Request): Response | null {
  if (!new URL(req.url).pathname.endsWith("/oauth2/authorize")) return null;
  const rl = rateLimit(clientIp(req), OAUTH_AUTHORIZE_RATE_LIMIT);
  if (rl.ok && globalRateLimit(OAUTH_AUTHORIZE_GLOBAL_RATE_LIMIT).ok) return null;
  return new Response("Too many connection attempts. Try again in a minute.", {
    status: 429,
    headers: { "retry-after": "60", "content-type": "text/plain" },
  });
}

export async function GET(req: Request): Promise<Response> {
  return authorizeRefusal(req) ?? handlers.GET(req);
}

export async function POST(req: Request): Promise<Response> {
  const refusal = authorizeRefusal(req);
  if (refusal) return refusal;
  const ip = clientIp(req);

  // Abuse defense: every auth POST is rate limited. Token-endpoint calls come
  // from MCP clients' servers (many users behind one IP), so they get a roomy
  // per-IP limit (one address can't spend the whole budget), then a
  // process-wide ceiling, then a per-grant limit; everything else is keyed by IP.
  let rl: RateLimitResult;
  if (isOAuthTokenPath(req.url)) {
    rl = rateLimit(ip, OAUTH_TOKEN_IP_RATE_LIMIT);
    if (rl.ok) rl = globalRateLimit(OAUTH_TOKEN_GLOBAL_RATE_LIMIT);
    if (rl.ok) rl = rateLimit(await oauthTokenKey(req, ip), OAUTH_TOKEN_RATE_LIMIT);
  } else {
    rl = rateLimit(ip, AUTH_RATE_LIMIT);
  }
  if (!rl.ok) {
    return Response.json(
      { error: "rate_limited", message: "Too many auth attempts. Try again shortly." },
      { status: 429, headers: { "retry-after": String(Math.ceil(rl.resetMs / 1000)) } },
    );
  }

  // Signup gate: verify the Turnstile token on email account-creation. The
  // browser sends it via the `x-turnstile-token` header so we don't consume the
  // request body the handler needs. Bypassed in dev (no secret).
  if (isGatedSignupPath(req.url)) {
    const token = req.headers.get("x-turnstile-token");
    const ok = await verifyTurnstile(token, clientAddress(req));
    if (!ok) {
      logSecurityEvent("bot_check_failed", { outcome: "failed" });
      return Response.json(
        { error: "turnstile_failed", message: "Bot-protection check failed. Please retry." },
        { status: 403 },
      );
    }
  }

  return handlers.POST(req);
}
