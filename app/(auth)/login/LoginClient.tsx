"use client";

import { useRouter, useSearchParams } from "next/navigation";
import { Suspense, useEffect, useMemo, useState } from "react";
import { PasskeyIcon, ProviderIcon } from "@/components/ProviderIcon";
import { clearDemoSession } from "@/lib/auth/clear-demo";
import { authClient, signIn, useSession } from "@/lib/auth/client";
import { oauthContinueUrl, requiresFreshSignIn } from "@/lib/auth/oauth-continue";
import { oauthErrorMessage } from "@/lib/auth/oauth-errors";
import { placeholderEmail } from "@/lib/auth/placeholder-email";
import {
  BrandLockup,
  card,
  consentNote,
  demoBtn,
  errBanner,
  fieldError,
  footer,
  ghost,
  hint,
  input,
  legalLink,
  methodBtn,
  primary,
  rule,
  shell,
  tagline,
  textLink,
} from "../auth-card";
import { Turnstile } from "./Turnstile";
// Pull in the marketing tokens (warm `--bg`, `--line`, radii) so the login card
// sits on the same ground as the landing. Scoped to `.mt-landing-root`, applied
// on the shell below — see `shell`.
import "@/components/landing.css";

type Mode = "intro" | "signup";

interface AuthConfig {
  providers: { google: boolean };
  turnstile: { enabled: boolean; siteKey: string | null };
}

// Map WebAuthn ceremony failures to friendly copy. Returns null for anything
// that isn't a recognized passkey error, so callers fall back to the original
// message (e.g. a real "email already registered" signup error). A cancelled
// prompt surfaces a raw DOMException ("The operation either timed out or was
// not allowed…") which we never want to show verbatim.
function passkeyErrorMessage(e: unknown): string | null {
  const name = e instanceof Error ? e.name : "";
  // User dismissed the OS/browser prompt, or it timed out — an intent, not a bug.
  if (name === "NotAllowedError" || name === "AbortError") {
    return "Passkey prompt was cancelled or timed out — please try again.";
  }
  // The authenticator already holds a passkey for this account.
  if (name === "InvalidStateError") {
    return "A passkey already exists for this account on this device.";
  }
  return null;
}

// useSearchParams requires a Suspense boundary in Next 15 app router.
export default function LoginClient({ connectingApp = null }: { connectingApp?: string | null }) {
  return (
    <Suspense fallback={null}>
      <LoginInner connectingApp={connectingApp} />
    </Suspense>
  );
}

// localStorage flag: once the user dismisses the post-OAuth "add a passkey"
// offer, don't nag them again on this device.
const PASSKEY_PROMPT_DISMISSED = "mt_passkey_prompt_dismissed";

function LoginInner({ connectingApp }: { connectingApp: string | null }) {
  const router = useRouter();
  const searchParams = useSearchParams();
  const { data: session } = useSession();
  // Reactive passkey list — used to skip the post-OAuth passkey offer for users
  // who already have one.
  const passkeyState = authClient.useListPasskeys();
  const [mode, setMode] = useState<Mode>("intro");
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  // Demo-specific loading, so the "Explore the demo" label doesn't flip to
  // "Loading the demo…" when another action (Google, passkey) sets `busy`.
  const [demoLoading, setDemoLoading] = useState(false);
  // Set after email signup creates the account+session but before its passkey
  // exists. Blocks the redirect-on-session effect (the account is unusable
  // without a passkey — random password, no OAuth) so a cancelled WebAuthn
  // prompt lands on a mandatory retry screen, not the dashboard.
  const [pendingPasskey, setPendingPasskey] = useState(false);
  // Per-field validation messages for the signup form, shown inline under each
  // input on submit and cleared as the user edits that field.
  const [fieldErrors, setFieldErrors] = useState<{
    name?: string;
    turnstile?: string;
  }>({});
  const [error, setError] = useState<string | null>(null);
  const [config, setConfig] = useState<AuthConfig | null>(null);
  const [turnstileToken, setTurnstileToken] = useState<string | null>(null);
  // Decision for the optional post-OAuth passkey offer: false until the effect
  // below confirms the user has no passkey and hasn't dismissed it. Keeps the
  // localStorage read out of render (hydration-safe) and avoids flashing the
  // offer to users who'll be skipped past it.
  const [showOptionalOffer, setShowOptionalOffer] = useState(false);

  // After OAuth sign-in we redirect back to /login?passkey=prompt to offer
  // registering a passkey on this device. Detect that here.
  const passkeyPrompt = searchParams.get("passkey") === "prompt";

  // An app connecting to this account (an MCP client's OAuth authorization)
  // sent the user here to sign in. After sign-in, resume that authorization
  // (→ consent screen) instead of opening the dashboard.
  const continueUrl = useMemo(
    () => oauthContinueUrl(new URLSearchParams(searchParams.toString())),
    [searchParams],
  );
  const isConnecting = continueUrl !== null;
  // The app asked for a fresh sign-in: an existing session doesn't count, so
  // don't auto-continue on it; the sign-in handlers continue after signing in.
  const freshSignIn = useMemo(
    () => isConnecting && requiresFreshSignIn(new URLSearchParams(searchParams.toString())),
    [isConnecting, searchParams],
  );

  // A refused OAuth sign-in lands back here as `?error=<code>` (see
  // signInSocial's errorCallbackURL). Surface friendly copy once on mount.
  const oauthErrorCode = searchParams.get("error");
  useEffect(() => {
    const msg = oauthErrorMessage(oauthErrorCode);
    if (msg) setError(msg);
  }, [oauthErrorCode]);

  // Load which providers + bot-protection the server has configured.
  useEffect(() => {
    fetch("/api/auth-config")
      .then((r) => (r.ok ? r.json() : null))
      .then((c: AuthConfig | null) => c && setConfig(c))
      .catch(() => {});
  }, []);

  // Already signed in? Skip the login screen — unless we're prompting for a
  // passkey after a fresh OAuth sign-in. Skip while `busy`: during account
  // creation, signUp.email() auto-signs-in and flips `session` before the
  // following addPasskey() can run, so a redirect here would preempt the
  // WebAuthn prompt. The active handler does its own redirect once done.
  useEffect(() => {
    if (session?.user && !passkeyPrompt && !pendingPasskey && !busy && !freshSignIn) {
      // Drop any stale demo session before bouncing into the dashboard so a
      // returning demo-then-login user doesn't carry the cookie. Best-effort.
      clearDemoSession();
      if (continueUrl) window.location.assign(continueUrl);
      else router.replace("/");
    }
  }, [session, router, passkeyPrompt, pendingPasskey, busy, continueUrl, freshSignIn]);

  // Post-OAuth passkey offer: show it only when the user has NO passkey yet and
  // hasn't dismissed it before — otherwise it nags on every OAuth sign-in. Skip
  // straight into the app in those cases. (pendingPasskey is the mandatory
  // post-signup path and is never skipped here.)
  useEffect(() => {
    if (!passkeyPrompt || pendingPasskey || !session?.user || busy) return;
    if (passkeyState.isPending) return; // wait for the list before deciding
    const hasPasskey = (passkeyState.data?.length ?? 0) > 0;
    const dismissed =
      typeof window !== "undefined" &&
      window.localStorage.getItem(PASSKEY_PROMPT_DISMISSED) === "1";
    if (hasPasskey || dismissed) {
      clearDemoSession();
      router.replace("/");
    } else {
      setShowOptionalOffer(true);
    }
  }, [
    passkeyPrompt,
    pendingPasskey,
    session,
    busy,
    passkeyState.isPending,
    passkeyState.data,
    router,
  ]);

  // Header sent on the email account-creation POST so the server-side Turnstile
  // gate can verify it. Empty when Turnstile isn't configured (dev bypass).
  function turnstileHeaders(): Record<string, string> {
    return turnstileToken ? { "x-turnstile-token": turnstileToken } : {};
  }

  async function continueToApp() {
    await clearDemoSession();
    if (continueUrl) window.location.assign(continueUrl);
    else router.replace("/");
  }

  // "Skip for now" on the optional post-OAuth passkey offer: remember the
  // dismissal so it doesn't reappear on the next OAuth sign-in.
  async function dismissPasskeyPrompt() {
    try {
      window.localStorage.setItem(PASSKEY_PROMPT_DISMISSED, "1");
    } catch {
      // localStorage unavailable (private mode / blocked) — proceed anyway.
    }
    await continueToApp();
  }

  async function signInSocial(provider: "google") {
    setBusy(true);
    setError(null);
    try {
      const result = await signIn.social({
        provider,
        // Connecting an app: go straight back to its authorization.
        callbackURL: continueUrl ?? "/login?passkey=prompt",
        // If better-auth refuses the sign-in (e.g. the email already belongs to
        // an account created a different way, so it can't be auto-linked), it
        // redirects here with `?error=<code>` instead of better-auth's bare
        // error page. We translate the code to friendly copy below.
        errorCallbackURL: "/login",
      });
      if (result?.error) throw new Error(result.error.message ?? "sign in failed");
      // signIn.social triggers a redirect to the provider; nothing more to do.
    } catch (e) {
      setError(e instanceof Error ? e.message : "sign in failed");
      setBusy(false);
    }
  }

  async function addPasskeyAndContinue() {
    setBusy(true);
    setError(null);
    try {
      const addPk = await authClient.passkey.addPasskey({
        // WebAuthn user.name — the account identifier password managers display.
        // Use the person's name (matching signup); fall back to email.
        name: session?.user?.name ?? session?.user?.email ?? "Passkey",
      });
      if (addPk?.error) throw new Error(addPk.error.message ?? "passkey registration failed");
      setPendingPasskey(false);
      await continueToApp();
    } catch (e) {
      setError(
        passkeyErrorMessage(e) ?? (e instanceof Error ? e.message : "passkey registration failed"),
      );
      setBusy(false);
    }
  }

  async function startDemo() {
    setBusy(true);
    setDemoLoading(true);
    setError(null);
    try {
      const res = await fetch("/api/demo", { method: "POST" });
      if (!res.ok) throw new Error("demo start failed");
      router.replace("/");
    } catch (e) {
      setError(e instanceof Error ? e.message : "demo start failed");
      setBusy(false);
      setDemoLoading(false);
    }
  }

  async function signInPasskey() {
    setBusy(true);
    setError(null);
    try {
      const result = await signIn.passkey();
      if (result?.error) throw new Error(result.error.message ?? "sign in failed");
      await continueToApp();
    } catch (e) {
      setError(passkeyErrorMessage(e) ?? (e instanceof Error ? e.message : "sign in failed"));
      setBusy(false);
    }
  }

  async function createAccountWithPasskey(e: React.FormEvent) {
    e.preventDefault();
    // Inline validation: surface exactly what's missing/invalid per field rather
    // than leaving the user at an inert button.
    const errs: typeof fieldErrors = {};
    if (!name.trim()) errs.name = "Enter your name";
    if (!turnstileSatisfied) errs.turnstile = "Complete the verification first";
    if (Object.keys(errs).length > 0) {
      setFieldErrors(errs);
      return;
    }
    setFieldErrors({});
    setBusy(true);
    setError(null);
    try {
      // Step 1: create the user record. Passkey signup collects only a name, so
      // we mint a synthetic, non-deliverable placeholder email (the `user` row
      // requires a unique address — see lib/auth/placeholder-email). It's hidden
      // in the UI and gets replaced by a real verified address if the user later
      // links an OAuth provider. (addPasskey() needs a session, hence this
      // bootstrap first.)
      const signUp = await authClient.signUp.email({
        email: placeholderEmail(),
        name,
        // better-auth requires a password even though no password sign-in UI is
        // exposed. Generate a random one the user never sees.
        password: crypto.randomUUID() + crypto.randomUUID(),
        // Carry the Turnstile token so the server-side signup gate can verify
        // it. Bypassed server-side when Turnstile isn't configured.
        fetchOptions: { headers: turnstileHeaders() },
      });
      if (signUp?.error) throw new Error(signUp.error.message ?? "sign up failed");

      // The account + session now exist but there's no passkey yet — and no
      // password the user knows. Mark it pending so a cancelled WebAuthn prompt
      // can't slip into the dashboard via the redirect-on-session effect.
      setPendingPasskey(true);

      // Step 2: prompt the browser to create a passkey now that we have a
      // session cookie. Label it with the person's name (the placeholder email
      // must never surface in the authenticator / password manager).
      const addPk = await authClient.passkey.addPasskey({
        name,
      });
      if (addPk?.error) throw new Error(addPk.error.message ?? "passkey registration failed");

      setPendingPasskey(false);
      await continueToApp();
    } catch (err) {
      // Leave pendingPasskey set on failure: the account exists but has no
      // passkey, so we stay on the (mandatory) retry screen rather than redirect.
      // A cancelled WebAuthn prompt maps to friendly copy; a real signup error
      // (e.g. duplicate email) falls through to its own message.
      setError(passkeyErrorMessage(err) ?? (err instanceof Error ? err.message : "sign up failed"));
      setBusy(false);
    }
  }

  const hasOAuth = Boolean(config?.providers.google);
  // Turnstile must be solved before email account-creation when it's
  // configured. In dev (not configured) this is always satisfied.
  const turnstileSatisfied = !config?.turnstile.enabled || Boolean(turnstileToken);

  // While deciding whether to show the optional post-OAuth offer (passkey list
  // still loading, or about to redirect a user who already has one), render a
  // quiet shell rather than flashing the offer or the logged-out login screen.
  if (passkeyPrompt && !pendingPasskey && session?.user && !showOptionalOffer) {
    return <div className="mt-landing-root" style={shell} />;
  }

  // Passkey registration prompt. Two cases:
  //  - Post-OAuth: optional convenience — only shown when the user has no
  //    passkey yet and hasn't dismissed it (see showOptionalOffer); offers
  //    "Skip for now".
  //  - Post-email-signup (pendingPasskey): MANDATORY — the account has no
  //    password and no OAuth, so a passkey is the only way back in. No skip;
  //    a cancelled prompt stays here to retry.
  if ((showOptionalOffer || pendingPasskey) && session?.user) {
    return (
      <div className="mt-landing-root" style={shell}>
        <div style={card}>
          <BrandLockup asLink={false} />
          <div style={tagline}>
            {pendingPasskey
              ? "Almost done — create a passkey to finish setting up your account. It's how you'll sign in."
              : "You're signed in. Add a passkey to this device for faster sign-in next time?"}
          </div>
          <button type="button" style={primary} onClick={addPasskeyAndContinue} disabled={busy}>
            {busy ? "Setting up…" : pendingPasskey ? "Create passkey" : "Add a passkey"}
          </button>
          {!pendingPasskey && (
            <button type="button" style={ghost} onClick={dismissPasskeyPrompt} disabled={busy}>
              Skip for now
            </button>
          )}
          {error && <div style={errBanner}>{error}</div>}
          {pendingPasskey && !error && (
            <div style={footer}>A passkey is required to access your account.</div>
          )}
          <div style={footer}>Open source · Self-hosted</div>
        </div>
      </div>
    );
  }

  return (
    <div className="mt-landing-root" style={shell}>
      <div style={card}>
        <BrandLockup asLink={true} />
        <div style={tagline}>
          {mode === "intro" && isConnecting ? (
            <>Sign in to connect {connectingApp ?? "an app"} to Macrotide.</>
          ) : mode === "intro" ? (
            <>
              An honest mirror for your index portfolio. Track holdings, watch fees, ask the
              Advisor.
            </>
          ) : (
            <>Create your account — we'll set up a passkey on this device.</>
          )}
        </div>

        {mode === "intro" && (
          <>
            {/* Two peer sign-in methods, each as a "Continue with…" button with
                its icon. Google only shows when configured. "Create account" (the
                name-only passkey signup) sits below as a text link; the demo is a
                ghost action under a divider. */}
            {hasOAuth && (
              <button
                type="button"
                style={methodBtn}
                onClick={() => signInSocial("google")}
                disabled={busy}
              >
                <ProviderIcon id="google" size={18} />
                Continue with Google
              </button>
            )}
            <button type="button" style={methodBtn} onClick={signInPasskey} disabled={busy}>
              <PasskeyIcon size={21} color="var(--ink)" />
              Continue with passkey
            </button>
            <button
              type="button"
              style={textLink}
              onClick={() => setMode("signup")}
              disabled={busy}
            >
              Create account
            </button>
            {/* A demo session can't connect an app, so it isn't offered here. */}
            {!isConnecting && (
              <>
                <div style={rule} />
                <button type="button" style={demoBtn} onClick={startDemo} disabled={busy}>
                  {demoLoading ? "Loading the demo…" : "Explore the demo"}
                </button>
                <div style={hint}>
                  Demo data lives only in your browser session — nothing is saved to a real account.
                  The Advisor is limited to 10 messages in demo mode.
                </div>
              </>
            )}
          </>
        )}

        {mode === "signup" && (
          <form onSubmit={createAccountWithPasskey} style={{ width: "100%" }} noValidate>
            <input
              type="text"
              autoComplete="name"
              placeholder="Your name"
              value={name}
              onChange={(e) => {
                setName(e.target.value);
                if (fieldErrors.name) setFieldErrors((f) => ({ ...f, name: undefined }));
              }}
              aria-invalid={Boolean(fieldErrors.name)}
              style={input}
            />
            {fieldErrors.name && <div style={fieldError}>{fieldErrors.name}</div>}
            {config?.turnstile.enabled && config.turnstile.siteKey && (
              <div style={{ margin: "8px 0" }}>
                <Turnstile
                  siteKey={config.turnstile.siteKey}
                  onToken={(t) => {
                    setTurnstileToken(t);
                    if (fieldErrors.turnstile)
                      setFieldErrors((f) => ({ ...f, turnstile: undefined }));
                  }}
                />
              </div>
            )}
            {fieldErrors.turnstile && <div style={fieldError}>{fieldErrors.turnstile}</div>}
            <button
              type="submit"
              style={{
                ...primary,
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                gap: 9,
              }}
              disabled={busy}
            >
              {busy ? (
                "Setting up…"
              ) : (
                <>
                  <PasskeyIcon size={18} color="currentColor" />
                  Create passkey and continue
                </>
              )}
            </button>
            <p style={consentNote}>
              By continuing, you agree to the{" "}
              <a href="/legal/terms" target="_blank" rel="noreferrer" style={legalLink}>
                Terms
              </a>{" "}
              and{" "}
              <a href="/legal/privacy" target="_blank" rel="noreferrer" style={legalLink}>
                Privacy Policy
              </a>
              .
            </p>
            <button type="button" style={ghost} onClick={() => setMode("intro")} disabled={busy}>
              Back
            </button>
          </form>
        )}

        {error && <div style={errBanner}>{error}</div>}

        <div style={footer}>Open source · Self-hosted</div>
      </div>
    </div>
  );
}
