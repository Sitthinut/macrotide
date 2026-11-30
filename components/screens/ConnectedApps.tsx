"use client";

// Account → Connected apps: the apps (MCP clients such as Claude or Codex) that
// can read (and, if allowed, change) this account's data, the address to connect
// them, app keys for clients that can't sign in through a browser, and the
// changes apps have made, each with Undo.
import { useState } from "react";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { useResource } from "@/lib/fetchers/swr";
import { MCP_WRITE_SCOPE } from "@/lib/mcp/scopes";

interface ConnectedApp {
  clientId: string;
  name: string | null;
  host: string | null;
  scopes: string[];
  connectedAt: string;
}

interface AppKey {
  id: string;
  name: string;
  start: string;
  scopes: string[];
  createdAt: string;
  lastUsedAt: string | null;
  expiresAt: string | null;
}

interface AppChange {
  id: string;
  clientLabel: string;
  summary: string;
  createdAt: string;
  undoneAt: string | null;
}

interface ConnectedAppsData {
  apps: ConnectedApp[];
  keys: AppKey[];
  changes: AppChange[];
}

/** "Can read" / "Can read and change" from a grant's scopes. */
function accessLabel(scopes: string[]): string {
  return scopes.includes(MCP_WRITE_SCOPE) ? "Can read and change" : "Can read";
}

function fmtDateTime(iso: string): string {
  try {
    return new Date(iso).toLocaleString(undefined, {
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
    });
  } catch {
    return iso;
  }
}

const EXPIRY_OPTIONS: { label: string; days: number | null }[] = [
  { label: "Never expires", days: null },
  { label: "Expires in 30 days", days: 30 },
  { label: "Expires in 90 days", days: 90 },
  { label: "Expires in 1 year", days: 365 },
];

function fmtDate(iso: string | null): string {
  if (!iso) return "—";
  try {
    return new Date(iso).toLocaleDateString(undefined, {
      year: "numeric",
      month: "short",
      day: "numeric",
    });
  } catch {
    return iso;
  }
}

const row: React.CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: 10,
  padding: "10px 14px",
  borderTop: "1px solid var(--line-soft)",
};

const rowTitle: React.CSSProperties = {
  fontSize: 12.5,
  fontWeight: 500,
  letterSpacing: "-0.01em",
  color: "var(--ink)",
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
};

const rowMeta: React.CSSProperties = {
  marginTop: 2,
  fontSize: 11,
  color: "var(--muted)",
  fontFamily: "var(--font-mono)",
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
};

const muted: React.CSSProperties = {
  ...row,
  fontSize: 12.5,
  color: "var(--muted)",
  lineHeight: 1.5,
};

const linkBtn: React.CSSProperties = {
  background: "transparent",
  border: 0,
  color: "var(--muted)",
  cursor: "pointer",
  padding: "4px 8px",
  fontSize: 12.5,
  borderRadius: "var(--r-sm)",
  flexShrink: 0,
};

const note: React.CSSProperties = {
  fontSize: 11.5,
  color: "var(--muted)",
  padding: "8px 4px 0",
  lineHeight: 1.5,
};

export function ConnectedApps() {
  const { data, isLoading, mutate } = useResource<ConnectedAppsData>("/api/connected-apps");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [keyName, setKeyName] = useState("");
  const [expiryDays, setExpiryDays] = useState<number | null>(null);
  const [keyWrite, setKeyWrite] = useState(false);
  const [newKey, setNewKey] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<{
    title: string;
    message: string;
    confirmLabel: string;
    run: () => Promise<void>;
  } | null>(null);

  const endpoint = typeof window !== "undefined" ? `${window.location.origin}/api/mcp` : "/api/mcp";

  async function copy(text: string, what: string) {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(what);
      setTimeout(() => setCopied((c) => (c === what ? null : c)), 2000);
    } catch {
      setError("Couldn't copy. Select the text and copy it instead.");
    }
  }

  async function call(url: string, init: RequestInit): Promise<Record<string, unknown>> {
    const res = await fetch(url, {
      ...init,
      headers: { "content-type": "application/json", ...(init.headers ?? {}) },
    });
    const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) {
      throw new Error(typeof body.message === "string" ? body.message : "Something went wrong.");
    }
    return body;
  }

  function disconnect(app: ConnectedApp) {
    const label = app.name ?? app.host ?? "this app";
    setConfirm({
      title: `Disconnect ${label}?`,
      message: "It loses access right away. Connect it again from the app if you change your mind.",
      confirmLabel: "Disconnect",
      run: async () => {
        setBusy(true);
        setError(null);
        try {
          await call("/api/connected-apps", {
            method: "DELETE",
            body: JSON.stringify({ clientId: app.clientId }),
          });
          await mutate();
        } catch (e) {
          setError(e instanceof Error ? e.message : "Couldn't disconnect.");
        } finally {
          setBusy(false);
        }
      },
    });
  }

  function revokeKey(key: AppKey) {
    setConfirm({
      title: `Revoke "${key.name}"?`,
      message: "Anything using this key loses access right away. This can't be undone.",
      confirmLabel: "Revoke",
      run: async () => {
        setBusy(true);
        setError(null);
        try {
          await call(`/api/connected-apps/keys/${encodeURIComponent(key.id)}`, {
            method: "DELETE",
          });
          await mutate();
        } catch (e) {
          setError(e instanceof Error ? e.message : "Couldn't revoke the key.");
        } finally {
          setBusy(false);
        }
      },
    });
  }

  async function undo(change: AppChange) {
    setBusy(true);
    setError(null);
    try {
      await call(`/api/connected-apps/changes/${encodeURIComponent(change.id)}/undo`, {
        method: "POST",
      });
      await mutate();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn't undo that change.");
    } finally {
      setBusy(false);
    }
  }

  async function createKey(e: React.FormEvent) {
    e.preventDefault();
    if (!keyName.trim()) {
      setError("Give the key a name, such as the app that will use it.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const body = await call("/api/connected-apps/keys", {
        method: "POST",
        body: JSON.stringify({
          name: keyName.trim(),
          expiresInDays: expiryDays,
          access: keyWrite ? "write" : "read",
        }),
      });
      setNewKey(typeof body.key === "string" ? body.key : null);
      setCreating(false);
      setKeyName("");
      setExpiryDays(null);
      setKeyWrite(false);
      await mutate();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn't create the key.");
    } finally {
      setBusy(false);
    }
  }

  const apps = data?.apps ?? [];
  const keys = data?.keys ?? [];
  const changes = data?.changes ?? [];

  return (
    <div className="section">
      <div className="section-header">
        <h3>Connected apps</h3>
      </div>
      <div className="card" style={{ padding: 0 }}>
        {/* The address to add as a connector. */}
        <div style={{ ...row, borderTop: undefined }}>
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={rowTitle}>Connector address</div>
            <div style={rowMeta}>{endpoint}</div>
          </div>
          <button type="button" className="btn ghost sm" onClick={() => copy(endpoint, "endpoint")}>
            {copied === "endpoint" ? "Copied" : "Copy"}
          </button>
        </div>

        {isLoading && <div style={muted}>Loading…</div>}
        {!isLoading && apps.length === 0 && <div style={muted}>No apps connected yet.</div>}
        {apps.map((app) => (
          <div key={app.clientId} style={row}>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={rowTitle}>{app.name ?? app.host ?? "App"}</div>
              <div style={rowMeta}>
                {app.host ? `${app.host} · ` : ""}
                {accessLabel(app.scopes)} · Connected on {fmtDate(app.connectedAt)}
              </div>
            </div>
            <button
              type="button"
              style={{ ...linkBtn, opacity: busy ? 0.5 : 1 }}
              disabled={busy}
              onClick={() => disconnect(app)}
              aria-label={`Disconnect ${app.name ?? app.host ?? "app"}`}
            >
              Disconnect
            </button>
          </div>
        ))}

        {/* App keys group */}
        <div style={{ ...row, justifyContent: "space-between" }}>
          <span style={{ fontSize: 13, color: "var(--ink)" }}>App keys</span>
          {!creating && (
            <button
              type="button"
              className="btn ghost sm"
              disabled={busy}
              onClick={() => {
                setCreating(true);
                setNewKey(null);
              }}
            >
              Create key
            </button>
          )}
        </div>

        {newKey && (
          <div style={{ ...row, flexDirection: "column", alignItems: "stretch", gap: 8 }}>
            <div style={{ fontSize: 12.5, color: "var(--ink)", lineHeight: 1.5 }}>
              Copy this key now. You won't be able to see it again.
            </div>
            <code
              style={{
                fontSize: 11.5,
                fontFamily: "var(--font-mono)",
                wordBreak: "break-all",
                padding: "8px 10px",
                background: "var(--card-soft, var(--paper))",
                border: "1px solid var(--line-soft)",
                borderRadius: "var(--r-sm)",
              }}
            >
              {newKey}
            </code>
            <div style={{ display: "flex", gap: 8 }}>
              <button type="button" className="btn ghost sm" onClick={() => copy(newKey, "key")}>
                {copied === "key" ? "Copied" : "Copy key"}
              </button>
              <button type="button" className="btn ghost sm" onClick={() => setNewKey(null)}>
                Done
              </button>
            </div>
          </div>
        )}

        {creating && (
          <form
            onSubmit={createKey}
            style={{ ...row, flexDirection: "column", alignItems: "stretch", gap: 8 }}
          >
            <input
              type="text"
              placeholder="Key name, e.g. the app that will use it"
              value={keyName}
              maxLength={60}
              onChange={(e) => setKeyName(e.target.value)}
              className="sheet-input"
              aria-label="Key name"
            />
            <select
              value={expiryDays ?? ""}
              onChange={(e) => setExpiryDays(e.target.value ? Number(e.target.value) : null)}
              className="sheet-input"
              aria-label="Key expiry"
            >
              {EXPIRY_OPTIONS.map((o) => (
                <option key={o.label} value={o.days ?? ""}>
                  {o.label}
                </option>
              ))}
            </select>
            <select
              value={keyWrite ? "write" : "read"}
              onChange={(e) => setKeyWrite(e.target.value === "write")}
              className="sheet-input"
              aria-label="Key access"
            >
              <option value="read">Can read</option>
              <option value="write">Can read and change (each change can be undone)</option>
            </select>
            <div style={{ display: "flex", gap: 8 }}>
              <button type="submit" className="btn sm" disabled={busy}>
                {busy ? "Creating…" : "Create key"}
              </button>
              <button
                type="button"
                className="btn ghost sm"
                disabled={busy}
                onClick={() => setCreating(false)}
              >
                Cancel
              </button>
            </div>
          </form>
        )}

        {!isLoading && keys.length === 0 && !creating && <div style={muted}>No app keys.</div>}
        {keys.map((key) => (
          <div key={key.id} style={row}>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={rowTitle}>{key.name}</div>
              <div style={rowMeta}>
                {key.start}… · {accessLabel(key.scopes)} · Created {fmtDate(key.createdAt)} · Last
                used {key.lastUsedAt ? fmtDate(key.lastUsedAt) : "never"}
                {key.expiresAt ? ` · Expires ${fmtDate(key.expiresAt)}` : ""}
              </div>
            </div>
            <button
              type="button"
              style={{ ...linkBtn, opacity: busy ? 0.5 : 1 }}
              disabled={busy}
              onClick={() => revokeKey(key)}
              aria-label={`Revoke key ${key.name}`}
            >
              Revoke
            </button>
          </div>
        ))}

        {/* Changes apps made, newest first, each with Undo. */}
        {changes.length > 0 && (
          <div style={{ ...row, justifyContent: "space-between" }}>
            <span style={{ fontSize: 13, color: "var(--ink)" }}>Changes by apps</span>
          </div>
        )}
        {changes.map((change) => (
          <div key={change.id} style={row}>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div
                style={{
                  ...rowTitle,
                  whiteSpace: "normal",
                  color: change.undoneAt ? "var(--muted)" : "var(--ink)",
                  textDecoration: change.undoneAt ? "line-through" : undefined,
                }}
              >
                {change.summary}
              </div>
              <div style={rowMeta}>
                {change.clientLabel} · {fmtDateTime(change.createdAt)}
              </div>
            </div>
            {change.undoneAt ? (
              <span className="tag" style={{ flexShrink: 0 }}>
                Undone
              </span>
            ) : (
              <button
                type="button"
                style={{ ...linkBtn, opacity: busy ? 0.5 : 1 }}
                disabled={busy}
                onClick={() => undo(change)}
                aria-label={`Undo: ${change.summary}`}
              >
                Undo
              </button>
            )}
          </div>
        ))}
      </div>
      {error && (
        <div style={{ ...note, color: "var(--loss, #dc2626)" }} role="alert">
          {error}
        </div>
      )}
      <div style={note}>
        Add the connector address in Claude, Codex or another app that supports MCP, then sign in
        when it asks. Anything a connected app reads is shared with that app. An app you allow to
        make changes can add journal entries, plan lines and transactions; each change shows up here
        and can be undone. Use an app key only for an app that can't sign in through a browser, and
        keep it secret like a password.
      </div>
      <ConfirmDialog
        open={confirm !== null}
        title={confirm?.title ?? ""}
        message={confirm?.message}
        confirmLabel={confirm?.confirmLabel ?? "Confirm"}
        busy={busy}
        onConfirm={async () => {
          const action = confirm;
          setConfirm(null);
          await action?.run();
        }}
        onCancel={() => setConfirm(null)}
      />
    </div>
  );
}
