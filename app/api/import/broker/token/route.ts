import { NextResponse } from "next/server";
import { refuseOldSignIn } from "@/lib/api/recent-sign-in";
import { withDb } from "@/lib/api/with-db";
import { isDemoRequest } from "@/lib/db/context";
import { getBrokerLoginLabel } from "@/lib/db/queries/broker-connections";
import {
  getOrCreateBrokerImportToken,
  rotateBrokerImportToken,
} from "@/lib/db/queries/broker-token";
import { brokerInstallUrl } from "@/lib/portfolio/broker-install";
import { getConnector } from "@/lib/portfolio/connector";

// The per-user broker import token + everything the import UI needs to render:
// the broker display name, the userscript install URL, the broker's order-history
// URL (for "open / sync"), and the first-time login URL. GET mints the token on
// first use; POST rotates it (invalidating any installed userscript). 404 when no
// broker is configured (UI hides the panel) or in a demo session.
//
// Whoever holds the token can post orders into the user's ledger long after the
// session is gone, so showing or replacing it needs a recent sign-in. The panel's
// names and links come from the connectors route, which needs none.

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  // `?c=` picks a specific broker when several are configured; absent → first.
  const connectorId = new URL(req.url).searchParams.get("c")?.trim() || undefined;
  const connector = await getConnector(connectorId);
  if (!connector) return NextResponse.json({ error: "not_configured" }, { status: 404 });

  return withDb(async () => {
    if (isDemoRequest()) return NextResponse.json({ error: "not_available" }, { status: 404 });
    const refused = await refuseOldSignIn();
    if (refused) return refused;
    // The install URL carries the token in its path, so mint the token first.
    const token = getOrCreateBrokerImportToken();
    return NextResponse.json({
      id: connector.id,
      token,
      displayName: connector.displayName,
      accountLabel: getBrokerLoginLabel(connector.sourceTag),
      installUrl: brokerInstallUrl(req, token),
      openUrl: connector.openUrl ?? null,
      loginUrl: connector.loginUrl ?? connector.openUrl ?? null,
    });
  });
}

export function POST() {
  return withDb(async () => {
    if (isDemoRequest()) return NextResponse.json({ error: "not_available" }, { status: 404 });
    const refused = await refuseOldSignIn();
    if (refused) return refused;
    return NextResponse.json({ token: rotateBrokerImportToken() });
  });
}
