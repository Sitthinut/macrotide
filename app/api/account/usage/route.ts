import { and, eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { withDb } from "@/lib/api/with-db";
import { getDb, getUserId } from "@/lib/db/context";
import { usage } from "@/lib/db/schema";
import { storageUse } from "@/lib/db/storage-limit";

/**
 * GET /api/account/usage
 * Returns the current user's input + output token counts for today (UTC date), and how
 * much the account stores out of what it may (`limitBytes` 0 = no limit).
 * Returns zeros when there is no usage row for today yet, and `storage: null` when no
 * account is signed in (demo, single-owner mode).
 */
export async function GET() {
  return withDb((ctx) => {
    const userId = getUserId();
    if (!userId) {
      return NextResponse.json({ inputTokens: 0, outputTokens: 0, storage: null });
    }
    // Stable UTC date string matching the column format in the usage table.
    const today = new Date().toISOString().split("T")[0]; // 'YYYY-MM-DD'
    const row = getDb()
      .select({
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
      })
      .from(usage)
      .where(and(eq(usage.userId, userId), eq(usage.date, today)))
      .get();
    const { usedBytes, limitBytes } = storageUse(ctx.appSqlite, userId);
    return NextResponse.json({
      inputTokens: row?.inputTokens ?? 0,
      outputTokens: row?.outputTokens ?? 0,
      storage: { usedBytes, limitBytes },
    });
  });
}
