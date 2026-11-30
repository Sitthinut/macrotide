"use client";

// Account → Connected apps → View all: every change connected apps made (kept
// 180 days), newest first, grouped by day, 50 at a time with "Load more", and
// filterable by app. Each change can be undone.
import { useCallback, useEffect, useRef, useState } from "react";
import { invalidate } from "@/lib/fetchers/swr";
import { type AppChange, ChangeRow, CONNECTED_APPS_KEY, undoChange } from "./ConnectedAppsScreen";

interface ChangePage {
  changes: AppChange[];
  nextBefore: string | null;
  clients?: { clientId: string; clientLabel: string }[];
}

/** The device-local day an instant falls on, as a sortable key and a label. */
function dayOf(iso: string): { key: string; label: string } {
  const d = new Date(iso);
  const key = `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
  const today = new Date();
  const yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1);
  const same = (a: Date, b: Date) =>
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate();
  const label = same(d, today)
    ? "Today"
    : same(d, yesterday)
      ? "Yesterday"
      : d.toLocaleDateString(undefined, {
          weekday: "short",
          month: "short",
          day: "numeric",
          ...(d.getFullYear() === today.getFullYear() ? {} : { year: "numeric" }),
        });
  return { key, label };
}

export function AppChangesScreen({ onBack }: { onBack: () => void }) {
  const [client, setClient] = useState<string | null>(null);
  const [clients, setClients] = useState<{ clientId: string; clientLabel: string }[]>([]);
  const [changes, setChanges] = useState<AppChange[]>([]);
  const [nextBefore, setNextBefore] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Each load gets a number; a response for an older load (e.g. the filter
  // changed while "Load more" was in flight) is dropped.
  const loadSeq = useRef(0);

  const load = useCallback(
    async (before: string | null) => {
      const seq = ++loadSeq.current;
      setLoading(true);
      setError(null);
      try {
        const qs = new URLSearchParams();
        if (before) qs.set("before", before);
        if (client) qs.set("client", client);
        const res = await fetch(`/api/connected-apps/changes?${qs.toString()}`);
        if (!res.ok) throw new Error("Couldn't load changes.");
        const page = (await res.json()) as ChangePage;
        if (seq !== loadSeq.current) return;
        setChanges((prev) => (before ? [...prev, ...page.changes] : page.changes));
        setNextBefore(page.nextBefore);
        if (page.clients && !client) setClients(page.clients);
      } catch (e) {
        if (seq === loadSeq.current)
          setError(e instanceof Error ? e.message : "Couldn't load changes.");
      } finally {
        if (seq === loadSeq.current) setLoading(false);
      }
    },
    [client],
  );

  useEffect(() => {
    void load(null);
  }, [load]);

  async function undo(change: AppChange) {
    setBusy(true);
    const message = await undoChange(change);
    setError(message);
    if (!message) {
      setChanges((prev) =>
        prev.map((c) => (c.id === change.id ? { ...c, undoneAt: new Date().toISOString() } : c)),
      );
      void invalidate(CONNECTED_APPS_KEY);
    }
    setBusy(false);
  }

  // Group the loaded rows by local day, keeping newest-first order.
  const groups: { key: string; label: string; rows: AppChange[] }[] = [];
  for (const c of changes) {
    const { key, label } = dayOf(c.createdAt);
    const last = groups[groups.length - 1];
    if (last?.key === key) last.rows.push(c);
    else groups.push({ key, label, rows: [c] });
  }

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
          <span>Changes by apps</span>
        </div>
      </div>

      {clients.length > 1 && (
        <div className="filter-chips">
          <button
            type="button"
            className="chip"
            data-active={client === null}
            onClick={() => setClient(null)}
          >
            All apps
          </button>
          {clients.map((c) => (
            <button
              key={c.clientId}
              type="button"
              className="chip"
              data-active={client === c.clientId}
              onClick={() => setClient(c.clientId)}
            >
              {c.clientLabel}
            </button>
          ))}
        </div>
      )}

      {!loading && changes.length === 0 && !error && (
        <div className="section" style={{ marginTop: 6 }}>
          <div className="card" style={{ fontSize: 12.5, color: "var(--muted)", lineHeight: 1.5 }}>
            No changes yet. When an app you allowed to make changes adds, edits or deletes a journal
            entry, a plan line or transactions, it shows up here, and you can undo it.
          </div>
        </div>
      )}

      {groups.map((g) => (
        <div className="section" key={g.key}>
          <div className="section-header">
            <h3>{g.label}</h3>
          </div>
          <div className="card" style={{ padding: 0, overflow: "hidden" }}>
            <div style={{ marginTop: -1 }}>
              {g.rows.map((c) => (
                <ChangeRow key={c.id} change={c} busy={busy} onUndo={undo} timeOnly />
              ))}
            </div>
          </div>
        </div>
      ))}

      {error && (
        <div className="section">
          <div style={{ fontSize: 11.5, color: "var(--loss)", padding: "0 4px" }} role="alert">
            {error}
          </div>
        </div>
      )}

      {nextBefore && (
        <div className="section">
          <button
            type="button"
            className="btn ghost full"
            disabled={loading}
            onClick={() => load(nextBefore)}
          >
            {loading ? "Loading…" : "Load more"}
          </button>
        </div>
      )}

      <div className="section">
        <div
          style={{ fontSize: 11.5, color: "var(--muted)", padding: "0 4px 24px", lineHeight: 1.5 }}
        >
          Changes are kept for 180 days. Undo puts back exactly what an app changed or deleted, and
          leaves alone anything you've edited since.
        </div>
      </div>
    </div>
  );
}
