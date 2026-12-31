import "server-only";
import { getUserId } from "@/lib/db/context";
import { getTier, isOverDailyCap, isOverDailyCostCap } from "@/lib/db/queries/usage";

// The daily AI limit on reading screenshots, the one thing here that calls a paid
// model. It acts on the user in the current DB context. Without one (AUTH_DISABLED)
// nothing is metered; a demo session can't read screenshots at all.

/** Whether the current user has used up today's AI allowance (tokens or cost). */
export function dailyLimitReached(): boolean {
  const userId = getUserId();
  if (userId === null) return false;
  const tier = getTier(userId);
  return isOverDailyCap(userId, tier) || isOverDailyCostCap(userId, tier);
}
