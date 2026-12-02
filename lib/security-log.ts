import "server-only";
import { eq } from "drizzle-orm";
import { isOwnerUser } from "@/lib/auth/owner-identity";
import { appDb } from "@/lib/db/client";
import { user } from "@/lib/db/schema";
import { requestInfo } from "@/lib/request-info";
import { type SecurityEvent, writeSecurityLine } from "@/lib/security-line";

export type { SecurityEvent } from "@/lib/security-line";

// One JSON line on stdout per security event: a sign-in or a failed one, a way in
// added or removed, an app connected, a limit hit, an access level changed. Same
// place and shape as the access log (lib/access-log.ts), marked `"log":"security"`
// so a collector can keep it longer. Never a token, a key or an email.

export interface SecurityEventDetails {
  outcome?: "ok" | "failed";
  /** Who it happened to. */
  userId?: string | null;
  /** A few fixed words (a method, a scope, a level), never anything a caller typed. */
  detail?: string;
}

export function logSecurityEvent(event: SecurityEvent, details: SecurityEventDetails = {}): void {
  const user = details.userId ?? requestInfo.getStore()?.userId ?? undefined;
  writeSecurityLine({
    event,
    outcome: details.outcome ?? "ok",
    user,
    owner: user !== undefined && isOwnerId(user) ? true : undefined,
    detail: details.detail,
  });
}

function isOwnerId(userId: string): boolean {
  try {
    const row = appDb
      .select({ email: user.email, emailVerified: user.emailVerified })
      .from(user)
      .where(eq(user.id, userId))
      .get();
    return isOwnerUser(row);
  } catch {
    return false; // a log line never breaks what it describes
  }
}
