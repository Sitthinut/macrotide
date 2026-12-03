import "server-only";
// The OAuth side of Settings → Connected apps: which MCP clients a user has
// granted access, and revoking a grant. Reads and writes better-auth's OAuth
// tables in the owner app.db directly (they're auth infrastructure, not
// per-request user data), always filtered by the user id passed in.
import { createHash } from "node:crypto";
import { and, desc, eq, isNull, lt, notInArray, or } from "drizzle-orm";
import { appDb } from "@/lib/db/client";
import { brokerTokenSettingKey } from "@/lib/db/queries/broker-token";
import {
  mcpAppKey,
  oauthAccessToken,
  oauthClient,
  oauthConsent,
  oauthRefreshToken,
  settings,
  user as userTable,
  verification,
} from "@/lib/db/schema";

export interface ConnectedApp {
  clientId: string;
  /** The name the client gives itself. Self-asserted; show it next to `host`. */
  name: string | null;
  /**
   * Host of the client's identity URL (a CIMD client_id): the one part of an
   * app's identity it can't choose. Never the self-declared home page.
   */
  host: string | null;
  scopes: string[];
  connectedAt: Date;
}

/** Parse an array field the better-auth adapter stored as JSON text. */
export function parseStoredArray(value: unknown): string[] {
  if (Array.isArray(value)) return value.map(String);
  if (typeof value !== "string" || !value) return [];
  try {
    const parsed = JSON.parse(value);
    if (Array.isArray(parsed)) return parsed.map(String);
  } catch {
    // Older or hand-written rows may be space-separated.
  }
  return value.split(/[\s,]+/).filter(Boolean);
}

/** The host of an http(s) URL, or null for anything else (an opaque client id). */
export function hostOf(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    const u = new URL(url);
    if (u.protocol !== "https:" && u.protocol !== "http:") return null;
    return u.host || null;
  } catch {
    return null;
  }
}

/** The user's live OAuth grants, newest first. */
export function listConnectedApps(userId: string): ConnectedApp[] {
  const rows = appDb
    .select({
      clientId: oauthConsent.clientId,
      scopes: oauthConsent.scopes,
      createdAt: oauthConsent.createdAt,
      name: oauthClient.name,
    })
    .from(oauthConsent)
    .leftJoin(oauthClient, eq(oauthClient.clientId, oauthConsent.clientId))
    .where(eq(oauthConsent.userId, userId))
    .orderBy(desc(oauthConsent.createdAt))
    .all();
  return rows.map((r) => ({
    clientId: r.clientId,
    name: r.name ?? null,
    host: hostOf(r.clientId),
    scopes: parseStoredArray(r.scopes),
    connectedAt: r.createdAt,
  }));
}

/**
 * Revoke a user's grant to a client: delete the consent and every token that
 * grant issued. The MCP route refuses any request without a live consent, so
 * the client is cut off at its next call even though its signed access token
 * has not expired. Returns false when the user had no grant for that client.
 */
export function revokeConnectedApp(userId: string, clientId: string): boolean {
  return appDb.transaction((tx) => {
    const consent = tx
      .delete(oauthConsent)
      .where(and(eq(oauthConsent.userId, userId), eq(oauthConsent.clientId, clientId)))
      .run();
    tx.delete(oauthAccessToken)
      .where(and(eq(oauthAccessToken.userId, userId), eq(oauthAccessToken.clientId, clientId)))
      .run();
    tx.delete(oauthRefreshToken)
      .where(and(eq(oauthRefreshToken.userId, userId), eq(oauthRefreshToken.clientId, clientId)))
      .run();
    return consent.changes > 0;
  });
}

/**
 * Disconnect every app, revoke every API key and end the broker sync token of the
 * user's. A new token comes with reinstalling the sync script.
 */
export function disconnectEverything(userId: string): void {
  appDb.transaction((tx) => {
    tx.delete(oauthConsent).where(eq(oauthConsent.userId, userId)).run();
    tx.delete(oauthAccessToken).where(eq(oauthAccessToken.userId, userId)).run();
    tx.delete(oauthRefreshToken).where(eq(oauthRefreshToken.userId, userId)).run();
    tx.update(mcpAppKey)
      .set({ revokedAt: new Date() })
      .where(and(eq(mcpAppKey.userId, userId), isNull(mcpAppKey.revokedAt)))
      .run();
    tx.delete(settings)
      .where(eq(settings.key, brokerTokenSettingKey(userId)))
      .run();
  });
}

/**
 * The scopes the user currently grants `clientId` (and the client's name), or
 * null when there is no live grant or the user no longer exists. The MCP route
 * calls this on every OAuth request.
 */
export function liveGrant(
  userId: string,
  clientId: string,
): { scopes: Set<string>; clientName: string | null } | null {
  const owner = appDb
    .select({ id: userTable.id })
    .from(userTable)
    .where(eq(userTable.id, userId))
    .get();
  if (!owner) return null;
  const client = appDb
    .select({ disabled: oauthClient.disabled, name: oauthClient.name })
    .from(oauthClient)
    .where(eq(oauthClient.clientId, clientId))
    .get();
  if (!client || client.disabled) return null;
  const consent = appDb
    .select({ scopes: oauthConsent.scopes })
    .from(oauthConsent)
    .where(and(eq(oauthConsent.userId, userId), eq(oauthConsent.clientId, clientId)))
    .get();
  if (!consent) return null;
  return { scopes: new Set(parseStoredArray(consent.scopes)), clientName: client.name ?? null };
}

/** Whether anyone here has approved this app. */
export function isApprovedClient(clientId: string): boolean {
  return (
    appDb
      .select({ id: oauthConsent.id })
      .from(oauthConsent)
      .where(eq(oauthConsent.clientId, clientId))
      .get() !== undefined
  );
}

/**
 * Whose connection a refresh token or authorization code belongs to, or null when
 * this server never issued it. A spent one still counts: presenting it again has to
 * reach the OAuth server, which ends that connection.
 */
export function grantOwner(grant: string): string | null {
  // better-auth stores both as an unpadded base64url SHA-256.
  const stored = createHash("sha256").update(grant).digest("base64url");
  const refresh = appDb
    .select({ userId: oauthRefreshToken.userId })
    .from(oauthRefreshToken)
    .where(
      or(eq(oauthRefreshToken.token, stored), eq(oauthRefreshToken.authorizationCodeId, stored)),
    )
    .get();
  if (refresh) return refresh.userId;
  const code = appDb
    .select({ value: verification.value })
    .from(verification)
    .where(eq(verification.identifier, stored))
    .get();
  if (!code) return null;
  try {
    const { userId } = JSON.parse(code.value) as { userId?: unknown };
    return typeof userId === "string" ? userId : null;
  } catch {
    return null;
  }
}

/** How long past its expiry a token row is kept before it's deleted. */
const EXPIRED_TOKEN_RETENTION_MS = 24 * 60 * 60 * 1000;
const PRUNE_INTERVAL_MS = 60 * 60 * 1000;
let lastPrune = 0;

/**
 * Delete OAuth tokens that expired more than a day ago. better-auth never
 * deletes them itself, so without this the tables only grow. Deletes by expiry
 * only, never by `revoked`: better-auth marks a rotated refresh token revoked
 * and relies on finding it again to detect replay (a reused spent token revokes
 * the grant's whole family), so a rotated token must live until it expires.
 * Throttled to once an hour per process; cheap enough to call per request.
 */
export function pruneSpentOAuthTokens(now = Date.now()): void {
  if (now - lastPrune < PRUNE_INTERVAL_MS) return;
  lastPrune = now;
  const cutoff = new Date(now - EXPIRED_TOKEN_RETENTION_MS);
  appDb.delete(oauthAccessToken).where(lt(oauthAccessToken.expiresAt, cutoff)).run();
  appDb.delete(oauthRefreshToken).where(lt(oauthRefreshToken.expiresAt, cutoff)).run();
  // An app nobody approved within a day: its row came from an attempt that went
  // nowhere, and a new attempt fetches it again.
  appDb
    .delete(oauthClient)
    .where(
      and(
        lt(oauthClient.createdAt, cutoff),
        notInArray(
          oauthClient.clientId,
          appDb.select({ id: oauthConsent.clientId }).from(oauthConsent),
        ),
      ),
    )
    .run();
}

/** Test hook: let the next prune run regardless of the throttle. */
export function resetPruneThrottleForTests(): void {
  lastPrune = 0;
}
