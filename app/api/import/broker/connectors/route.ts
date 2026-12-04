import { NextResponse } from "next/server";
import { withDb } from "@/lib/api/with-db";
import { isDemoRequest } from "@/lib/db/context";
import { getConnectors } from "@/lib/portfolio/connector";

// Lists every configured broker connector for the Connect-a-broker picker (so the
// UI can offer more than one) — each broker's display name, host and login/open
// links. Never the install URL: it embeds the import token, which only the token
// route hands out, and only on a recent sign-in.
// 404 in a demo session; an empty array when none is configured.

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  const connectors = await getConnectors();

  return withDb(() => {
    if (isDemoRequest()) return NextResponse.json({ error: "not_available" }, { status: 404 });
    return NextResponse.json(
      connectors.map((c) => ({
        id: c.id,
        // The tag stamped on imported rows — lets the UI group synced accounts
        // (whose `source` is this tag) under the right broker.
        source: c.sourceTag,
        displayName: c.displayName,
        host: c.host,
        openUrl: c.openUrl ?? null,
        loginUrl: c.loginUrl ?? c.openUrl ?? null,
      })),
    );
  });
}
