import "server-only";
// API keys: bearer keys a user creates in Settings for MCP clients that cannot
// run a browser sign-in. Only a SHA-256 hash is stored, so a key is shown once
// at creation and can't be recovered. Keys live in the owner app.db (auth
// infrastructure, like the better-auth tables), so these functions use the
// owner handle directly and take the user id explicitly; demo sessions can
// never reach them.
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { and, desc, eq, isNull } from "drizzle-orm";
import { appDb } from "@/lib/db/client";
import { mcpAppKey, user as userTable } from "@/lib/db/schema";
import { type McpAccess, scopesFor } from "./scopes";

/** Every API key starts with this, so the MCP route can tell keys from OAuth tokens. */
export const APP_KEY_PREFIX = "mtk_";

export const APP_KEY_NAME_MAX = 60;

/** Don't rewrite `last_used_at` more often than this per key. */
const LAST_USED_WRITE_INTERVAL_MS = 60_000;

export interface AppKeySummary {
  id: string;
  name: string;
  start: string;
  scopes: string[];
  createdAt: Date;
  lastUsedAt: Date | null;
  expiresAt: Date | null;
}

export interface ResolvedAppKey {
  keyId: string;
  name: string;
  userId: string;
  scopes: string[];
}

function hashKey(key: string): string {
  return createHash("sha256").update(key).digest("hex");
}

/**
 * Create a key for `userId`. Returns the plaintext key (shown to the user once)
 * and its summary. `expiresAt` is optional; a key without one lasts until it
 * is revoked.
 */
export function createAppKey(input: {
  userId: string;
  name: string;
  expiresAt?: Date | null;
  /**
   * What the key may do: "read" (the default), "add" (also add journal
   * entries, plan lines and transactions) or "edit" (also edit and delete
   * existing ones). `write: true` is the older spelling of "add".
   */
  access?: McpAccess;
  write?: boolean;
}): { key: string; summary: AppKeySummary } {
  const name = input.name.trim().slice(0, APP_KEY_NAME_MAX);
  if (!name) throw new Error("A key needs a name");
  const key = `${APP_KEY_PREFIX}${randomBytes(32).toString("base64url")}`;
  const row = {
    id: randomUUID(),
    userId: input.userId,
    name,
    keyHash: hashKey(key),
    start: key.slice(0, APP_KEY_PREFIX.length + 6),
    scopes: scopesFor(input.access ?? (input.write ? "add" : "read")),
    createdAt: new Date(),
    lastUsedAt: null,
    expiresAt: input.expiresAt ?? null,
    revokedAt: null,
  };
  appDb.insert(mcpAppKey).values(row).run();
  return { key, summary: toSummary(row) };
}

function toSummary(row: typeof mcpAppKey.$inferSelect): AppKeySummary {
  return {
    id: row.id,
    name: row.name,
    start: row.start,
    scopes: row.scopes,
    createdAt: row.createdAt,
    lastUsedAt: row.lastUsedAt ?? null,
    expiresAt: row.expiresAt ?? null,
  };
}

/** The user's live (not revoked) keys, newest first. */
export function listAppKeys(userId: string): AppKeySummary[] {
  return appDb
    .select()
    .from(mcpAppKey)
    .where(and(eq(mcpAppKey.userId, userId), isNull(mcpAppKey.revokedAt)))
    .orderBy(desc(mcpAppKey.createdAt))
    .all()
    .map(toSummary);
}

/** Revoke one of the user's keys. False when no live key of theirs has that id. */
export function revokeAppKey(userId: string, keyId: string): boolean {
  const res = appDb
    .update(mcpAppKey)
    .set({ revokedAt: new Date() })
    .where(and(eq(mcpAppKey.id, keyId), eq(mcpAppKey.userId, userId), isNull(mcpAppKey.revokedAt)))
    .run();
  return res.changes > 0;
}

/**
 * Resolve a presented key to its user, or null when it is unknown, revoked,
 * expired, or its user no longer exists. Lookup is by hash (an index probe on a
 * unique column), so no plaintext comparison happens.
 */
export function resolveAppKey(key: string, now = new Date()): ResolvedAppKey | null {
  if (!key.startsWith(APP_KEY_PREFIX)) return null;
  const row = appDb
    .select()
    .from(mcpAppKey)
    .where(eq(mcpAppKey.keyHash, hashKey(key)))
    .get();
  if (!row || row.revokedAt) return null;
  if (row.expiresAt && row.expiresAt.getTime() <= now.getTime()) return null;
  const owner = appDb
    .select({ id: userTable.id })
    .from(userTable)
    .where(eq(userTable.id, row.userId))
    .get();
  if (!owner) return null;
  if (!row.lastUsedAt || now.getTime() - row.lastUsedAt.getTime() > LAST_USED_WRITE_INTERVAL_MS) {
    appDb.update(mcpAppKey).set({ lastUsedAt: now }).where(eq(mcpAppKey.id, row.id)).run();
  }
  return { keyId: row.id, name: row.name, userId: row.userId, scopes: row.scopes };
}
