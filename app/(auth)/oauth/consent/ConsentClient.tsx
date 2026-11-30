"use client";

import { useState } from "react";
import { MCP_WRITE_SCOPE } from "@/lib/mcp/scopes";
import {
  BrandLockup,
  card,
  errBanner,
  footer,
  ghost,
  hint,
  primary,
  shell,
  tagline,
} from "../../auth-card";
import "@/components/landing.css";

interface Props {
  /** The name the app gives itself (self-asserted). */
  appName: string | null;
  /** Host of the app's identity URL: the part it can't fake. */
  appHost: string | null;
  /** Where the browser goes after the answer. */
  returnHost: string | null;
  /** What the app asks for, with plain-language descriptions. */
  scopes: { scope: string; label: string }[];
  userName: string;
  /** False when the request names no registered app. */
  known: boolean;
}

export default function ConsentClient({
  appName,
  appHost,
  returnHost,
  scopes,
  userName,
  known,
}: Props) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Changing data is opt-in on this screen, even when the app asks for it.
  const asksWrite = scopes.some((s) => s.scope === MCP_WRITE_SCOPE);
  const [allowWrite, setAllowWrite] = useState(false);
  const granted = scopes.filter((s) => s.scope !== MCP_WRITE_SCOPE || allowWrite);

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
          // The scopes the user agreed to: everything asked for, minus write
          // unless they ticked it.
          ...(accept && granted.length ? { scope: granted.map((s) => s.scope).join(" ") } : {}),
        }),
      });
      const data = (await res.json().catch(() => null)) as {
        url?: string;
        message?: string;
      } | null;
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
  // The heading always carries the identity host: the name is the client's own
  // claim, the host is the part it can't fake.
  const heading = appName && appHost ? `${appName} (${appHost})` : label;

  return (
    <div className="mt-landing-root" style={shell}>
      <div style={card}>
        <BrandLockup asLink={false} />
        <div style={{ ...tagline, fontWeight: 600, color: "var(--ink)" }}>
          Connect {heading} to your account?
        </div>
        {known ? (
          <div style={{ ...hint, textAlign: "left", width: "100%" }}>
            <div>
              <strong>{label}</strong> wants to:
            </div>
            <ul style={{ margin: "8px 0 0", paddingLeft: 18 }}>
              {scopes.length === 0 && <li>Read your Macrotide data</li>}
              {scopes
                .filter((s) => s.scope !== MCP_WRITE_SCOPE)
                .map((s) => (
                  <li key={s.scope}>{s.label}</li>
                ))}
            </ul>
            {asksWrite && (
              <label
                style={{
                  display: "flex",
                  gap: 8,
                  alignItems: "flex-start",
                  marginTop: 10,
                  cursor: "pointer",
                  color: "var(--ink)",
                }}
              >
                <input
                  type="checkbox"
                  checked={allowWrite}
                  onChange={(e) => setAllowWrite(e.target.checked)}
                  style={{ marginTop: 3 }}
                />
                <span>
                  Also allow changes: add journal entries, add to your plan and record transactions.
                  Each change can be undone in Account → Connected apps.
                </span>
              </label>
            )}
            <div style={{ marginTop: 10 }}>Signed in as {userName}.</div>
            {returnHost && <div>You'll return to {returnHost} afterwards.</div>}
          </div>
        ) : (
          <div style={errBanner}>This request names an app that isn't registered.</div>
        )}
        <button
          type="button"
          style={primary}
          onClick={() => answer(true)}
          // Nothing left to grant (the app asked only to make changes and the
          // box is unticked): an empty scope would mean "everything asked for".
          disabled={busy || !known || (scopes.length > 0 && granted.length === 0)}
        >
          {busy ? "Connecting…" : "Allow"}
        </button>
        <button type="button" style={ghost} onClick={() => answer(false)} disabled={busy}>
          Cancel
        </button>
        {error && <div style={errBanner}>{error}</div>}
        <div style={{ ...hint, textAlign: "left" }}>
          Only allow this if you just started connecting this app yourself. Anything it reads is
          shared with that app. You can disconnect it at any time in Account → Connected apps.
        </div>
        <div style={footer}>Open source · Self-hosted</div>
      </div>
    </div>
  );
}
