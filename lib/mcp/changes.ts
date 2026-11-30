import "server-only";
// The change log behind connected apps' writes: every change an app makes
// through MCP is recorded with what's needed to undo it, and the user can undo
// any change from Account → Connected apps.
//
// Undo is exact or refused. Each change keeps a snapshot of what it wrote; if
// the user (or another change) has altered that since, undo refuses rather than
// overwrite their later edit. Undo runs in the user's owner DB context, so the
// queries' per-user scoping still applies.
import { randomUUID } from "node:crypto";
import { and, desc, eq, gt, isNull, lt, or, sql } from "drizzle-orm";
import { getAppDb } from "@/lib/db/context";
import { listBuckets } from "@/lib/db/queries/buckets";
import { deleteJournalEntry, getJournalEntry, type JournalEntry } from "@/lib/db/queries/journal";
import { getPlan, upsertPlan } from "@/lib/db/queries/plan";
import {
  deleteTransactionBatch,
  listTransactionsByBucket,
  type Transaction,
} from "@/lib/db/queries/transactions";
import { mcpChange } from "@/lib/db/schema";

/** The fields of a transaction an undo compares before deleting it. */
const TXN_SNAPSHOT_FIELDS = [
  "id",
  "bucketId",
  "ticker",
  "kind",
  "tradeDate",
  "units",
  "amount",
  "value",
  "pricePerUnit",
  "fee",
  "note",
  "quoteSource",
] as const;
type TxnSnapshot = Pick<Transaction, (typeof TXN_SNAPSHOT_FIELDS)[number]>;

// Pinning or archiving counts as the user acting on an entry, so undo refuses then.
const JOURNAL_SNAPSHOT_FIELDS = [
  "id",
  "kind",
  "title",
  "body",
  "url",
  "tags",
  "pinned",
  "archivedAt",
] as const;
type JournalSnapshot = Pick<JournalEntry, (typeof JOURNAL_SNAPSHOT_FIELDS)[number]>;

export type UndoSpec =
  | { kind: "journal"; entry: JournalSnapshot }
  | { kind: "plan"; before: string; after: string }
  | { kind: "transactions"; bucketId: string; importBatchId: string; rows: TxnSnapshot[] };

export interface ChangeSummary {
  id: string;
  clientId: string;
  clientLabel: string;
  tool: string;
  summary: string;
  createdAt: Date;
  undoneAt: Date | null;
}

export type UndoResult =
  | { ok: true }
  | { ok: false; error: "not_found" | "already_undone" | "changed_since"; message: string };

function pick<T, K extends keyof T>(row: T, keys: readonly K[]): Pick<T, K> {
  const out = {} as Pick<T, K>;
  for (const k of keys) out[k] = row[k];
  return out;
}

export function journalSnapshot(row: JournalEntry): JournalSnapshot {
  return pick(row, JOURNAL_SNAPSHOT_FIELDS);
}

export function transactionSnapshots(rows: Transaction[]): TxnSnapshot[] {
  return rows.map((r) => pick(r, TXN_SNAPSHOT_FIELDS));
}

function same(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** Record a change. Call inside the same DB transaction as the write. */
export function recordChange(input: {
  userId: string;
  clientId: string;
  clientLabel: string;
  tool: string;
  summary: string;
  undo: UndoSpec;
  requestHash?: string | null;
}): string {
  pruneOldChanges();
  const id = randomUUID();
  getAppDb()
    .insert(mcpChange)
    .values({ id, ...input, createdAt: new Date(), undoneAt: null })
    .run();
  return id;
}

/** How long a repeated identical call counts as a retry of the first. */
export const DUPLICATE_WINDOW_MS = 10 * 60 * 1000;

/**
 * The change an identical call (same app, tool and arguments) made within the
 * duplicate window, if it hasn't been undone. Lets a retried write return the
 * first result instead of applying twice.
 */
export function findRecentDuplicate(
  userId: string,
  clientId: string,
  requestHash: string,
  now = Date.now(),
): { id: string; summary: string; createdAt: Date } | null {
  return (
    getAppDb()
      .select({ id: mcpChange.id, summary: mcpChange.summary, createdAt: mcpChange.createdAt })
      .from(mcpChange)
      .where(
        and(
          eq(mcpChange.userId, userId),
          eq(mcpChange.clientId, clientId),
          eq(mcpChange.requestHash, requestHash),
          gt(mcpChange.createdAt, new Date(now - DUPLICATE_WINDOW_MS)),
          isNull(mcpChange.undoneAt),
        ),
      )
      .orderBy(desc(mcpChange.createdAt))
      .get() ?? null
  );
}

/** How long changes stay listed (and undoable) before they're deleted. */
export const CHANGE_RETENTION_DAYS = 180;
const CHANGE_PRUNE_INTERVAL_MS = 60 * 60 * 1000;
let lastChangePrune = 0;

/** Delete changes older than the retention window. Throttled to once an hour. */
function pruneOldChanges(now = Date.now()): void {
  if (now - lastChangePrune < CHANGE_PRUNE_INTERVAL_MS) return;
  lastChangePrune = now;
  const cutoff = new Date(now - CHANGE_RETENTION_DAYS * 86_400_000);
  getAppDb().delete(mcpChange).where(lt(mcpChange.createdAt, cutoff)).run();
}

export interface ChangePage {
  changes: ChangeSummary[];
  /** Pass as `before` to get the next (older) page; null when there are no more. */
  nextBefore: string | null;
}

/**
 * The user's changes by connected apps, newest first, a page at a time.
 * `before` is the `nextBefore` of the previous page (an ISO time; the page
 * holds changes strictly older than it); `clientId` narrows to one app.
 */
export function listChanges(
  userId: string,
  opts: { limit?: number; before?: string | null; clientId?: string | null } = {},
): ChangePage {
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 100);
  const where = [eq(mcpChange.userId, userId)];
  // Cursor = "<ISO time>|<id>" of the previous page's last row, so rows that
  // share a millisecond aren't skipped at a page boundary.
  if (opts.before) {
    const [iso, lastId] = opts.before.split("|");
    const t = new Date(iso);
    if (!Number.isNaN(t.getTime())) {
      const older = lt(mcpChange.createdAt, t);
      const tie = lastId ? and(eq(mcpChange.createdAt, t), lt(mcpChange.id, lastId)) : undefined;
      where.push(tie ? (or(older, tie) ?? older) : older);
    }
  }
  if (opts.clientId) where.push(eq(mcpChange.clientId, opts.clientId));
  const rows = getAppDb()
    .select({
      id: mcpChange.id,
      clientId: mcpChange.clientId,
      clientLabel: mcpChange.clientLabel,
      tool: mcpChange.tool,
      summary: mcpChange.summary,
      createdAt: mcpChange.createdAt,
      undoneAt: mcpChange.undoneAt,
    })
    .from(mcpChange)
    .where(and(...where))
    .orderBy(desc(mcpChange.createdAt), desc(mcpChange.id))
    .limit(limit + 1)
    .all()
    .map((r) => ({ ...r, undoneAt: r.undoneAt ?? null }));
  const changes = rows.slice(0, limit);
  const last = changes[changes.length - 1];
  return {
    changes,
    nextBefore: rows.length > limit && last ? `${last.createdAt.toISOString()}|${last.id}` : null,
  };
}

/** The apps that have made changes for this user, most recent first, for the filter. */
export function listChangeClients(userId: string): { clientId: string; clientLabel: string }[] {
  const lastAt = sql<number>`max(${mcpChange.createdAt})`;
  return getAppDb()
    .select({
      clientId: mcpChange.clientId,
      clientLabel: sql<string>`max(${mcpChange.clientLabel})`,
    })
    .from(mcpChange)
    .where(eq(mcpChange.userId, userId))
    .groupBy(mcpChange.clientId)
    .orderBy(desc(lastAt))
    .all();
}

const CHANGED_SINCE: Record<UndoSpec["kind"], string> = {
  journal: "That journal entry was edited or removed since, so it wasn't undone.",
  plan: "Your plan changed since this edit. Undo the later changes first, or edit the plan yourself.",
  transactions:
    "Some of those transactions were edited or removed since, so nothing was undone. Edit them in History instead.",
};

/** Reverse one change, if what it wrote is still exactly as it left it. */
function reverse(spec: UndoSpec): boolean {
  switch (spec.kind) {
    case "journal": {
      const current = getJournalEntry(spec.entry.id);
      if (!current || !same(journalSnapshot(current), spec.entry)) return false;
      deleteJournalEntry(spec.entry.id);
      return true;
    }
    case "plan": {
      const current = getPlan();
      if ((current?.markdown ?? "") !== spec.after) return false;
      upsertPlan({ markdown: spec.before, selectedModelId: current?.selectedModelId ?? null });
      return true;
    }
    case "transactions": {
      const owned = listBuckets().map((b) => b.id);
      if (!owned.includes(spec.bucketId)) return false;
      const byId = new Map(listTransactionsByBucket(spec.bucketId).map((t) => [t.id, t]));
      const batch = [...byId.values()].filter((t) => t.importBatchId === spec.importBatchId);
      if (batch.length !== spec.rows.length) return false;
      for (const snap of spec.rows) {
        const current = byId.get(snap.id);
        if (!current || !same(pick(current, TXN_SNAPSHOT_FIELDS), snap)) return false;
      }
      deleteTransactionBatch(spec.importBatchId, [spec.bucketId]);
      return true;
    }
  }
}

/**
 * Undo `changeId` for `userId`. Runs in the caller's DB context (the user's
 * owner context) as one transaction: the reversal and the `undoneAt` mark land
 * together or not at all.
 */
export function undoChange(userId: string, changeId: string): UndoResult {
  const db = getAppDb();
  const row = db
    .select()
    .from(mcpChange)
    .where(and(eq(mcpChange.id, changeId), eq(mcpChange.userId, userId)))
    .get();
  if (!row) return { ok: false, error: "not_found", message: "No such change." };
  if (row.undoneAt) {
    return { ok: false, error: "already_undone", message: "This change was already undone." };
  }
  const spec = row.undo as UndoSpec;
  const done = db.transaction(() => {
    if (!reverse(spec)) return false;
    db.update(mcpChange).set({ undoneAt: new Date() }).where(eq(mcpChange.id, row.id)).run();
    return true;
  });
  if (!done) return { ok: false, error: "changed_since", message: CHANGED_SINCE[spec.kind] };
  return { ok: true };
}
