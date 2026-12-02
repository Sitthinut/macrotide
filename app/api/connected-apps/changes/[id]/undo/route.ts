import { NextResponse } from "next/server";
import { accountUser } from "@/lib/api/account-user";
import { withDb } from "@/lib/api/with-db";
import { undoChange } from "@/lib/mcp/changes";
import { logSecurityEvent } from "@/lib/security-log";

// Undo one change a connected app made. Refused (409 changed_since) when what
// it wrote was edited or removed since, so a later edit is never overwritten.
export const dynamic = "force-dynamic";

export async function POST(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return withDb((ctx) => {
    const userId = accountUser(ctx);
    if (typeof userId !== "string") return userId;
    const result = undoChange(userId, id);
    if (result.ok) {
      logSecurityEvent("app_change_undone", { userId });
      return NextResponse.json({ ok: true });
    }
    const status = result.error === "not_found" ? 404 : 409;
    return NextResponse.json({ error: result.error, message: result.message }, { status });
  });
}
