// Every limit on what a connected app may change, in one place. Raising one is
// a one-line change here; docs/reference/mcp.md points at this file.
//
// Budgets are per user and per app (an OAuth client, or one API key), counted
// from the change log over a rolling window, so a restart doesn't reset them
// and an undone change still counts. A call that changes nothing (a refused or
// repeated call) costs nothing.
import type { RateLimitConfig } from "@/lib/api/rate-limit";

export const MCP_LIMITS = {
  /** Change calls (adds, edits and deletes alike) per app in any rolling hour. */
  changesPerHour: 30,
  /** Change calls per app in any rolling 24 hours. */
  changesPerDay: 120,
  /** Rows deleted (transactions, journal entries, plan lines) per app in any rolling 24 hours. */
  deletedRowsPerDay: 50,
  /**
   * Rows overwritten (transactions, journal entries, plan lines) per app in any
   * rolling 24 hours. Edits can do as much harm as deletes (a buy flipped to a
   * sell, text blanked), so they're metered by rows too, not just by calls.
   */
  editedRowsPerDay: 200,
  /** Most rows one add call may write (`record_transactions`). */
  maxAddRowsPerCall: 50,
  /** Most rows one edit call may change (`edit_transactions`). */
  maxEditRowsPerCall: 50,
  /** Most rows one delete call may remove; there is no delete-all or delete-by-filter. */
  maxDeleteRowsPerCall: 10,
  /** Largest plan section `remove_from_plan` removes whole, in lines. */
  maxPlanSectionLines: 10,
} as const;

/** Burst guard: change calls per minute per user, across all of their apps. */
export const MCP_WRITE_RATE_LIMIT: RateLimitConfig = {
  scope: "mcp-write",
  limit: 30,
  windowMs: 60_000,
};
