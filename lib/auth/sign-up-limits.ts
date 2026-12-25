import "server-only";
// How many accounts there may be, and how fast they are made. Both are checked where
// the account row is created, so every way to sign up passes them. Signing in to an
// account that exists never comes here.
import { and, count, gt, gte, notExists, type SQL, sql } from "drizzle-orm";
import { type RateLimitConfig, sharedRateLimit } from "@/lib/api/rate-limit";
import { type AppDb, getAppDb } from "@/lib/db/context";
import { account, passkey, session, storageGuard, user } from "@/lib/db/schema";
import { envLimit } from "@/lib/env-limit";
import type { SignUpRefusal } from "./sign-up-messages";

const HOUR_MS = 60 * 60_000;

/** Accounts there may be in total (`MAX_ACCOUNTS`, 0 = no ceiling). */
const maxAccounts = () => envLimit("MAX_ACCOUNTS", 10_000);
/** New accounts an hour, from everywhere together (`MAX_SIGNUPS_PER_HOUR`, 0 = no brake). */
const maxPerHour = () => envLimit("MAX_SIGNUPS_PER_HOUR", 60);

/**
 * Accounts someone can get into. One whose owner never finished adding a passkey has
 * no other way in, so it stops counting once its only session has ended; it isn't
 * deleted.
 */
export function countAccounts(db: AppDb = getAppDb(), now = new Date()): number {
  const mine = (table: typeof account | typeof passkey | typeof session) =>
    sql`${table.userId} = ${user.id}`;
  const none = (table: typeof account | typeof passkey | typeof session, extra?: SQL) =>
    notExists(
      db
        .select({ one: sql`1` })
        .from(table)
        .where(and(mine(table), extra)),
    );
  const unusable = and(
    none(passkey),
    // The `credential` row is only how a passkey account is first made.
    none(account, sql`${account.providerId} <> 'credential'`),
    none(session, gt(session.expiresAt, now)),
  );
  return db.select({ n: count() }).from(user).where(sql`NOT (${unusable})`).get()?.n ?? 0;
}

/**
 * Whether one more account may be made now by someone at `address`; null when it may,
 * in which case it has been counted.
 */
export function signUpRefusal(address: string, now = new Date()): SignUpRefusal | null {
  const db = getAppDb();
  if (db.select({ closed: storageGuard.closed }).from(storageGuard).get()?.closed)
    return "sign_ups_paused";
  const ceiling = maxAccounts();
  if (ceiling > 0 && countAccounts(db, now) >= ceiling) return "accounts_full";

  const perHour = maxPerHour();
  if (perHour === 0) return null;
  // The rows remember across a restart; the counter below also sees the ones being
  // made at this moment.
  const lastHour = db
    .select({ n: count() })
    .from(user)
    .where(gte(user.createdAt, new Date(now.getTime() - HOUR_MS)))
    .get();
  if ((lastHour?.n ?? 0) >= perHour) return "sign_ups_busy";
  const everyone: RateLimitConfig = { scope: "sign-up", limit: perHour, windowMs: HOUR_MS };
  // One address may use a sixth of it, so that no one address can use it up.
  const perAddress: RateLimitConfig = {
    scope: "sign-up-address",
    limit: Math.max(1, Math.ceil(perHour / 6)),
    windowMs: HOUR_MS,
  };
  return sharedRateLimit(everyone, [{ key: address, cfg: perAddress }]).ok ? null : "sign_ups_busy";
}
