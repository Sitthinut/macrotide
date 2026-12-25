import "server-only";
// Sign-in records are kept in app.db but not counted against an account's storage,
// because a full account must still be able to sign in. These keep them small instead.
import { and, desc, eq, inArray, lt } from "drizzle-orm";
import { getAppDb } from "@/lib/db/context";
import { session, verification } from "@/lib/db/schema";

/** Devices one account can be signed in on; past it, the oldest sign-in ends. */
export const MAX_SESSIONS = 100;
/** Passkeys one account can hold. */
export const MAX_PASSKEYS = 50;
/** The longest name a person or a passkey can have. */
export const MAX_NAME_LENGTH = 100;
const MAX_USER_AGENT_LENGTH = 512;
const MAX_IMAGE_URL_LENGTH = 2048;

/** A user's profile fields, cut to a sensible length. Fields not given are left out. */
export function trimProfile(data: { name?: string | null; image?: string | null }): {
  name?: string;
  image?: null;
} {
  return {
    ...(data.name && data.name.length > MAX_NAME_LENGTH
      ? { name: data.name.slice(0, MAX_NAME_LENGTH) }
      : {}),
    ...(data.image && data.image.length > MAX_IMAGE_URL_LENGTH ? { image: null } : {}),
  };
}

/** What a new session stores of the browser's name for itself. */
export const trimUserAgent = (userAgent: string | null | undefined) =>
  userAgent?.slice(0, MAX_USER_AGENT_LENGTH) ?? null;

/** End the user's oldest sessions past {@link MAX_SESSIONS}. */
export function endOldestSessions(userId: string): void {
  const db = getAppDb();
  const old = db
    .select({ id: session.id })
    .from(session)
    .where(eq(session.userId, userId))
    .orderBy(desc(session.updatedAt), desc(session.createdAt))
    .limit(1000)
    .offset(MAX_SESSIONS)
    .all()
    .map((s) => s.id);
  if (old.length > 0)
    db.delete(session)
      .where(and(eq(session.userId, userId), inArray(session.id, old)))
      .run();
}

const SWEEP_EVERY_MS = 10 * 60_000;
let nextSweep = 0;

/**
 * Delete sessions and one-time sign-in codes that have expired. The auth library only
 * deletes some of them, when it happens to look one up. At most once in ten minutes,
 * so it is cheap enough to call whenever a new one is made.
 */
export function sweepExpiredSignIns(now = Date.now()): void {
  if (now < nextSweep) return;
  nextSweep = now + SWEEP_EVERY_MS;
  const db = getAppDb();
  db.delete(session)
    .where(lt(session.expiresAt, new Date(now)))
    .run();
  db.delete(verification)
    .where(lt(verification.expiresAt, new Date(now)))
    .run();
}

/** Test hook: let the next sweep run. */
export function resetSweepForTests(): void {
  nextSweep = 0;
}
