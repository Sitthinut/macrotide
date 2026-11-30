import { NextResponse } from "next/server";
import { accountUser } from "@/lib/api/account-user";
import { withDb } from "@/lib/api/with-db";
import { listChangeClients, listChanges } from "@/lib/mcp/changes";

// Changes by apps, newest first, 50 at a time: `?before=<nextBefore>` for the
// next page, `?client=<clientId>` to show one app. The first page also lists
// the apps that made changes, for the screen's filter.
export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  const url = new URL(req.url);
  const before = url.searchParams.get("before");
  const clientId = url.searchParams.get("client");
  return withDb((ctx) => {
    const userId = accountUser(ctx);
    if (typeof userId !== "string") return userId;
    const page = listChanges(userId, { before, clientId, limit: 50 });
    return NextResponse.json({
      ...page,
      ...(before ? {} : { clients: listChangeClients(userId) }),
    });
  });
}
