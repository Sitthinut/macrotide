import { requestInfo } from "./request-info";

// The security log's line itself, without the database lookup lib/security-log.ts
// adds, so low-level code (the rate limiter) can write one too.

export type SecurityEvent =
  | "account_created"
  | "sign_up_refused"
  | "sign_in"
  | "sign_out_everywhere"
  | "passkey_added"
  | "passkey_removed"
  | "provider_linked"
  | "provider_unlinked"
  | "app_connected"
  | "app_reconnected"
  | "app_disconnected"
  | "api_key_created"
  | "api_key_revoked"
  | "app_change"
  | "app_change_undone"
  | "admin_change"
  | "bot_check_failed"
  | "rate_limited";

export interface SecurityLine {
  event: SecurityEvent;
  outcome?: "ok" | "failed";
  user?: string;
  owner?: true;
  detail?: string;
}

export function writeSecurityLine(line: SecurityLine): void {
  const info = requestInfo.getStore();
  console.log(
    JSON.stringify({
      log: "security",
      time: new Date().toISOString(),
      ...line,
      ip: info?.ip || undefined,
      country: info?.country || undefined,
      ua: info?.userAgent || undefined,
    }),
  );
}
