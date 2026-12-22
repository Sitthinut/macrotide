"use client";

// Account → Connected apps: the apps that signed in, how to connect one that
// supports MCP (Claude, Claude Code, Codex, or any other), API keys for apps
// that can't sign in through a browser, and the latest changes apps made. The
// full change history is its own screen (AppChangesScreen).
import { useState } from "react";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { useConfirmIdentity } from "@/components/ConfirmIdentity";
import { needsConfirming } from "@/lib/auth/fresh-session";
import { useResource } from "@/lib/fetchers/swr";
import { accessOf, type McpAccess } from "@/lib/mcp/scopes";

export interface ConnectedApp {
  clientId: string;
  name: string | null;
  host: string | null;
  scopes: string[];
  connectedAt: string;
}

export interface AppKey {
  id: string;
  name: string;
  start: string;
  scopes: string[];
  createdAt: string;
  lastUsedAt: string | null;
  expiresAt: string | null;
}

/** What a change did, shaped on the server (lib/mcp/changes.ts describeChange). */
export interface AppChangeDetail {
  action: "add" | "edit" | "delete";
  items: {
    label: string;
    change?: "added" | "removed";
    fields?: { name: string; before: string | null; after: string | null }[];
  }[];
}

export interface AppChange {
  id: string;
  clientId: string;
  clientLabel: string;
  summary: string;
  createdAt: string;
  undoneAt: string | null;
  detail?: AppChangeDetail | null;
}

export interface ConnectedAppsData {
  apps: ConnectedApp[];
  keys: AppKey[];
  recentChanges: AppChange[];
  /** The canonical connector address (PUBLIC_APP_URL + /mcp). */
  address: string;
}

export const CONNECTED_APPS_KEY = "/api/connected-apps";

type Client = "claude" | "claude-code" | "codex" | "other";
const CLIENTS: { id: Client; label: string }[] = [
  { id: "claude", label: "Claude" },
  { id: "claude-code", label: "Claude Code" },
  { id: "codex", label: "Codex" },
  { id: "other", label: "Other" },
];

/** How an app uses a new API key: any MCP app, or a CLI that reads it from the environment. */
type KeyClient = "any" | "claude-code" | "codex";
const KEY_CLIENTS: { id: KeyClient; label: string }[] = [
  { id: "any", label: "Any app" },
  { id: "claude-code", label: "Claude Code" },
  { id: "codex", label: "Codex" },
];
const KEY_ENV_VAR = "MACROTIDE_API_KEY";

const EXPIRY_OPTIONS: { label: string; days: number | null }[] = [
  { label: "Never expires", days: null },
  { label: "Expires in 30 days", days: 30 },
  { label: "Expires in 90 days", days: 90 },
  { label: "Expires in 1 year", days: 365 },
];

export function fmtDate(iso: string | null): string {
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

export function fmtTime(iso: string): string {
  try {
    return new Date(iso).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  } catch {
    return iso;
  }
}

/** POST/DELETE JSON, throwing the server's message on failure. */
export async function callJson(url: string, init: RequestInit): Promise<Record<string, unknown>> {
  const res = await fetch(url, {
    ...init,
    headers: { "content-type": "application/json", ...(init.headers ?? {}) },
  });
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    const message = typeof body.message === "string" ? body.message : "Something went wrong.";
    throw Object.assign(new Error(message), { code: body.code });
  }
  return body;
}

function initials(label: string): string {
  const words = label
    .replace(/^(API|App) key:\s*/, "")
    .split(/\s+/)
    .filter(Boolean);
  return (
    words.length > 1 ? words[0][0] + words[1][0] : (words[0] ?? "?").slice(0, 2)
  ).toUpperCase();
}

const mono: React.CSSProperties = {
  fontFamily: "var(--font-mono)",
  fontSize: 11.5,
  color: "var(--ink-soft)",
  wordBreak: "break-all",
};

const note: React.CSSProperties = {
  fontSize: 11.5,
  color: "var(--muted)",
  padding: "8px 4px 0",
  lineHeight: 1.5,
};

const hint: React.CSSProperties = { fontSize: 12.5, color: "var(--muted)", lineHeight: 1.5 };

const ACTION_TAG: Record<AppChangeDetail["action"], { label: string; className: string }> = {
  add: { label: "added", className: "tag green" },
  edit: { label: "edited", className: "tag amber" },
  delete: { label: "deleted", className: "tag red" },
};

/** What a change did: each row or line, and for edits each field before → after. */
function ChangeDetails({ detail }: { detail: AppChangeDetail }) {
  return (
    <div style={{ marginTop: 8, display: "flex", flexDirection: "column", gap: 8 }}>
      {detail.items.map((item, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: a logged change's items never reorder
        <div key={i} style={{ fontSize: 12, lineHeight: 1.45 }}>
          {item.change ? (
            <div style={{ color: item.change === "added" ? "var(--gain)" : "var(--loss)" }}>
              <span style={{ fontFamily: "var(--font-mono)", marginRight: 6 }}>
                {item.change === "added" ? "+" : "−"}
              </span>
              <span
                style={{
                  color: "var(--ink)",
                  textDecoration: item.change === "removed" ? "line-through" : undefined,
                }}
              >
                {item.label}
              </span>
            </div>
          ) : (
            <div style={{ color: "var(--ink)", fontWeight: 500 }}>{item.label}</div>
          )}
          {item.fields?.map((f) => (
            <div
              key={f.name}
              style={{
                display: "grid",
                gridTemplateColumns: "minmax(84px, auto) 1fr",
                gap: 8,
                color: "var(--muted)",
              }}
            >
              <span>{f.name}</span>
              <span style={{ minWidth: 0, overflowWrap: "anywhere" }}>
                {detail.action === "edit" ? (
                  <>
                    <span style={{ textDecoration: f.before ? "line-through" : undefined }}>
                      {f.before ?? "empty"}
                    </span>
                    {" → "}
                    <span style={{ color: "var(--ink)" }}>{f.after ?? "empty"}</span>
                  </>
                ) : (
                  <span style={{ color: "var(--ink)" }}>{f.before}</span>
                )}
              </span>
            </div>
          ))}
        </div>
      ))}
    </div>
  );
}

/** One change by an app: summary, app and time, details on demand, and Undo (or "reverted"). */
export function ChangeRow({
  change,
  busy,
  onUndo,
  timeOnly = false,
}: {
  change: AppChange;
  busy: boolean;
  onUndo: (change: AppChange) => void;
  /** Under a day heading: show the time, not the date again. */
  timeOnly?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const undone = Boolean(change.undoneAt);
  const detail = change.detail ?? null;
  const tag = detail ? ACTION_TAG[detail.action] : null;
  return (
    <div style={{ padding: "10px 14px", borderTop: "1px solid var(--line-soft)" }}>
      <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
        <div style={{ flex: 1, minWidth: 0 }}>
          <div
            style={{
              fontSize: 13,
              fontWeight: 500,
              letterSpacing: "-0.01em",
              color: undone ? "var(--muted)" : "var(--ink)",
              lineHeight: 1.4,
            }}
          >
            {change.summary}
          </div>
          <div style={{ marginTop: 3, fontSize: 11, color: "var(--muted)", lineHeight: 1.8 }}>
            {tag && (
              <span
                className={tag.className}
                style={{ marginRight: 6, padding: "1px 6px", verticalAlign: "1px" }}
              >
                {tag.label}
              </span>
            )}
            {change.clientLabel} ·{" "}
            {timeOnly
              ? fmtTime(change.createdAt)
              : `${fmtDate(change.createdAt)}, ${fmtTime(change.createdAt)}`}
            {detail && detail.items.length > 0 && (
              <>
                {" · "}
                <button
                  type="button"
                  className="btn link"
                  style={{ fontSize: 11, padding: 0, height: "auto", display: "inline" }}
                  aria-expanded={open}
                  onClick={() => setOpen((v) => !v)}
                >
                  {open ? "Hide details" : "Details"}
                </button>
              </>
            )}
          </div>
        </div>
        {undone ? (
          <span className="tag" style={{ flexShrink: 0 }}>
            reverted
          </span>
        ) : (
          <button
            type="button"
            className="btn link"
            disabled={busy}
            onClick={() => onUndo(change)}
            aria-label={`Undo: ${change.summary}`}
          >
            Undo
          </button>
        )}
      </div>
      {open && detail && <ChangeDetails detail={detail} />}
    </div>
  );
}

/** Undo a change and refresh; returns an error message or null. */
export async function undoChange(change: AppChange): Promise<string | null> {
  try {
    await callJson(`/api/connected-apps/changes/${encodeURIComponent(change.id)}/undo`, {
      method: "POST",
    });
    return null;
  } catch (e) {
    return e instanceof Error ? e.message : "Couldn't undo that change.";
  }
}

export function ConnectedAppsScreen({
  onBack,
  onOpenChanges,
}: {
  onBack: () => void;
  onOpenChanges: () => void;
}) {
  const { data, isLoading, mutate } = useResource<ConnectedAppsData>(CONNECTED_APPS_KEY);
  const [client, setClient] = useState<Client>("claude");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [keyName, setKeyName] = useState("");
  const [expiryDays, setExpiryDays] = useState<number | null>(null);
  const [keyAccess, setKeyAccess] = useState<McpAccess>("read");
  const [newKey, setNewKey] = useState<string | null>(null);
  const [keyClient, setKeyClient] = useState<KeyClient>("any");
  const [confirm, setConfirm] = useState<{
    title: string;
    message: string;
    confirmLabel: string;
    run: () => Promise<void>;
  } | null>(null);

  // The server's canonical address: tokens are bound to it, so it must not be
  // whatever hostname this page happens to be open on.
  const address = data?.address ?? "";
  // Claude's documented link to its "Add custom connector" dialog, prefilled.
  const addToClaude = `https://claude.ai/customize/connectors?modal=add-custom-connector&connectorName=${encodeURIComponent("Macrotide")}&connectorUrl=${encodeURIComponent(address)}`;
  const commands: Record<"claude-code" | "codex", { run: string; next: string }> = {
    "claude-code": {
      run: `claude mcp add --transport http macrotide ${address}`,
      next: "Then run /mcp in Claude Code, pick macrotide and sign in.",
    },
    codex: {
      run: `codex mcp add macrotide --url ${address}`,
      next: "Then run codex mcp login macrotide and sign in.",
    },
  };

  // Both CLIs read the key from the environment at startup (single quotes keep
  // Claude Code from expanding it into its settings file).
  const keyCommands: Record<"claude-code" | "codex", string> = {
    "claude-code": `claude mcp add --transport http macrotide ${address} --header 'Authorization: Bearer \${${KEY_ENV_VAR}}'`,
    codex: `codex mcp add macrotide --url ${address} --bearer-token-env-var ${KEY_ENV_VAR}`,
  };

  // Asked for when the server wants a more recent sign-in.
  const identity = useConfirmIdentity(() => "/?open=connected-apps");

  async function copy(text: string, what: string) {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(what);
      setTimeout(() => setCopied((c) => (c === what ? null : c)), 2000);
    } catch {
      setError("Couldn't copy. Select the text and copy it instead.");
    }
  }

  function remove(title: string, message: string, label: string, run: () => Promise<unknown>) {
    setConfirm({
      title,
      message,
      confirmLabel: label,
      run: async () => {
        setBusy(true);
        setError(null);
        try {
          await run();
          await mutate();
        } catch (e) {
          setError(e instanceof Error ? e.message : "Something went wrong.");
        } finally {
          setBusy(false);
        }
      },
    });
  }

  async function createKey(e?: React.FormEvent) {
    e?.preventDefault();
    if (!keyName.trim()) {
      setError("Give the key a name, such as the app that will use it.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const body = await callJson("/api/connected-apps/keys", {
        method: "POST",
        body: JSON.stringify({
          name: keyName.trim(),
          expiresInDays: expiryDays,
          access: keyAccess,
        }),
      });
      setNewKey(typeof body.key === "string" ? body.key : null);
      setKeyClient("any");
      setCreating(false);
      setKeyName("");
      setExpiryDays(null);
      setKeyAccess("read");
      await mutate();
    } catch (err) {
      if (needsConfirming(err)) return identity.ask(() => createKey());
      setError(err instanceof Error ? err.message : "Couldn't create the key.");
    } finally {
      setBusy(false);
    }
  }

  async function undo(change: AppChange) {
    setBusy(true);
    setError(await undoChange(change));
    await mutate();
    setBusy(false);
  }

  const apps = data?.apps ?? [];
  const keys = data?.keys ?? [];
  const recent = data?.recentChanges ?? [];

  const copyBtn = (text: string, what: string) => (
    <button type="button" className="btn ghost sm" onClick={() => copy(text, what)}>
      {copied === what ? "Copied" : "Copy"}
    </button>
  );

  return (
    <div className="screen">
      <div className="topbar">
        <button
          className="icon-btn"
          type="button"
          onClick={onBack}
          aria-label="Back"
          style={{ marginRight: 8 }}
        >
          <svg
            width="13"
            height="13"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round"
          >
            <path d="M15 18l-6-6 6-6" />
          </svg>
        </button>
        <div className="brand" style={{ flex: 1 }}>
          <span>Connected apps</span>
        </div>
      </div>

      {/* ── Connected: apps that signed in (shown once there is one) ── */}
      {apps.length > 0 && (
        <div className="section" style={{ marginTop: 6 }}>
          <div className="section-header">
            <h3>Connected</h3>
          </div>
          <div className="card" style={{ padding: 0 }}>
            {apps.map((app, i) => {
              const label = app.name ?? app.host ?? "App";
              return (
                <AccessRow
                  key={app.clientId}
                  first={i === 0}
                  title={label}
                  sub={`${app.host ? `${app.host} · ` : ""}since ${fmtDate(app.connectedAt)}`}
                  access={accessOf(app.scopes)}
                  action="Disconnect"
                  busy={busy}
                  onAction={() =>
                    remove(
                      `Disconnect ${label}?`,
                      "It loses access right away. Connect it again from the app if you change your mind.",
                      "Disconnect",
                      () =>
                        callJson(CONNECTED_APPS_KEY, {
                          method: "DELETE",
                          body: JSON.stringify({ clientId: app.clientId }),
                        }),
                    )
                  }
                />
              );
            })}
          </div>
        </div>
      )}

      {/* ── Connect an app ── */}
      <div className="section" style={apps.length === 0 ? { marginTop: 6 } : undefined}>
        <div className="section-header">
          <h3>Connect an app</h3>
        </div>
        <div className="filter-chips" style={{ padding: "0 0 8px" }}>
          {CLIENTS.map((c) => (
            <button
              key={c.id}
              type="button"
              className="chip"
              data-active={client === c.id}
              onClick={() => setClient(c.id)}
            >
              {c.label}
            </button>
          ))}
        </div>
        <div className="card" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          {client === "claude" && (
            <>
              <div style={hint}>
                Opens Claude with Macrotide filled in. Confirm there, then sign in here.
              </div>
              <a
                className="btn primary sm"
                href={addToClaude}
                target="_blank"
                rel="noreferrer"
                style={{ alignSelf: "flex-start", textDecoration: "none" }}
              >
                Add to Claude
              </a>
            </>
          )}
          {(client === "claude-code" || client === "codex") && (
            <>
              <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <code style={{ ...mono, flex: 1 }}>{commands[client].run}</code>
                {copyBtn(commands[client].run, client)}
              </div>
              <div style={hint}>{commands[client].next}</div>
            </>
          )}
          {client === "other" && (
            <div style={hint}>
              Add the address below in any app that supports MCP, and sign in when it asks. If the
              app can't sign in through a browser, create an API key below.
            </div>
          )}
          <div
            style={{
              display: "flex",
              alignItems: "center",
              gap: 8,
              borderTop: "1px solid var(--line-soft)",
              paddingTop: 10,
            }}
          >
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ fontSize: 11, color: "var(--muted)" }}>Address</div>
              <div style={mono}>{address}</div>
            </div>
            {copyBtn(address, "address")}
          </div>
        </div>
        <div style={note}>Anything an app reads is shared with that app.</div>
      </div>

      {/* ── API keys: for apps that can't sign in through a browser ── */}
      <div className="section">
        <div className="section-header">
          <h3>API keys</h3>
          {!creating && (
            <button
              type="button"
              className="btn link"
              style={{ fontSize: 11 }}
              onClick={() => {
                setCreating(true);
                setNewKey(null);
              }}
            >
              Create API key
            </button>
          )}
        </div>
        <div className="card" style={{ padding: 0 }}>
          {creating && (
            <form
              onSubmit={createKey}
              style={{ display: "flex", flexDirection: "column", gap: 8, padding: 14 }}
            >
              <input
                type="text"
                placeholder="Name, e.g. the app that will use it"
                value={keyName}
                maxLength={60}
                onChange={(e) => setKeyName(e.target.value)}
                className="sheet-input"
                aria-label="Key name"
              />
              <select
                value={keyAccess}
                onChange={(e) => setKeyAccess(e.target.value as McpAccess)}
                className="sheet-input"
                aria-label="Key access"
              >
                <option value="read">Can read</option>
                <option value="add">Can read and add</option>
                <option value="edit">Can read, add, edit and delete</option>
              </select>
              {keyAccess === "edit" && (
                <div style={hint}>
                  This includes setting your targets, and which money counts toward them and your
                  return.
                </div>
              )}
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
              <div style={{ display: "flex", gap: 8 }}>
                <button type="submit" className="btn primary sm" disabled={busy}>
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

          {newKey && (
            <div style={{ display: "flex", flexDirection: "column", gap: 10, padding: 14 }}>
              <div style={{ fontSize: 12.5, color: "var(--ink)" }}>
                Copy this key now. It won't be shown again.
              </div>
              <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <code style={{ ...mono, flex: 1 }}>{newKey}</code>
                {copyBtn(newKey, "key")}
              </div>
              <div
                style={{
                  borderTop: "1px solid var(--line-soft)",
                  paddingTop: 10,
                  display: "flex",
                  flexDirection: "column",
                  gap: 8,
                }}
              >
                <div style={{ fontSize: 12.5, color: "var(--ink)" }}>Use it in your app</div>
                <div className="filter-chips" style={{ padding: 0 }}>
                  {KEY_CLIENTS.map((c) => (
                    <button
                      key={c.id}
                      type="button"
                      className="chip"
                      data-active={keyClient === c.id}
                      onClick={() => setKeyClient(c.id)}
                    >
                      {c.label}
                    </button>
                  ))}
                </div>
                {keyClient === "any" ? (
                  <>
                    <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                      <div style={{ flex: 1, minWidth: 0 }}>
                        <div style={{ fontSize: 11, color: "var(--muted)" }}>Address</div>
                        <div style={mono}>{address}</div>
                      </div>
                      {copyBtn(address, "key-address")}
                    </div>
                    <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                      <div style={{ flex: 1, minWidth: 0 }}>
                        <div style={{ fontSize: 11, color: "var(--muted)" }}>Header</div>
                        <div style={mono}>Authorization: Bearer &lt;your key&gt;</div>
                      </div>
                      {copyBtn(`Authorization: Bearer ${newKey}`, "key-header")}
                    </div>
                    <div style={hint}>
                      Add the address as an MCP server and send this header with every request. Keep
                      the key in the app&apos;s secret settings.
                    </div>
                  </>
                ) : (
                  <>
                    <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                      <code style={{ ...mono, flex: 1 }}>{keyCommands[keyClient]}</code>
                      {copyBtn(keyCommands[keyClient], `key-${keyClient}`)}
                    </div>
                    <div style={hint}>
                      First save the key as the environment variable {KEY_ENV_VAR}; the app reads it
                      when it starts, so the key never sits in its settings file.
                    </div>
                  </>
                )}
              </div>
              <button
                type="button"
                className="btn ghost sm"
                style={{ alignSelf: "flex-start" }}
                onClick={() => setNewKey(null)}
              >
                Done
              </button>
            </div>
          )}

          {isLoading && <div style={{ ...hint, padding: 14 }}>Loading…</div>}
          {!isLoading && keys.length === 0 && !creating && !newKey && (
            <div style={{ ...hint, padding: 14 }}>No API keys yet.</div>
          )}

          {keys.map((key, i) => (
            <AccessRow
              key={key.id}
              first={i === 0 && !creating && !newKey}
              title={key.name}
              sub={`${key.start}… · used ${key.lastUsedAt ? fmtDate(key.lastUsedAt) : "never"}${key.expiresAt ? ` · expires ${fmtDate(key.expiresAt)}` : ""}`}
              access={accessOf(key.scopes)}
              action="Revoke"
              busy={busy}
              onAction={() =>
                remove(
                  `Revoke "${key.name}"?`,
                  "Anything using this key loses access right away. This can't be undone.",
                  "Revoke",
                  () =>
                    callJson(`/api/connected-apps/keys/${encodeURIComponent(key.id)}`, {
                      method: "DELETE",
                    }),
                )
              }
            />
          ))}
        </div>
        <div style={note}>
          For an app that can't sign in through a browser, such as one on a server or a scheduled
          job. Treat a key like a password.
        </div>
      </div>

      {/* ── Recent changes ── */}
      {recent.length > 0 && (
        <div className="section">
          <div className="section-header">
            <h3>Recent changes</h3>
            <button
              type="button"
              className="btn link"
              style={{ fontSize: 11 }}
              onClick={onOpenChanges}
            >
              View all
            </button>
          </div>
          <div className="card" style={{ padding: 0, overflow: "hidden" }}>
            <div style={{ marginTop: -1 }}>
              {recent.map((c) => (
                <ChangeRow key={c.id} change={c} busy={busy} onUndo={undo} />
              ))}
            </div>
          </div>
        </div>
      )}

      {error && (
        <div className="section">
          <div style={{ ...note, color: "var(--loss)" }} role="alert">
            {error}
          </div>
        </div>
      )}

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
      {identity.dialog}
    </div>
  );
}

const ACCESS_TAG: Record<McpAccess, { label: string; className: string }> = {
  read: { label: "read only", className: "tag" },
  add: { label: "can add", className: "tag amber" },
  edit: { label: "can edit and delete", className: "tag red" },
};

/** One thing with access: initials, name, detail, access tag, and its action. */
function AccessRow({
  first,
  title,
  sub,
  access,
  action,
  busy,
  onAction,
}: {
  first: boolean;
  title: string;
  sub: string;
  access: McpAccess;
  action: string;
  busy: boolean;
  onAction: () => void;
}) {
  return (
    <div
      style={{
        display: "grid",
        gridTemplateColumns: "32px 1fr auto",
        alignItems: "center",
        gap: 10,
        padding: "10px 14px",
        borderTop: first ? undefined : "1px solid var(--line-soft)",
      }}
    >
      <div
        aria-hidden
        style={{
          width: 32,
          height: 32,
          borderRadius: 8,
          display: "grid",
          placeItems: "center",
          fontFamily: "var(--font-mono)",
          fontSize: 10,
          fontWeight: 600,
          background: "var(--card-soft)",
          border: "1px solid var(--line-soft)",
          color: "var(--ink-soft)",
        }}
      >
        {initials(title)}
      </div>
      <div style={{ minWidth: 0 }}>
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 6,
            fontSize: 13,
            fontWeight: 500,
            letterSpacing: "-0.01em",
            color: "var(--ink)",
          }}
        >
          <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
            {title}
          </span>
          <span className={ACCESS_TAG[access].className} style={{ flexShrink: 0 }}>
            {ACCESS_TAG[access].label}
          </span>
        </div>
        <div
          style={{
            marginTop: 2,
            fontSize: 11,
            color: "var(--muted)",
            overflow: "hidden",
            textOverflow: "ellipsis",
            whiteSpace: "nowrap",
          }}
        >
          {sub}
        </div>
      </div>
      <button
        type="button"
        className="btn link"
        disabled={busy}
        onClick={onAction}
        aria-label={`${action} ${title}`}
      >
        {action}
      </button>
    </div>
  );
}
