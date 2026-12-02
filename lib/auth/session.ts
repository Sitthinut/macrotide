import "server-only";
import { headers } from "next/headers";
import { noteRequestUser } from "@/lib/request-info";
import { auth } from ".";
import { isFresh } from "./fresh-session";

export type SessionUser = {
  id: string;
  email: string;
  name: string;
  emailVerified: boolean;
};

/**
 * Resolve the currently-logged-in user from request headers. Returns null when
 * no session cookie is present, when the session has expired, or when auth is
 * disabled (single-user mode).
 */
export async function getSessionUser(): Promise<SessionUser | null> {
  try {
    const hdrs = await headers();
    const result = await auth.api.getSession({ headers: hdrs });
    if (!result?.user) return null;
    noteRequestUser(result.user.id);
    return {
      id: result.user.id,
      email: result.user.email,
      name: result.user.name,
      emailVerified: result.user.emailVerified,
    };
  } catch {
    return null;
  }
}

/** Whether the current request's user signed in recently (lib/auth/fresh-session.ts). */
export async function hasFreshSession(): Promise<boolean> {
  try {
    const result = await auth.api.getSession({ headers: await headers() });
    return result ? isFresh(result.session.createdAt) : false;
  } catch {
    return false;
  }
}

/**
 * Auth is required by default (Saltzer-Schroeder: secure defaults). The
 * dashboard refuses to render until a passkey login has happened. Demo cookie
 * bypasses this.
 *
 * Set `AUTH_DISABLED=1` to opt out — intended only for local dev when you're
 * the sole user and bound to loopback. Never use in a shared deployment.
 */
export function isAuthRequired(): boolean {
  return process.env.AUTH_DISABLED !== "1";
}
