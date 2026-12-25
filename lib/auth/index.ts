import "server-only";
import { cimd } from "@better-auth/cimd";
import { fetchClientMetadataResource } from "@better-auth/cimd/node";
import { mcp } from "@better-auth/mcp";
import { passkey } from "@better-auth/passkey";
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { APIError, createAuthMiddleware, getSessionFromCtx } from "better-auth/api";
import { jwt } from "better-auth/plugins";
import { and, eq, inArray } from "drizzle-orm";
import { clientIp } from "@/lib/api/rate-limit";
import { appDb, appSqlite, marketDb, marketSqlite } from "@/lib/db/client";
import { runWithDbContext } from "@/lib/db/context";
import {
  account as accountTable,
  passkey as passkeyTable,
  user as userTable,
} from "@/lib/db/schema";
import { disconnectEverything } from "@/lib/mcp/connected-apps";
import { MCP_SCOPES } from "@/lib/mcp/scopes";
import { logSecurityEvent } from "@/lib/security-log";
import {
  PASSKEY_LOCKOUT_CODE,
  PASSKEY_LOCKOUT_MESSAGE,
  shouldAdoptOnLink,
  shouldBlockPasskeyRemoval,
  shouldBlockUnlink,
  shouldResetEmailOnUnlink,
  UNLINK_LOCKOUT_CODE,
  unlinkLockoutMessage,
} from "./account-rules";
import { baseURL, mcpResource, mcpResourceProblem } from "./base-url";
import { FRESH_AGE_SECONDS, isFresh, NOT_FRESH_CODE } from "./fresh-session";
import { idTokenEmail } from "./id-token";
import { isMintedPlaceholder, isPlaceholderEmail, placeholderEmail } from "./placeholder-email";
import { socialProvidersConfig } from "./providers";
import { provisionNewUser } from "./provision";
import {
  endOldestSessions,
  MAX_NAME_LENGTH,
  MAX_PASSKEYS,
  sweepExpiredSignIns,
  trimProfile,
  trimUserAgent,
} from "./session-limits";
import { signUpRefusal } from "./sign-up-limits";
import { SIGN_UP_MESSAGES } from "./sign-up-messages";

const SOCIAL_PROVIDERS = ["google"];

/** Count the user's linked OAuth accounts (excludes the `credential` bootstrap row). */
function socialAccountCount(userId: string): number {
  return appDb
    .select({ id: accountTable.id })
    .from(accountTable)
    .where(and(eq(accountTable.userId, userId), inArray(accountTable.providerId, SOCIAL_PROVIDERS)))
    .all().length;
}

/** The ids of the user's registered passkeys. */
function passkeyIds(userId: string): string[] {
  return appDb
    .select({ id: passkeyTable.id })
    .from(passkeyTable)
    .where(eq(passkeyTable.userId, userId))
    .all()
    .map((row) => row.id);
}

function currentEmail(userId: string): string | undefined {
  return appDb
    .select({ email: userTable.email })
    .from(userTable)
    .where(eq(userTable.id, userId))
    .get()?.email;
}

/**
 * Make the account's email mirror its OAuth provider. Runs from the
 * `account.create` hook on every link. Adopts the provider's verified email
 * (from the Google id_token) onto the user row + marks it verified when this is
 * the account's **sole** OAuth provider — i.e. a passkey-first account linking
 * its first provider, OR a re-link after unlinking the previous one (the
 * unlink-A-then-link-B case). When a second provider is added alongside an
 * existing one, the first-adopted email stands.
 *
 * No-op for the `credential` bootstrap row. Email is unique, so a collision is
 * swallowed — the link still succeeds, the email just doesn't change.
 */
function adoptProviderEmail(account: {
  userId: string;
  providerId: string;
  idToken?: string | null;
}): void {
  const isSocial = SOCIAL_PROVIDERS.includes(account.providerId);
  const current = currentEmail(account.userId);
  const isSoleProvider = socialAccountCount(account.userId) === 1; // includes the just-created row
  if (
    !shouldAdoptOnLink({
      isSocial,
      currentIsPlaceholder: isPlaceholderEmail(current),
      isSoleProvider,
    })
  ) {
    return;
  }
  const { email, verified } = idTokenEmail(account.idToken);
  if (!email || !verified || isPlaceholderEmail(email)) return;
  if (current && email.toLowerCase() === current.toLowerCase()) return;
  try {
    appDb
      .update(userTable)
      .set({ email: email.toLowerCase(), emailVerified: true, updatedAt: new Date() })
      .where(eq(userTable.id, account.userId))
      .run();
  } catch (e) {
    // Unique-collision (the email already belongs to another account) or any
    // write error: leave the email unchanged. The provider is still linked and
    // usable for sign-in.
    console.warn("[auth] could not adopt provider email", e);
  }
}

/**
 * Lockout backstop for unlinking an OAuth provider (`account.delete.before`,
 * which throws to block the deletion). Refuses to remove a social provider
 * when it would leave the user with NO usable sign-in method — no passkey and no
 * other OAuth provider. The `credential` bootstrap row (random password, no UI)
 * is not usable, so it's never counted. This makes both signup origins behave
 * the same: with `allowUnlinkingAll: true`, better-auth's own last-row guard is
 * off, and this enforces the real rule (and guards the raw API, not just the UI).
 */
function blocksUnlinkLockout(account: { userId: string; providerId: string }): boolean {
  return shouldBlockUnlink({
    isSocial: SOCIAL_PROVIDERS.includes(account.providerId),
    otherSocialCount: socialAccountCount(account.userId) - 1, // exclude the row being deleted
    passkeyCount: passkeyIds(account.userId).length,
  });
}

/**
 * The same backstop for removing a passkey. The plugin deletes the row without
 * running database hooks, so this is checked as the request comes in. An id that
 * isn't the user's is left for the endpoint to refuse.
 */
function blocksPasskeyLockout(userId: string, passkeyId: unknown): boolean {
  const ids = passkeyIds(userId);
  if (!ids.some((id) => id === passkeyId)) return false;
  return shouldBlockPasskeyRemoval({
    otherPasskeyCount: ids.length - 1,
    socialCount: socialAccountCount(userId),
  });
}

/**
 * Mirror an unlink: when the **last** OAuth provider is removed, the account has
 * no provider-backed email anymore, so reset it to an emailless placeholder
 * (`account.delete.after`). Keeps the displayed email honest — it always
 * reflects a currently-linked verified provider, or nothing.
 */
function resetEmailIfNoProvider(account: { userId: string; providerId: string }): void {
  const current = currentEmail(account.userId);
  if (
    !shouldResetEmailOnUnlink({
      isSocial: SOCIAL_PROVIDERS.includes(account.providerId),
      remainingSocialCount: socialAccountCount(account.userId),
      currentIsPlaceholder: isPlaceholderEmail(current),
    })
  ) {
    return;
  }
  try {
    appDb
      .update(userTable)
      .set({ email: placeholderEmail(), emailVerified: false, updatedAt: new Date() })
      .where(eq(userTable.id, account.userId))
      .run();
  } catch (e) {
    console.warn("[auth] could not reset email after unlinking last provider", e);
  }
}

/** Write the security-log line for an auth call that changes who can get in, if it is one. */
function logAuthEvent(
  path: string,
  returned: unknown,
  who: { newUserId?: string; userId?: string; accepted: boolean },
): void {
  // better-auth answers a redirect by throwing it; a refused Google sign-in is one
  // too, with the reason in its address.
  const answer = returned instanceof APIError ? returned : null;
  const location = new Headers(answer?.headers as HeadersInit | undefined).get("location") ?? "";
  const failed = (answer?.statusCode ?? 200) >= 400 || /[?&]error=/.test(location);
  const outcome = failed ? "failed" : "ok";
  const method = path.startsWith("/callback/") ? "google" : "passkey";
  if (path === "/passkey/verify-authentication" || path.startsWith("/callback/")) {
    // A callback without a new session linked a provider, which has its own line.
    if (who.newUserId) logSecurityEvent("sign_in", { userId: who.newUserId, detail: method });
    else if (failed) logSecurityEvent("sign_in", { outcome: "failed", detail: method });
  } else if (path === "/sign-up/email") {
    logSecurityEvent("account_created", { outcome, userId: who.newUserId, detail: "passkey" });
  } else if (path === "/passkey/verify-registration") {
    logSecurityEvent("passkey_added", { outcome, userId: who.userId });
  } else if (path === "/passkey/delete-passkey") {
    logSecurityEvent("passkey_removed", { outcome, userId: who.userId });
  } else if (path === "/revoke-sessions") {
    logSecurityEvent("sign_out_everywhere", { outcome, userId: who.userId });
  } else if (path === "/oauth2/consent" && who.accepted) {
    logSecurityEvent("app_connected", { outcome, userId: who.userId });
  }
}

/** Where a user approves an app. */
const CONSENT_PAGE = "/oauth/consent";

/**
 * Log a connection code handed to an already approved app without its consent
 * screen. (One issued by that screen is logged as `app_connected`.)
 */
function logCodeWithoutConsent(
  verification: { value: string },
  request: Request | undefined | null,
): void {
  if (!verification.value.includes('"authorization_code"')) return;
  if (request && new URL(request.url).pathname.endsWith("/oauth2/consent")) return;
  try {
    const code = JSON.parse(verification.value) as { type?: unknown; userId?: string };
    if (code.type !== "authorization_code") return;
    logSecurityEvent("app_reconnected", { userId: code.userId, detail: "no consent screen" });
  } catch {
    // Not an authorization code.
  }
}

function rpName(): string {
  return process.env.AUTH_RP_NAME ?? "Macrotide";
}

function rpId(): string | undefined {
  return process.env.AUTH_RP_ID;
}

function origins(): string[] {
  // The dev origin only outside production, where a page on a visitor's own
  // machine has no business here. The app's own origin is last (see `origin` below).
  const app = baseURL();
  const dev = "http://localhost:3000";
  return process.env.NODE_ENV === "production" || app === dev ? [app] : [dev, app];
}

// Dev fallback so `npm run dev` works without setup. Long enough to clear
// better-auth's 32-char length warning, but still dictionary words so the
// entropy warning fires as a reminder. In production, AUTH_SECRET is required.
const DEV_FALLBACK_SECRET = "macrotide-dev-fallback-not-for-production-32chars-min";

function authSecret(): string {
  const s = process.env.AUTH_SECRET;
  if (s) return s;
  if (process.env.NODE_ENV === "production") {
    throw new Error(
      "AUTH_SECRET must be set in production. Generate with `openssl rand -base64 32`.",
    );
  }
  return DEV_FALLBACK_SECRET;
}

/**
 * better-auth singleton. Routes are exposed at `/api/auth/[...all]` via the
 * `auth.handler` re-export. The auth tables (user/session/account/…) live in
 * app.db, so the drizzle adapter points at the app handle.
 *
 * Auth is required by default. Set `AUTH_DISABLED=1` to opt out (single-user
 * dev only — see [SECURITY.md](../../SECURITY.md)).
 */
export const auth = betterAuth({
  appName: rpName(),
  baseURL: baseURL(),
  database: drizzleAdapter(appDb, { provider: "sqlite" }),
  secret: authSecret(),
  trustedOrigins: origins(),
  // Endpoints nothing here uses, each of which would give a caller something the
  // app never offers:
  //   - `/token` (the JWT plugin) turns any browser session into a bearer token;
  //     MCP access tokens come only from the OAuth flow (`/oauth2/token`);
  //   - the password ones: there is no password sign-in (see emailAndPassword);
  //   - `/get-access-token` and `/refresh-token` hand out the user's Google token;
  //   - the consent ones bypass lib/mcp/connected-apps.ts, which also deletes the
  //     tokens a grant issued;
  //   - the public-client and end-session ones fetch the metadata document of any app
  //     a caller names, outside the limits in lib/mcp/oauth-limits.ts. The consent
  //     page reads the stored client itself, and without `openid` no app signs out
  //     through here.
  disabledPaths: [
    "/token",
    "/sign-in/email",
    "/change-password",
    "/verify-password",
    "/get-access-token",
    "/refresh-token",
    "/oauth2/delete-consent",
    "/oauth2/update-consent",
    "/oauth2/public-client",
    "/oauth2/public-client-prelogin",
    "/oauth2/end-session",
    "/oauth2/end-session/confirm",
  ],
  // The token endpoints have their own limits (lib/mcp/oauth-limits.ts). The library's
  // default counts per address, which many users of a hosted app share.
  rateLimit: { customRules: { "/oauth2/token": false, "/oauth2/revoke": false } },
  // The limiter and session records read the visitor's address from the header the
  // proxy in front sets, as lib/api/rate-limit.ts does. An IPv6 user holds a whole
  // /64, so it counts as one address.
  advanced: {
    ipAddress: {
      ipAddressHeaders: ["cf-connecting-ip", "x-forwarded-for"],
      ipv6Subnet: 64,
    },
  },
  hooks: {
    // Passkey signup claims no email: the only address this endpoint takes is the
    // placeholder the login page mints (ADR 0001).
    before: createAuthMiddleware(async (ctx) => {
      if (ctx.path === "/sign-up/email" && !isMintedPlaceholder(ctx.body?.email)) {
        throw new APIError("FORBIDDEN", {
          code: "EMAIL_SIGNUP_DISABLED",
          message: "Create an account with a passkey or with Google.",
        });
      }
      if (ctx.path === "/passkey/verify-registration" || ctx.path === "/passkey/update-passkey") {
        const { name } = (ctx.body ?? {}) as { name?: unknown };
        if (typeof name === "string" && name.trim().length > MAX_NAME_LENGTH) {
          throw new APIError("BAD_REQUEST", {
            code: "NAME_TOO_LONG",
            message: `Use a name of up to ${MAX_NAME_LENGTH} characters.`,
          });
        }
        const current = await getSessionFromCtx(ctx);
        if (
          ctx.path === "/passkey/verify-registration" &&
          current &&
          passkeyIds(current.user.id).length >= MAX_PASSKEYS
        ) {
          throw new APIError("BAD_REQUEST", {
            code: "TOO_MANY_PASSKEYS",
            message: `You have ${MAX_PASSKEYS} passkeys. Remove one you no longer use first.`,
          });
        }
      }
      // better-auth asks for a recent sign-in itself when a passkey is added or a
      // provider unlinked. These give, or take away, a way in just the same. The app
      // never calls `continue`, which carries on with a signed request that may have
      // been let through while the sign-in was still recent.
      const accepts = (ctx.body as { accept?: unknown } | undefined)?.accept === true;
      if (
        ctx.path === "/link-social" ||
        ctx.path === "/passkey/delete-passkey" ||
        ctx.path === "/oauth2/continue" ||
        (ctx.path === "/oauth2/consent" && accepts)
      ) {
        const current = await getSessionFromCtx(ctx);
        if (current && !isFresh(current.session.createdAt)) {
          throw new APIError("FORBIDDEN", {
            code: NOT_FRESH_CODE,
            message: "Sign in again to continue.",
          });
        }
        if (
          current &&
          ctx.path === "/passkey/delete-passkey" &&
          blocksPasskeyLockout(current.user.id, (ctx.body as { id?: unknown } | undefined)?.id)
        ) {
          throw new APIError("BAD_REQUEST", {
            code: PASSKEY_LOCKOUT_CODE,
            message: PASSKEY_LOCKOUT_MESSAGE,
          });
        }
      }
    }),
    after: createAuthMiddleware(async (ctx) => {
      // "Sign out everywhere" ends every way in but signing in again, and apps and
      // keys are ways in.
      if (
        ctx.path === "/revoke-sessions" &&
        !(ctx.context.returned instanceof APIError) &&
        ctx.context.session
      ) {
        disconnectEverything(ctx.context.session.user.id);
      }
      logAuthEvent(ctx.path, ctx.context.returned, {
        newUserId: ctx.context.newSession?.user.id,
        userId: ctx.context.session?.user.id,
        accepted: (ctx.body as { accept?: unknown } | undefined)?.accept === true,
      });
    }),
  },
  // Email/password is enabled ONLY to bootstrap passkey signup.
  // createAccountWithPasskey() in app/(auth)/login/page.tsx calls
  // authClient.signUp.email() to create the user record and obtain a session,
  // then immediately calls authClient.passkey.addPasskey() — passkey remains
  // the only real login method because no password sign-in UI is exposed and
  // the signup flow sets a random unknowable password.
  // Sign-up takes only a minted placeholder address (`hooks.before`) and password
  // sign-in is off (`disabledPaths`).
  //
  // INVARIANT (guarded by lib/auth/no-reset-flow.test.ts): do NOT wire a
  // password-reset / "forgot password" flow (sendResetPassword, etc.) while this
  // is enabled — the credential path is intentionally inert (random password, no
  // password-login UI), and a reset flow would make it a real, attacker-usable
  // login that bypasses passkeys. Disable password sign-in first.
  emailAndPassword: { enabled: true },
  // OAuth. Registered only when GOOGLE_CLIENT_ID/SECRET are both present;
  // otherwise this is `{}` and the app runs passkey-only.
  socialProviders: socialProvidersConfig(),
  account: {
    // Account linking, hardened against pre-registration takeover (#98).
    //
    // Implicit linking stays ON: a sign-in that matches an existing account by
    // email is auto-merged — but ONLY when BOTH sides are proven. So two
    // *verified* methods on the same address (e.g. Google and a future magic
    // link) unify into one account with no manual step.
    //
    // Two guards make "both sides proven" hold, and they are the whole security
    // story here:
    //   1. No `trustedProviders`. That list would bypass the *incoming*
    //      provider's `email_verified` requirement. We don't need it (Google
    //      asserts it) and omitting it means a future non-verifying IdP can
    //      never auto-link on an unproven email claim.
    //   2. better-auth's `requireLocalEmailVerified` guards the *local* side: a
    //      social sign-in is refused if it would link onto an existing
    //      UNVERIFIED account — exactly the pre-registration takeover vector
    //      (attacker pre-registers victim@ unverified, victim's real Google
    //      later tries to merge in). It defaults to `true` and is slated to
    //      become unconditional, so we rely on the default rather than pin the
    //      deprecated option. DO NOT set it to `false`, and DO NOT add
    //      `trustedProviders`, without re-reading docs/explanation/decisions/0001.
    //
    // This is safe because no signup path lets anyone claim an unproven email
    // (ADR 0001): passkey signup is emailless (synthetic placeholder), OAuth
    // signup proves the address — so there is no attacker-controllable,
    // email-bearing account for a victim's identity to merge into. The in-app
    // path for a logged-in user to attach another provider is
    // `authClient.linkSocial()`, which links into *their own* session account.
    //
    // `allowDifferentEmails` is required because a passkey-first account's email
    // is a synthetic placeholder (./placeholder-email): linking a real provider
    // necessarily means the emails differ. It only relaxes the *explicit*
    // session-scoped link, not the implicit merge. `adoptProviderEmail` then
    // mirrors the provider's verified email onto the row.
    //
    // `allowUnlinkingAll` turns OFF better-auth's last-account-row guard, which
    // counts the phantom `credential` bootstrap row and so blocks unlinking
    // inconsistently across signup origins. We enforce the real rule — never
    // leave the user with zero USABLE methods — in the `account.delete` hooks
    // (blocksUnlinkLockout), which also reset the email on the last unlink
    // (resetEmailIfNoProvider).
    accountLinking: {
      enabled: true,
      allowDifferentEmails: true,
      allowUnlinkingAll: true,
    },
  },
  // New-account provisioning: default tier='public' + one seeded
  // bucket. Runs in an owner DB context stamped with the new user's id so the
  // bucket's user_id is set correctly (the auth route is not withDb-wrapped, so
  // there is no ambient request context here).
  databaseHooks: {
    user: {
      create: {
        // Every way to sign up creates its account here, so the limits on that are here.
        before: async (newUser, ctx) => {
          const headers = ctx?.request?.headers ?? ctx?.headers ?? new Headers();
          const refusal = signUpRefusal(clientIp({ headers }));
          if (refusal) {
            logSecurityEvent("sign_up_refused", { outcome: "failed", detail: refusal });
            throw new APIError(
              refusal === "sign_ups_busy" ? "TOO_MANY_REQUESTS" : "SERVICE_UNAVAILABLE",
              {
                code: refusal,
                message: SIGN_UP_MESSAGES[refusal],
              },
            );
          }
          return { data: { ...newUser, ...trimProfile(newUser) } };
        },
        after: async (newUser: { id: string }) => {
          await runWithDbContext(
            {
              appDb,
              appSqlite,
              marketDb,
              marketSqlite,
              isDemo: false,
              sessionId: "owner",
              userId: newUser.id,
            },
            () => provisionNewUser(newUser.id),
          );
        },
      },
      update: {
        before: async (patch) => ({
          data: { ...patch, ...trimProfile(patch) },
        }),
      },
    },
    session: {
      create: {
        before: async (newSession) => ({
          data: { ...newSession, userAgent: trimUserAgent(newSession.userAgent) },
        }),
        after: async (newSession: { userId: string }) => {
          endOldestSessions(newSession.userId);
          sweepExpiredSignIns();
        },
      },
    },
    // Every authorization code passes here, whichever endpoint issued it.
    verification: {
      create: {
        after: async (verification: { value: string }, ctx) => {
          logCodeWithoutConsent(verification, ctx?.request);
          sweepExpiredSignIns();
        },
      },
    },
    // Keep the account's email mirroring its OAuth provider, and keep unlinking
    // from locking anyone out. See adoptProviderEmail / blocksUnlinkLockout /
    // resetEmailIfNoProvider above.
    account: {
      create: {
        after: async (newAccount: {
          userId: string;
          providerId: string;
          idToken?: string | null;
        }) => {
          adoptProviderEmail(newAccount);
          if (SOCIAL_PROVIDERS.includes(newAccount.providerId)) {
            logSecurityEvent("provider_linked", {
              userId: newAccount.userId,
              detail: newAccount.providerId,
            });
          }
        },
      },
      delete: {
        // Backstop: refuse an unlink that would leave no usable sign-in method.
        // Throw rather than return false: better-auth answers a skipped delete
        // with `{status: true}`, so the caller would be told it worked. It also
        // aborts better-auth's other account deletes (deleteUser, magic-link /
        // email-OTP account cleanup); re-check this before enabling either.
        before: async (acct: { userId: string; providerId: string }) => {
          if (blocksUnlinkLockout(acct)) {
            throw new APIError("BAD_REQUEST", {
              code: UNLINK_LOCKOUT_CODE,
              message: unlinkLockoutMessage(),
            });
          }
        },
        // When the last provider goes, the email is no longer provider-backed —
        // reset it to an emailless placeholder.
        after: async (acct: { userId: string; providerId: string }) => {
          resetEmailIfNoProvider(acct);
          logSecurityEvent("provider_unlinked", { userId: acct.userId, detail: acct.providerId });
        },
      },
    },
  },
  session: {
    expiresIn: 60 * 60 * 24 * 30, // 30 days
    updateAge: 60 * 60 * 24, // refresh once per day
    freshAge: FRESH_AGE_SECONDS,
  },
  plugins: [
    passkey({
      rpName: rpName(),
      ...(rpId() ? { rpID: rpId() } : {}),
      origin: origins()[origins().length - 1],
    }),
    ...mcpPlugins(),
  ],
});

/**
 * The OAuth authorization server for MCP clients, or nothing when the public
 * URL can't serve MCP (see `mcpResourceProblem`): then connected apps are off
 * and the rest of the app runs as usual.
 */
function mcpPlugins() {
  const problem = mcpResourceProblem();
  if (problem) {
    console.warn(`[auth] Connected apps (MCP) are off: ${problem}.`);
    return [];
  }
  return [
    // Signing keys (and the public `/jwks`) for MCP access tokens. No
    // `set-auth-jwt` header on ordinary requests.
    jwt({ disableSettingJwtHeader: true }),
    // OAuth 2.1 authorization server for MCP clients (Claude, Codex, …). Tokens
    // are audience-bound to the MCP endpoint and verified by app/mcp.
    // Access tokens are signed JWTs that cannot be revoked, so they live 15
    // minutes and the MCP route also requires a live consent row per request.
    // No `openid` scope: this is a plain OAuth server, not an identity provider.
    mcp({
      loginPage: "/login",
      consentPage: CONSENT_PAGE,
      // An app the user already approved gets its code without the consent screen,
      // so an older session is sent to that screen first: allowing the app there
      // needs a recent sign-in (`hooks.before`). The provider checks this on every
      // way to a code (authorize, continue, resuming after sign-in), and answers
      // `prompt=none` with an error.
      postLogin: {
        page: CONSENT_PAGE,
        shouldRedirect: ({ session }) => !isFresh(session.createdAt),
        consentReferenceId: () => undefined,
      },
      resource: mcpResource(),
      scopes: [...MCP_SCOPES],
      accessTokenExpiresIn: 15 * 60,
      // A user signs in and approves; no machine-only client_credentials grant.
      grantTypes: ["authorization_code", "refresh_token"],
      // The plugin's own token/revoke limits are per IP, which would throttle a
      // hosted client (Claude) refreshing every user's tokens from one shared
      // range. app/api/auth/[...all]/route.ts limits those paths per grant
      // under a per-IP and a process-wide ceiling instead.
      rateLimit: { token: false, revoke: false },
      // Clients arrive only by Client ID Metadata Document. Nobody registers,
      // edits, lists or deletes clients through the plugin's admin endpoints:
      // without this hook any signed-in user could create a client with a
      // borrowed name and their own redirect URI.
      clientPrivileges: async () => false,
    }),
    // Clients register by Client ID Metadata Document: the client_id is an
    // HTTPS URL the client controls. Open dynamic registration stays off. The
    // Node fetcher only reaches public addresses and never follows redirects.
    cimd({
      fetchClientMetadataResource,
      metadataProfile: "mcp-2026-07-28",
    }),
  ] as const;
}

export type Auth = typeof auth;
