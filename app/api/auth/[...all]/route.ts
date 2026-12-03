import { toNextJsHandler } from "better-auth/next-js";
import { AUTH_RATE_LIMIT, clientAddress, clientIp, rateLimit } from "@/lib/api/rate-limit";
import { auth } from "@/lib/auth";
import { verifyTurnstile } from "@/lib/auth/turnstile";
import { oauthEndpoint, oauthRefusal } from "@/lib/mcp/oauth-limits";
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

/** Whether this removes a way to sign in: a passkey or a linked provider. */
function removesSignIn(url: string): boolean {
  return /\/(passkey\/delete-passkey|unlink-account)$/.test(new URL(url).pathname);
}

const removing = new Map<string, Promise<Response>>();

/**
 * Handle a user's removals one after another. The guard that keeps their last way to
 * sign in looks first and deletes after, so two at once would each see the other's
 * still there.
 */
async function removeInTurn(req: Request): Promise<Response> {
  const session = await auth.api.getSession({
    headers: req.headers,
    query: { disableRefresh: true },
  });
  if (!session) return handlers.POST(req);
  // Read here, so a slow upload isn't what the next one waits for.
  const body = await req.arrayBuffer();
  const handle = () =>
    handlers.POST(new Request(req.url, { method: "POST", headers: req.headers, body }));
  const userId = session.user.id;
  const mine = (removing.get(userId) ?? Promise.resolve()).then(handle, handle);
  removing.set(userId, mine);
  try {
    return await mine;
  } finally {
    if (removing.get(userId) === mine) removing.delete(userId);
  }
}

export async function GET(req: Request): Promise<Response> {
  const endpoint = oauthEndpoint(req);
  return (endpoint && (await oauthRefusal(req, endpoint))) ?? handlers.GET(req);
}

export async function POST(req: Request): Promise<Response> {
  const endpoint = oauthEndpoint(req);
  const refusal = endpoint && (await oauthRefusal(req, endpoint));
  if (refusal) return refusal;

  // Abuse defense: every auth POST is rate limited. Token calls come from MCP
  // clients' servers (many users behind one address), so they have their own limits
  // above; everything else is keyed by IP.
  if (endpoint !== "token" && endpoint !== "revoke") {
    const rl = rateLimit(clientIp(req), AUTH_RATE_LIMIT);
    if (!rl.ok) {
      return Response.json(
        { error: "rate_limited", message: "Too many auth attempts. Try again shortly." },
        { status: 429, headers: { "retry-after": String(Math.ceil(rl.resetMs / 1000)) } },
      );
    }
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

  return removesSignIn(req.url) ? removeInTurn(req) : handlers.POST(req);
}
