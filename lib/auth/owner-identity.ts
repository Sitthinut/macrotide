// ─── Owner identity ──────────────────────────────────────────────────────────
//
// "Owner" is the single operator of this deployment — the account the data
// backfill (scripts/backfill-owner.ts) attached all pre-multi-user rows to and
// promoted to the `trusted` tier. It is identified by the `OWNER_EMAIL` env
// var, the same canonical owner identifier the backfill script reads. Keep it in
// the deployment env (not just .env.local for the one-off script) for the admin
// screen to work.
//
// FAIL-CLOSED: if `OWNER_EMAIL` is unset/blank, NOBODY is the owner — the admin
// API returns 403 and the UI hides its entry point. This is the safe default
// (Saltzer–Schroeder): a misconfigured deployment grants no admin power rather
// than accidentally electing some user as owner.

/** The configured owner email, normalised (trimmed + lowercased), or null. */
export function ownerEmail(): string | null {
  const raw = process.env.OWNER_EMAIL?.trim().toLowerCase();
  return raw ? raw : null;
}

/**
 * Whether the given user is the deployment owner. Pure + synchronous so the
 * authorization logic is trivially unit-testable. The address must match
 * `OWNER_EMAIL` (case-insensitively) AND be one a provider has proven is theirs:
 * an address alone is only a claim. Fail-closed: no configured owner, or no
 * user, → not the owner.
 */
export function isOwnerUser(
  user: { email: string; emailVerified: boolean } | null | undefined,
): boolean {
  const owner = ownerEmail();
  if (!owner || !user?.email || user.emailVerified !== true) return false;
  return user.email.trim().toLowerCase() === owner;
}
