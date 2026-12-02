import { NextResponse } from "next/server";
import { accountUser } from "@/lib/api/account-user";
import { withDb } from "@/lib/api/with-db";
import { revokeAppKey } from "@/lib/mcp/app-keys";
import { logSecurityEvent } from "@/lib/security-log";

// Revoke one of the caller's API keys. Takes effect on the key's next request.
export const dynamic = "force-dynamic";

export async function DELETE(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return withDb((ctx) => {
    const userId = accountUser(ctx);
    if (typeof userId !== "string") return userId;
    if (!revokeAppKey(userId, id)) {
      return NextResponse.json({ error: "not_found" }, { status: 404 });
    }
    logSecurityEvent("api_key_revoked", { userId });
    return NextResponse.json({ ok: true });
  });
}
