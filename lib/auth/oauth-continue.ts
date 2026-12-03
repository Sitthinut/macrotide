// Resuming an OAuth authorization after sign-in.
//
// When an MCP client starts an authorization and the user isn't signed in,
// better-auth's OAuth provider sends the browser to /login with a signed copy of
// the authorization request in the query. After the user signs in (passkey,
// Google, or a new account), the login screen sends the browser back to the
// authorize endpoint with the original request, minus the signing fields;
// authorize then re-checks everything (client, redirect URI, PKCE, scopes) and
// moves on to the consent screen. The target is always a same-origin path, so
// this can't be used as an open redirect. Pure, so the server page and the
// client component share it.

/** Fields better-auth adds when it signs the query; not part of the request. */
const SIGNING_PARAMS = new Set(["sig", "exp", "ba_iat", "ba_pl", "ba_param"]);

export const AUTHORIZE_PATH = "/api/auth/oauth2/authorize";

/** True when this query is a signed OAuth authorization request. */
export function isOAuthAuthorizeQuery(params: URLSearchParams): boolean {
  return params.has("sig") && params.has("client_id") && params.has("response_type");
}

/**
 * True when the client asked for a fresh sign-in (`prompt=login`, or any
 * `max_age`): an existing session must not satisfy it, so the login screen is
 * shown even to a signed-in user, and resumes only after they sign in again.
 * Any `max_age` counts, which is stricter than comparing it to the session age.
 */
export function requiresFreshSignIn(params: URLSearchParams): boolean {
  if (params.has("max_age")) return true;
  return (params.get("prompt") ?? "").split(" ").includes("login");
}

/**
 * The authorize URL to resume after sign-in, or null when the query isn't an
 * OAuth authorization request. Drops `prompt=login`, `prompt=create` and
 * `max_age`, which the user has just satisfied by signing in or making an account
 * (keeping them would loop back here).
 */
export function oauthContinueUrl(params: URLSearchParams): string | null {
  if (!isOAuthAuthorizeQuery(params)) return null;
  const next = new URLSearchParams();
  for (const [key, value] of params) {
    if (SIGNING_PARAMS.has(key) || key === "max_age") continue;
    if (key === "prompt") {
      const rest = value
        .split(" ")
        .filter((p) => p && p !== "login" && p !== "create")
        .join(" ");
      if (rest) next.append(key, rest);
      continue;
    }
    next.append(key, value);
  }
  return `${AUTHORIZE_PATH}?${next.toString()}`;
}

/** True for a loopback host (with or without a port): a native app on this computer. */
export function isLoopbackHost(host: string | null | undefined): boolean {
  return Boolean(host && /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(host));
}

/**
 * How the sign-in screen names a connecting app: its own name, else the host
 * of its identity URL. The consent screen shows that host on its own line,
 * since it's the part an app can't fake.
 */
export function connectingAppLabel(
  name: string | null | undefined,
  host: string | null,
): string | null {
  return name || host;
}
