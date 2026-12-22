"use client";

import { useEffect, useState } from "react";
import { useConfirmIdentity } from "@/components/ConfirmIdentity";
import { confirmedAsSomeoneElse } from "@/lib/auth/confirming";
import { needsConfirming } from "@/lib/auth/fresh-session";
import { isLoopbackHost } from "@/lib/auth/oauth-continue";
import { MCP_EDIT_SCOPE, MCP_WRITE_SCOPE } from "@/lib/mcp/scopes";
import { BrandLockup, card, errBanner, footer, ghost, primary, shell } from "../../auth-card";
import "@/components/landing.css";

const tickBox = {
  display: "flex",
  gap: 10,
  alignItems: "flex-start",
  marginTop: 12,
  padding: "10px 12px",
  border: "1px solid var(--line)",
  borderRadius: "var(--r-md)",
  cursor: "pointer",
} as const;

interface Props {
  /** The name the app gives itself (self-asserted). */
  appName: string | null;
  /** Host of the app's identity URL: the part it can't fake. */
  appHost: string | null;
  /** Where the browser goes after the answer. */
  returnHost: string | null;
  /** What the app asks for, with plain-language descriptions. */
  scopes: { scope: string; label: string }[];
  /** Whether this user already lets this app add, and edit and delete. */
  canAdd: boolean;
  canEdit: boolean;
  userId: string;
  userName: string;
  /** False when the request names no registered app. */
  known: boolean;
}

/** Signed out, this page sends the browser to sign-in with the same request. */
async function signOutHere() {
  await fetch("/api/auth/sign-out", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  }).catch(() => {});
  window.location.reload();
}

export default function ConsentClient({
  appName,
  appHost,
  returnHost,
  scopes,
  canAdd,
  canEdit,
  userId,
  userName,
  known,
}: Props) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Changing data is opt-in on this screen, even when the app asks for it:
  // adding is one tick, editing and deleting a second that needs the first. Both start
  // as the user left them for this app, so a first connection starts with neither.
  const asksWrite = scopes.some((s) => s.scope === MCP_WRITE_SCOPE);
  const asksEdit = asksWrite && scopes.some((s) => s.scope === MCP_EDIT_SCOPE);
  const [allowWrite, setAllowWrite] = useState(asksWrite && canAdd);
  const [allowEdit, setAllowEdit] = useState(asksEdit && canAdd && canEdit);
  const granted = scopes.filter(
    (s) =>
      (s.scope !== MCP_WRITE_SCOPE || allowWrite) &&
      (s.scope !== MCP_EDIT_SCOPE || (asksEdit && allowWrite && allowEdit)),
  );

  // Asked for when the server wants a more recent sign-in; Google comes back to this
  // same request.
  const identity = useConfirmIdentity(() => window.location.pathname + window.location.search);
  // Back from Google as another account: sign that one out, which asks who to
  // connect the app as.
  const [wrongAccount, setWrongAccount] = useState(false);
  useEffect(() => {
    if (!confirmedAsSomeoneElse(userId)) return;
    setWrongAccount(true);
    void signOutHere();
  }, [userId]);

  async function answer(accept: boolean) {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/auth/oauth2/consent", {
        method: "POST",
        headers: { "content-type": "application/json" },
        // The signed authorization request this page was opened with; the
        // server verifies its signature before acting on it.
        body: JSON.stringify({
          accept,
          oauth_query: window.location.search.slice(1),
          // The scopes the user agreed to: everything asked for, minus adding
          // and editing unless they ticked them.
          ...(accept && granted.length ? { scope: granted.map((s) => s.scope).join(" ") } : {}),
        }),
      });
      const data = (await res.json().catch(() => null)) as {
        url?: string;
        message?: string;
        code?: string;
      } | null;
      if (needsConfirming(data)) {
        setBusy(false);
        identity.ask(() => answer(true));
        return;
      }
      if (!res.ok || !data?.url) {
        throw new Error(
          data?.message ?? "This request has expired. Start connecting again from the app.",
        );
      }
      window.location.assign(data.url);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Something went wrong.");
      setBusy(false);
    }
  }

  const label = appName ?? appHost ?? "An app";
  // A loopback redirect (Claude Code, Codex on this computer) says nothing useful.
  const showReturn = Boolean(returnHost) && !isLoopbackHost(returnHost);
  const readScopes = scopes.filter(
    (s) => s.scope !== MCP_WRITE_SCOPE && s.scope !== MCP_EDIT_SCOPE,
  );

  async function notYou() {
    setBusy(true);
    await signOutHere();
  }

  const text: React.CSSProperties = { fontSize: 13, color: "var(--ink-soft)", lineHeight: 1.5 };

  return (
    <div className="mt-landing-root" style={shell}>
      <div style={{ ...card, gap: 14 }}>
        <BrandLockup asLink={false} />
        <div style={{ width: "100%" }}>
          <div style={{ fontSize: 16, fontWeight: 600, color: "var(--ink)", lineHeight: 1.35 }}>
            Connect {label} to Macrotide?
          </div>
          {/* The host is the part an app can't fake, so it sits with the app's name. */}
          {appHost && appName && (
            <div style={{ marginTop: 4, fontSize: 12, color: "var(--muted)" }}>
              from{" "}
              <span style={{ fontFamily: "var(--mt-font-mono)", color: "var(--ink)" }}>
                {appHost}
              </span>
            </div>
          )}
          <div style={{ marginTop: 10, fontSize: 12, color: "var(--muted)" }}>
            Signed in as {userName} ·{" "}
            <button
              type="button"
              onClick={notYou}
              disabled={busy}
              style={{
                background: "none",
                border: 0,
                padding: 0,
                color: "var(--muted)",
                textDecoration: "underline",
                cursor: "pointer",
                font: "inherit",
              }}
            >
              Not you?
            </button>
          </div>
        </div>

        {known ? (
          <div style={{ width: "100%", textAlign: "left" }}>
            <div style={{ ...text, fontWeight: 500, color: "var(--ink)" }}>It can</div>
            <ul style={{ ...text, margin: "4px 0 0", paddingLeft: 18 }}>
              {readScopes.length === 0 && <li>Read your Macrotide data</li>}
              {readScopes.map((s) => (
                <li key={s.scope}>{s.label}</li>
              ))}
            </ul>
            {asksWrite && (
              <label style={tickBox}>
                <input
                  type="checkbox"
                  checked={allowWrite}
                  onChange={(e) => {
                    setAllowWrite(e.target.checked);
                    if (!e.target.checked) setAllowEdit(false);
                  }}
                  style={{ marginTop: 3 }}
                />
                <span style={text}>
                  <span style={{ display: "block", fontWeight: 500, color: "var(--ink)" }}>
                    Also let it add
                  </span>
                  New journal entries, plan lines and transactions. You can undo each one.
                </span>
              </label>
            )}
            {asksEdit && (
              <label
                style={{
                  ...tickBox,
                  marginTop: 8,
                  cursor: allowWrite ? "pointer" : "default",
                  opacity: allowWrite ? 1 : 0.55,
                }}
              >
                <input
                  type="checkbox"
                  checked={allowEdit}
                  disabled={!allowWrite}
                  onChange={(e) => setAllowEdit(e.target.checked)}
                  style={{ marginTop: 3 }}
                />
                <span style={text}>
                  <span style={{ display: "block", fontWeight: 500, color: "var(--ink)" }}>
                    Also let it edit and delete
                  </span>
                  Change or remove your journal entries, plan and transactions, including ones you
                  entered. Set your targets, and which money counts toward them and your return. You
                  can undo each one.
                </span>
              </label>
            )}
          </div>
        ) : (
          <div style={errBanner}>This request names an app that isn't registered.</div>
        )}

        {known && (
          <div style={{ width: "100%", textAlign: "left", fontSize: 12, color: "var(--muted)" }}>
            What it reads is shared with {label}. Only allow this if you just started connecting
            from it.
            {showReturn ? ` You'll return to ${returnHost}.` : ""}
          </div>
        )}

        <div style={{ width: "100%", display: "flex", flexDirection: "column", gap: 4 }}>
          <button
            type="button"
            style={primary}
            onClick={() => answer(true)}
            // Nothing left to grant (the app asked only to make changes and the
            // box is unticked): an empty scope would mean "everything asked for".
            disabled={busy || wrongAccount || !known || (scopes.length > 0 && granted.length === 0)}
          >
            {busy ? "Connecting…" : "Allow"}
          </button>
          <button type="button" style={ghost} onClick={() => answer(false)} disabled={busy}>
            Cancel
          </button>
        </div>
        {error && <div style={errBanner}>{error}</div>}
        <div style={footer}>Open source · Self-hosted</div>
      </div>
      {identity.dialog}
    </div>
  );
}
