import { eq } from "drizzle-orm";
import { notFound, redirect } from "next/navigation";
import { mcpEnabled } from "@/lib/auth/base-url";
import { getSessionUser } from "@/lib/auth/session";
import { appDb } from "@/lib/db/client";
import { oauthClient } from "@/lib/db/schema";
import { hostOf, liveGrant } from "@/lib/mcp/connected-apps";
import { MCP_EDIT_SCOPE, MCP_WRITE_SCOPE, SCOPE_LABELS } from "@/lib/mcp/scopes";
import ConsentClient from "./ConsentClient";

// OAuth consent for an app connecting to the user's account (an MCP client).
// better-auth's OAuth provider sends the browser here with a signed copy of the
// authorization request; ConsentClient posts the user's answer back with it.
// What the screen shows comes from the server, not the client app: the host of
// the client's identity URL (which it can't fake) next to the name it gives
// itself, and the host the browser will be sent back to.
export const dynamic = "force-dynamic";

export default async function ConsentPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  // Connected apps are off on this instance (its public URL isn't HTTPS).
  if (!mcpEnabled()) notFound();
  const raw = await searchParams;
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(raw)) {
    for (const v of Array.isArray(value) ? value : value === undefined ? [] : [value]) {
      params.append(key, v);
    }
  }

  const user = await getSessionUser();
  // Signed out (e.g. the session expired mid-flow): sign in, then resume.
  if (!user) redirect(`/login?${params.toString()}`);

  const clientId = params.get("client_id") ?? "";
  const client = clientId
    ? appDb
        .select({ name: oauthClient.name })
        .from(oauthClient)
        .where(eq(oauthClient.clientId, clientId))
        .get()
    : undefined;
  const requested = (params.get("scope") ?? "").split(" ").filter(Boolean);
  // What the app can see first; "stay connected" (offline_access) last.
  const scopes = requested
    .filter((s) => SCOPE_LABELS[s])
    .sort((a, b) => Number(a === "offline_access") - Number(b === "offline_access"))
    .map((scope) => ({ scope, label: SCOPE_LABELS[scope] }));

  // What this user lets this same app do now, so connecting it again keeps that.
  const allowed = clientId ? liveGrant(user.id, clientId)?.scopes : undefined;

  return (
    <ConsentClient
      appName={client?.name ?? null}
      appHost={hostOf(clientId)}
      returnHost={hostOf(params.get("redirect_uri"))}
      scopes={scopes}
      canAdd={allowed?.has(MCP_WRITE_SCOPE) ?? false}
      canEdit={allowed?.has(MCP_EDIT_SCOPE) ?? false}
      userId={user.id}
      userName={user.name}
      known={Boolean(client)}
    />
  );
}
