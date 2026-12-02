import "server-only";
import { getUserId } from "@/lib/db/context";
import {
  estimateCostMicros,
  getTier,
  isOverDailyCap,
  isOverDailyCostCap,
  recordUsage,
} from "@/lib/db/queries/usage";

// Daily AI limits for the calls around the chat itself: screenshots, titles,
// summaries, memory extraction. They act on the user in the current DB context.
// Without one (AUTH_DISABLED, a demo session) nothing is metered here: a demo is
// bounded by its turn cap and the process-wide limits in lib/api/rate-limit.ts.

/** Whether the current user has used up today's AI allowance (tokens or cost). */
export function dailyLimitReached(): boolean {
  const userId = getUserId();
  if (userId === null) return false;
  const tier = getTier(userId);
  return isOverDailyCap(userId, tier) || isOverDailyCostCap(userId, tier);
}

/** Count one model call against the current user's day. */
export function meterCall(result: {
  usage: { inputTokens?: number; outputTokens?: number };
  response?: { modelId?: string };
}): void {
  const userId = getUserId();
  if (userId === null) return;
  const input = result.usage.inputTokens ?? 0;
  const output = result.usage.outputTokens ?? 0;
  recordUsage(
    userId,
    input,
    output,
    undefined,
    estimateCostMicros(result.response?.modelId, input, output),
  );
}
