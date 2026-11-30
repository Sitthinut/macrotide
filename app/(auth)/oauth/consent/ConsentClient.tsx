"use client";

import { useState } from "react";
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
  /** Plain-language descriptions of what the app asks for. */
  scopes: string[];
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

  async function answer(accept: boolean) {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/auth/oauth2/consent", {
        method: "POST",
        headers: { "content-type": "application/json" },
        // The signed authorization request this page was opened with; the
        // server verifies its signature before acting on it.
        body: JSON.stringify({ accept, oauth_query: window.location.search.slice(1) }),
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
              {(scopes.length ? scopes : ["Read your Macrotide data"]).map((s) => (
                <li key={s}>{s}</li>
              ))}
            </ul>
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
          disabled={busy || !known}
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
