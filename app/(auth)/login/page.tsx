import { eq } from "drizzle-orm";
import { redirect } from "next/navigation";
import {
  connectingAppLabel,
  isOAuthAuthorizeQuery,
  oauthContinueUrl,
  requiresFreshSignIn,
} from "@/lib/auth/oauth-continue";
import { getSessionUser, isAuthRequired } from "@/lib/auth/session";
import { appDb } from "@/lib/db/client";
import { oauthClient } from "@/lib/db/schema";
import { hostOf } from "@/lib/mcp/connected-apps";
import LoginClient from "./LoginClient";

// Server-side guard: a signed-in user hitting /login is bounced to the app
// before any login UI renders (no client-side flash). The post-OAuth passkey
// prompt is the one exception — that flow lands on /login?passkey=prompt while
// already authenticated, and must be allowed through to offer passkey setup.
// Demo sessions are intentionally NOT redirected: demo is a cookie, not an auth
// session, and /login is the path to convert a demo user into a real account.
// A signed-in user who arrives mid-authorization (an app connecting to their
// account) resumes that authorization instead of opening the dashboard.
export default async function LoginPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = await searchParams;
  const passkey = typeof params.passkey === "string" ? params.passkey : undefined;
  if (isAuthRequired() && passkey !== "prompt") {
    const user = await getSessionUser();
    if (user) {
      const query = new URLSearchParams();
      for (const [key, value] of Object.entries(params)) {
        for (const v of Array.isArray(value) ? value : value === undefined ? [] : [value]) {
          query.append(key, v);
        }
      }
      // A client that asked for a fresh sign-in gets the login screen anyway.
      if (!requiresFreshSignIn(query)) redirect(oauthContinueUrl(query) ?? "/");
    }
  }
  // Name the app that's connecting, by its own name and the host it can't fake.
  let connectingApp: string | null = null;
  const q = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    for (const v of Array.isArray(value) ? value : value === undefined ? [] : [value])
      q.append(key, v);
  }
  const clientId = q.get("client_id");
  if (clientId && isOAuthAuthorizeQuery(q)) {
    const client = appDb
      .select({ name: oauthClient.name })
      .from(oauthClient)
      .where(eq(oauthClient.clientId, clientId))
      .get();
    connectingApp = connectingAppLabel(client?.name, hostOf(clientId));
  }
  return <LoginClient connectingApp={connectingApp} />;
}
