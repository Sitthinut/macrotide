import { NextResponse } from "next/server";
import { z } from "zod";
import { accountUser } from "@/lib/api/account-user";
import { withDb } from "@/lib/api/with-db";
import { mcpEnabled, mcpResource } from "@/lib/auth/base-url";
import { listAppKeys } from "@/lib/mcp/app-keys";
import { listChanges } from "@/lib/mcp/changes";
import { listConnectedApps, revokeConnectedApp } from "@/lib/mcp/connected-apps";
import { logSecurityEvent } from "@/lib/security-log";

// Settings → Connected apps: the apps (MCP clients) a signed-in user has
// granted access, and their API keys. Owner accounts only; a demo session or
// single-owner dev mode has no account to connect. 404 `mcp_unavailable` when
// this instance's public URL can't serve MCP (not HTTPS), so the UI hides it.
export const dynamic = "force-dynamic";

export async function GET() {
  return withDb((ctx) => {
    const userId = accountUser(ctx);
    if (typeof userId !== "string") return userId;
    if (!mcpEnabled()) return NextResponse.json({ error: "mcp_unavailable" }, { status: 404 });
    return NextResponse.json({
      apps: listConnectedApps(userId),
      keys: listAppKeys(userId),
      recentChanges: listChanges(userId, { limit: 3 }).changes,
      // The canonical connector address (tokens are bound to it), not whatever
      // hostname this page happens to be open on.
      address: mcpResource(),
    });
  });
}

const revokeBody = z.object({ clientId: z.string().min(1).max(2048) });

export async function DELETE(req: Request) {
  return withDb(async (ctx) => {
    const userId = accountUser(ctx);
    if (typeof userId !== "string") return userId;
    const parsed = revokeBody.safeParse(await req.json().catch(() => null));
    if (!parsed.success) {
      return NextResponse.json({ error: "validation_failed" }, { status: 400 });
    }
    if (!revokeConnectedApp(userId, parsed.data.clientId)) {
      return NextResponse.json({ error: "not_found" }, { status: 404 });
    }
    logSecurityEvent("app_disconnected", { userId });
    return NextResponse.json({ ok: true });
  });
}
