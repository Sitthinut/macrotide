import "server-only";
import { writeSecurityLine } from "@/lib/security-line";

/**
 * Lightweight IP-keyed sliding window rate limiter. Pure in-memory — fine for
 * single-process deploys; if we ever go multi-instance we'll swap this for
 * Upstash or a Redis adapter.
 */

interface Bucket {
  count: number;
  windowStart: number;
  windowMs: number;
  /** Whether this window's first refusal was logged. */
  refused?: true;
}

/**
 * Sweep expired windows once the map holds this many buckets. Some scopes key
 * by caller-chosen values (an OAuth grant), so without eviction an attacker
 * could grow the map without bound; a sweep keeps only live windows.
 */
const SWEEP_THRESHOLD = 5_000;

function sweepExpired(map: Map<string, Bucket>, now: number): void {
  for (const [id, b] of map) {
    if (now - b.windowStart >= b.windowMs) map.delete(id);
  }
}

const globalForRl = globalThis as unknown as {
  __macrotideRateBuckets?: Map<string, Bucket>;
};

function buckets(): Map<string, Bucket> {
  if (!globalForRl.__macrotideRateBuckets) {
    globalForRl.__macrotideRateBuckets = new Map();
  }
  return globalForRl.__macrotideRateBuckets;
}

export interface RateLimitConfig {
  /** Max requests inside the window. */
  limit: number;
  /** Window length in ms. */
  windowMs: number;
  /** Key prefix so different routes don't collide on a shared IP. */
  scope: string;
}

export interface RateLimitResult {
  ok: boolean;
  remaining: number;
  resetMs: number;
}

export function rateLimit(key: string, cfg: RateLimitConfig): RateLimitResult {
  const map = buckets();
  const id = `${cfg.scope}:${key}`;
  const now = Date.now();
  const existing = map.get(id);

  if (!existing || now - existing.windowStart >= cfg.windowMs) {
    if (!existing && map.size >= SWEEP_THRESHOLD) sweepExpired(map, now);
    map.set(id, { count: 1, windowStart: now, windowMs: cfg.windowMs });
    return { ok: true, remaining: cfg.limit - 1, resetMs: cfg.windowMs };
  }

  if (existing.count >= cfg.limit) {
    // Once per caller, limit and window: a flood is one line, not a second flood.
    if (!existing.refused) {
      existing.refused = true;
      writeSecurityLine({ event: "rate_limited", outcome: "failed", detail: cfg.scope });
    }
    return {
      ok: false,
      remaining: 0,
      resetMs: existing.windowStart + cfg.windowMs - now,
    };
  }

  existing.count += 1;
  return {
    ok: true,
    remaining: cfg.limit - existing.count,
    resetMs: existing.windowStart + cfg.windowMs - now,
  };
}

/**
 * Whether `key` is over its limit right now, WITHOUT counting a request. For
 * limits that count only some outcomes (e.g. failed sign-ins): check first,
 * call `rateLimit` only when the outcome should count.
 */
export function isRateLimited(key: string, cfg: RateLimitConfig): boolean {
  const existing = buckets().get(`${cfg.scope}:${key}`);
  if (!existing || Date.now() - existing.windowStart >= cfg.windowMs) return false;
  return existing.count >= cfg.limit;
}

/**
 * The visitor's address from request headers, as sent. Honors common reverse-proxy
 * headers (X-Forwarded-For, X-Real-IP, CF-Connecting-IP) and falls back to
 * a generic value when none are present. Trusts only the first hop — we
 * assume Caddy/nginx in front when deployed.
 */
export function clientAddress(req: Request): string {
  const cf = req.headers.get("cf-connecting-ip");
  if (cf) return cf;
  const xfwd = req.headers.get("x-forwarded-for");
  if (xfwd) return xfwd.split(",")[0]?.trim() ?? "unknown";
  const xreal = req.headers.get("x-real-ip");
  if (xreal) return xreal;
  return "local";
}

/** The eight numbers of an IPv6 address, or null when it isn't one. */
function ipv6Groups(address: string): number[] | null {
  const bare = address.replace(/^\[(.*)\]$/, "$1").replace(/%.*$/, "");
  if (!bare.includes(":") || !/^[0-9a-f:.]+$/i.test(bare)) return null;
  let host: string;
  try {
    host = new URL(`http://[${bare}]/`).hostname.slice(1, -1); // one spelling, all hex
  } catch {
    return null;
  }
  const [head, tail] = host.split("::").map((part) => (part ? part.split(":") : []));
  const zeros = tail ? Array<string>(8 - head.length - tail.length).fill("0") : [];
  return [...head, ...zeros, ...(tail ?? [])].map((group) => Number.parseInt(group, 16));
}

/**
 * One key per visitor for limits counted by address. An IPv6 user holds a whole
 * /64 and can send from any address in it, so it counts as one; an IPv4 address
 * written as IPv6 (`::ffff:192.0.2.1`) counts as that IPv4 address.
 */
export function clientIp(req: Request): string {
  const address = clientAddress(req);
  const groups = ipv6Groups(address);
  if (!groups) return address;
  if (groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff) {
    return [groups[6] >> 8, groups[6] & 0xff, groups[7] >> 8, groups[7] & 0xff].join(".");
  }
  return `${groups
    .slice(0, 4)
    .map((g) => g.toString(16))
    .join(":")}::/64`;
}

/**
 * The key for a limit on what someone may use: the user when signed in, wherever
 * they connect from, so people behind one address don't use up each other's. Else
 * the address.
 */
export function callerKey(req: Request, userId: string | null): string {
  return userId === null ? clientIp(req) : `user:${userId}`;
}

/**
 * Process-wide circuit breaker — an IP-INDEPENDENT ceiling on a class of
 * expensive operations per window. The per-IP limiter (`rateLimit`) can be
 * sidestepped by spoofing a forwarding header or spreading load across many IPs
 * / demo sessions; this is the backstop that bounds TOTAL paid spend. Keyed only
 * by scope, so every caller shares one global budget. Pairs with — does not
 * replace — the per-IP limit and the deny-by-default auth gate.
 */
export function globalRateLimit(cfg: RateLimitConfig): RateLimitResult {
  return rateLimit("__all__", cfg);
}

/**
 * Global OCR ceiling: total vision/OCR calls per minute across ALL callers,
 * bounding the owner's OpenRouter spend even if the per-IP limit is bypassed or
 * spread across demo sessions. Override with `OCR_GLOBAL_LIMIT_PER_MIN`.
 */
export const OCR_GLOBAL_RATE_LIMIT: RateLimitConfig = {
  scope: "ocr-global",
  limit: Number(process.env.OCR_GLOBAL_LIMIT_PER_MIN) || 60,
  windowMs: 60_000,
};

export const CHAT_RATE_LIMIT: RateLimitConfig = {
  scope: "chat",
  limit: 20,
  windowMs: 60_000, // 20 chat turns / minute / user (a demo: per address, and 10 a session)
};

/**
 * Demo Advisor turns an hour across all demo sessions. Each session has its own
 * small cap, but sessions are free to make, so this bounds what they cost together.
 */
export const DEMO_CHAT_GLOBAL_RATE_LIMIT: RateLimitConfig = {
  scope: "demo-chat-global",
  limit: 200,
  windowMs: 60 * 60_000,
};

export const AUTH_RATE_LIMIT: RateLimitConfig = {
  scope: "auth",
  limit: 10,
  windowMs: 60_000, // 10 auth attempts / minute / IP
};

/**
 * OAuth token endpoint, keyed by the grant being redeemed (the refresh token or
 * authorization code) instead of the caller's IP: a hosted MCP client such as
 * Claude refreshes every user's tokens from one shared range of server
 * addresses, so a per-IP limit would let users throttle each other.
 */
export const OAUTH_TOKEN_RATE_LIMIT: RateLimitConfig = {
  scope: "oauth-token",
  limit: 20,
  windowMs: 60_000,
};

/**
 * Per-IP limit on the token endpoints, checked before the process-wide ceiling
 * so one address can't spend the whole ceiling and lock every user out. High
 * enough for a hosted client's shared range serving all of this app's users.
 */
export const OAUTH_TOKEN_IP_RATE_LIMIT: RateLimitConfig = {
  scope: "oauth-token-ip",
  limit: 300,
  windowMs: 60_000,
};

/** Process-wide ceiling on token-endpoint calls, whatever key they use. */
export const OAUTH_TOKEN_GLOBAL_RATE_LIMIT: RateLimitConfig = {
  scope: "oauth-token-global",
  limit: 600,
  windowMs: 60_000,
};

/** Starting to connect an app (GET /oauth2/authorize), per address and in all. */
export const OAUTH_AUTHORIZE_RATE_LIMIT: RateLimitConfig = {
  scope: "oauth-authorize",
  limit: 15,
  windowMs: 60_000,
};
export const OAUTH_AUTHORIZE_GLOBAL_RATE_LIMIT: RateLimitConfig = {
  scope: "oauth-authorize-global",
  limit: 60,
  windowMs: 60_000,
};
