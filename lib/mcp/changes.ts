import "server-only";
// The change log behind connected apps' writes: every change an app makes
// through MCP is recorded with what's needed to undo it, and the user can undo
// any change from Account → Connected apps.
//
// Undo is exact or refused. Each change keeps a snapshot of what it wrote (an
// add), of each row before and after (an edit), or of each row it removed (a
// delete), plus any holdings metadata row an edit or delete made disappear. If the user (or another change) has altered that since, undo
// refuses rather than overwrite their later edit. Undo runs in the user's owner
// DB context, so the queries' per-user scoping still applies.
//
// The log is also the meter for each app's change budget (lib/mcp/limits.ts):
// rows are counted per user and app over a rolling window.
import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, gt, inArray, isNull, lt, or, sql } from "drizzle-orm";
import { getAppDb } from "@/lib/db/context";
import { deleteAccountCheck } from "@/lib/db/queries/account-checks";
import { listBuckets, updateBucket } from "@/lib/db/queries/buckets";
import {
  deleteAccountEarmark,
  type Earmark,
  listEarmarks,
  reinstateEarmarks,
  restoreEarmark,
} from "@/lib/db/queries/earmarks";
import { type HoldingRow, listHoldings, setHoldingNoTarget } from "@/lib/db/queries/holdings";
import {
  deleteJournalEntry,
  getJournalEntry,
  type JournalEntry,
  restoreJournalEntries,
} from "@/lib/db/queries/journal";
import {
  assignTarget,
  currentTarget,
  deleteModelPortfolio,
  getModelPortfolio,
  getOwnModelRow,
  type ModelPortfolioRow,
  restoreModelRow,
  TargetError,
  type TargetScope,
  targetsUsing,
} from "@/lib/db/queries/models";
import { getPlan, upsertPlan } from "@/lib/db/queries/plan";
import {
  holdingRowsForBuckets,
  restoreHoldingRows,
  syncedBrokerForTicker,
} from "@/lib/db/queries/project-holdings";
import {
  deleteTransactionBatch,
  getOwnedTransactions,
  listTransactionsByBucket,
  restoreTransactions,
  type Transaction,
} from "@/lib/db/queries/transactions";
import { mcpChange } from "@/lib/db/schema";
import { tickerKey } from "@/lib/market/sources";
import {
  type AnchorRow,
  describeAnchorProblems,
  newAnchorProblems,
} from "@/lib/portfolio/anchor-integrity";
import { describeRules } from "@/lib/portfolio/rules-text";
import { readStoredRules } from "@/lib/portfolio/target-rules";
import { TXN_KIND_LABEL } from "@/lib/portfolio/txn-display";
import { logSecurityEvent } from "@/lib/security-log";
import { MCP_LIMITS } from "./limits";

/** The fields of a transaction an add's undo compares before deleting it. */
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

/**
 * What an undo needs. Adds keep what they wrote; edits keep every column of
 * each row before and after; deletes keep every column of each removed row, so
 * undo puts it back exactly, under its original id.
 */
export type UndoSpec =
  | { kind: "journal"; entry: JournalSnapshot }
  | { kind: "journal_edit"; before: JournalEntry; after: JournalEntry }
  | { kind: "journal_delete"; entries: JournalEntry[] }
  | { kind: "plan"; before: string; after: string }
  | { kind: "transactions"; bucketId: string; importBatchId: string; rows: TxnSnapshot[] }
  | {
      kind: "transactions_edit";
      rows: { before: Transaction; after: Transaction }[];
      /** Holdings metadata rows the edit's rebuild dropped, to put back on undo. */
      holdings?: HoldingRow[];
      /** Holdings the edit marked "No target", by moving a marked one's rows to them. */
      marked?: { bucketId: string; holdingKey: string }[];
    }
  | {
      kind: "transactions_delete";
      rows: Transaction[];
      holdings?: HoldingRow[];
      /** Purposes of the cash accounts the delete left with no rows. */
      purposes?: Earmark[];
    }
  | { kind: "model"; model: ModelPortfolioRow }
  | { kind: "model_edit"; before: ModelPortfolioRow; after: ModelPortfolioRow }
  | {
      kind: "target";
      target: TargetScope;
      /** "your plan" or the portfolio's name, as it was. */
      targetLabel: string;
      before: string | null;
      after: string | null;
      /** Template names as they were, for the change's details. */
      beforeName: string | null;
      afterName: string | null;
    }
  | {
      kind: "no_target";
      bucketId: string;
      /** The holding's `holdingMarkKey`, or null when the whole portfolio changed. */
      holdingKey: string | null;
      /** The portfolio's or holding's name, as it was. */
      label: string;
      /** The mark this change set; before it was the opposite. */
      after: boolean;
    }
  | {
      kind: "cash_purpose";
      /** The account and its portfolio, as they were named. */
      label: string;
      /** The account's stored purpose before; null when it had none. */
      before: Earmark | null;
      after: Earmark;
    }
  | {
      kind: "account_check";
      checkId: string;
      portfolio: string;
      /** The day the broker's or bank's figures are from. */
      asOf: string;
      rows: {
        id: number;
        name: string;
        outcome: string;
        record: number;
        /** The broker's figure: the total, for accounts checked `together`. */
        shown: number;
        together?: string[];
      }[];
    };

/** Names a holding within its portfolio for undo; row ids don't survive a rebuild. */
export const holdingMarkKey = (h: Pick<HoldingRow, "positionKey" | "ticker">): string =>
  h.positionKey ?? tickerKey(h.ticker);

/** One field's change, as the user sees it. */
export interface ChangeField {
  name: string;
  before: string | null;
  after: string | null;
}

/** One affected row, plan line or entry, as the user sees it. */
export interface ChangeItem {
  label: string;
  /** For plan lines: whether the line was added or removed. */
  change?: "added" | "removed";
  /** For edits: the fields that changed. For deletes: what the row held. */
  fields?: ChangeField[];
}

/** What a change did, for the Changes by apps screen. */
export interface ChangeDetail {
  action: "add" | "edit" | "delete";
  items: ChangeItem[];
}

export interface ChangeSummary {
  id: string;
  clientId: string;
  clientLabel: string;
  tool: string;
  summary: string;
  createdAt: Date;
  undoneAt: Date | null;
  detail: ChangeDetail | null;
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

/** JSON with object keys sorted and undefined dropped, so equal values compare equal. */
export function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : 1));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function same(a: unknown, b: unknown): boolean {
  return stableJson(a) === stableJson(b);
}

/** A null field the same as a missing one, so a snapshot logged before a column existed
 * still matches the row. */
const setFields = (row: object) =>
  Object.fromEntries(Object.entries(row).filter(([, v]) => v !== null));

/** A row's fields for comparison, without its update timestamp. */
function txnFields(row: Transaction): Record<string, unknown> {
  const { updatedAt: _, ...rest } = row;
  return setFields(rest);
}

/** Two snapshots of one template match. */
const sameModel = (a: ModelPortfolioRow, b: ModelPortfolioRow) => same(setFields(a), setFields(b));

/** Two snapshots of one ledger row match, ignoring the update timestamp. */
export function sameTxn(a: Transaction, b: Transaction): boolean {
  return same(txnFields(a), txnFields(b));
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
  deletedRows?: number;
  editedRows?: number;
}): string {
  pruneOldChanges();
  const id = randomUUID();
  getAppDb()
    .insert(mcpChange)
    .values({
      id,
      ...input,
      deletedRows: input.deletedRows ?? 0,
      editedRows: input.editedRows ?? 0,
      createdAt: new Date(),
      undoneAt: null,
    })
    .run();
  logSecurityEvent("app_change", { userId: input.userId, detail: input.tool });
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

// ── Budgets ──────────────────────────────────────────────────────────────

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

/** A spent budget: why, and when enough of it frees up. */
export interface BudgetRefusal {
  message: string;
  resetsAt: Date;
}

function untilText(at: Date, now: number): string {
  const minutes = Math.max(1, Math.ceil((at.getTime() - now) / 60_000));
  const span =
    minutes < 90 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
  return `${at.toISOString().slice(0, 16).replace("T", " ")} UTC (in ${span})`;
}

/** Rows a change is about to delete or overwrite, for the row budgets. */
export interface ChangeCost {
  deleting?: number;
  editing?: number;
}

/**
 * Refusal when `adding` more rows to what this app already spent in the last
 * day (oldest first) would pass `cap`, with when enough frees up; else null.
 */
function rowBudget(
  rows: { createdAt: Date; n: number }[],
  adding: number,
  cap: number,
  verb: { past: string; present: string },
  now: number,
): BudgetRefusal | null {
  if (adding <= 0) return null;
  let spent = rows.reduce((n, r) => n + r.n, 0);
  if (spent + adding <= cap) return null;
  const used = spent;
  let resetsAt = new Date(now + DAY_MS);
  for (const r of rows) {
    spent -= r.n;
    if (spent + adding <= cap) {
      resetsAt = new Date(r.createdAt.getTime() + DAY_MS);
      break;
    }
  }
  return {
    resetsAt,
    message: `This app has ${verb.past} ${used} row${used === 1 ? "" : "s"} in the last 24 hours; ${verb.present} ${adding} more would pass its limit of ${cap} a day, so nothing was changed. Enough frees up at ${untilText(resetsAt, now)}.`,
  };
}

/**
 * Whether `clientId` may make one more change for `userId` that deletes or
 * overwrites the rows in `cost`. Counts this app's logged changes (undone ones
 * included) over a rolling hour and day. Null when allowed. Call inside the
 * write's DB transaction so two concurrent calls can't both take the last slot.
 */
export function checkBudget(
  userId: string,
  clientId: string,
  cost: ChangeCost = {},
  now = Date.now(),
): BudgetRefusal | null {
  const rows = getAppDb()
    .select({
      createdAt: mcpChange.createdAt,
      deletedRows: mcpChange.deletedRows,
      editedRows: mcpChange.editedRows,
    })
    .from(mcpChange)
    .where(
      and(
        eq(mcpChange.userId, userId),
        eq(mcpChange.clientId, clientId),
        gt(mcpChange.createdAt, new Date(now - DAY_MS)),
      ),
    )
    .orderBy(asc(mcpChange.createdAt))
    .all();
  const hour = rows.filter((r) => r.createdAt.getTime() > now - HOUR_MS);
  const { changesPerHour, changesPerDay, deletedRowsPerDay, editedRowsPerDay } = MCP_LIMITS;
  if (hour.length >= changesPerHour) {
    const resetsAt = new Date(hour[hour.length - changesPerHour].createdAt.getTime() + HOUR_MS);
    return {
      resetsAt,
      message: `This app has reached its limit of ${changesPerHour} changes an hour, so nothing was changed. It can make the next change at ${untilText(resetsAt, now)}.`,
    };
  }
  if (rows.length >= changesPerDay) {
    const resetsAt = new Date(rows[rows.length - changesPerDay].createdAt.getTime() + DAY_MS);
    return {
      resetsAt,
      message: `This app has reached its limit of ${changesPerDay} changes a day, so nothing was changed. It can make the next change at ${untilText(resetsAt, now)}.`,
    };
  }
  return (
    rowBudget(
      rows.map((r) => ({ createdAt: r.createdAt, n: r.deletedRows })),
      cost.deleting ?? 0,
      deletedRowsPerDay,
      { past: "deleted", present: "deleting" },
      now,
    ) ??
    rowBudget(
      rows.map((r) => ({ createdAt: r.createdAt, n: r.editedRows })),
      cost.editing ?? 0,
      editedRowsPerDay,
      { past: "edited", present: "editing" },
      now,
    )
  );
}

// ── Retention and listing ───────────────────────────────────────────────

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
      undo: mcpChange.undo,
    })
    .from(mcpChange)
    .where(and(...where))
    .orderBy(desc(mcpChange.createdAt), desc(mcpChange.id))
    .limit(limit + 1)
    .all()
    .map(({ undo, ...r }) => ({
      ...r,
      undoneAt: r.undoneAt ?? null,
      detail: safeDescribe(undo),
    }));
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

// ── Details for the Changes by apps screen ──────────────────────────────

function fmtNum(n: number | null | undefined, digits = 4): string | null {
  if (n === null || n === undefined) return null;
  return n.toLocaleString("en-US", { maximumFractionDigits: digits });
}

function kindLabel(kind: string): string {
  const label = (TXN_KIND_LABEL as Record<string, string>)[kind] ?? kind;
  return kind === "opening" ? "Starting balance" : label;
}

/** "EXAMPLE-FUND-A · Buy · 2026-01-02" */
export function txnLabel(row: Pick<Transaction, "ticker" | "kind" | "tradeDate">): string {
  return `${row.ticker} · ${kindLabel(row.kind)} · ${row.tradeDate}`;
}

type TxnFieldRow = Pick<
  Transaction,
  "tradeDate" | "kind" | "ticker" | "units" | "amount" | "value" | "pricePerUnit" | "fee" | "note"
>;

const TXN_FIELDS: { name: string; get: (r: TxnFieldRow) => string | null }[] = [
  { name: "Date", get: (r) => r.tradeDate },
  { name: "Type", get: (r) => kindLabel(r.kind) },
  { name: "Ticker", get: (r) => r.ticker },
  { name: "Units", get: (r) => fmtNum(r.units) },
  // The stored amount is signed by kind; people read the magnitude.
  { name: "Amount (฿)", get: (r) => fmtNum(Math.abs(r.amount), 2) },
  { name: "Value (฿)", get: (r) => fmtNum(r.value, 2) },
  { name: "Price per unit", get: (r) => fmtNum(r.pricePerUnit) },
  { name: "Fee (฿)", get: (r) => fmtNum(r.fee, 2) },
  { name: "Note", get: (r) => r.note || null },
];

function txnValues(row: TxnFieldRow): ChangeField[] {
  return TXN_FIELDS.filter((f) => !["Date", "Type", "Ticker"].includes(f.name))
    .map((f) => ({ name: f.name, before: f.get(row), after: null }))
    .filter((f) => f.before !== null && f.before !== "0");
}

function txnDiff(before: TxnFieldRow, after: TxnFieldRow): ChangeField[] {
  return TXN_FIELDS.map((f) => ({
    name: f.name,
    before: f.get(before),
    after: f.get(after),
  })).filter((f) => f.before !== f.after);
}

function excerpt(text: string | null | undefined, max = 80): string | null {
  if (!text) return null;
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function journalLabel(e: Pick<JournalEntry, "kind" | "title" | "body">): string {
  return `${e.kind[0].toUpperCase()}${e.kind.slice(1)}: ${e.title || excerpt(e.body, 60) || "(empty)"}`;
}

const JOURNAL_FIELDS: {
  name: string;
  get: (e: Pick<JournalEntry, "kind" | "title" | "body" | "url" | "tags">) => string | null;
}[] = [
  { name: "Kind", get: (e) => e.kind },
  { name: "Title", get: (e) => e.title || null },
  { name: "Text", get: (e) => excerpt(e.body, 160) },
  { name: "Link", get: (e) => e.url || null },
  { name: "Tags", get: (e) => (e.tags?.length ? e.tags.join(", ") : null) },
];

/** A plan line as people read it: a heading named as a section, a list item without its bullet. */
function planLineLabel(line: string): string {
  const marks = line.match(/^#{1,6}(?=\s)/);
  const heading = marks && line.slice(marks[0].length).trim();
  if (heading) return `${heading} (section)`;
  return line.replace(/^\s*[-*]\s+/, "").trim();
}

/** Lines in `a` not matched in `b`, counting repeats, ignoring blank lines. */
function linesMissing(a: string, b: string): string[] {
  const pool = new Map<string, number>();
  for (const l of b.split("\n")) if (l.trim()) pool.set(l, (pool.get(l) ?? 0) + 1);
  const out: string[] = [];
  for (const l of a.split("\n")) {
    if (!l.trim()) continue;
    const n = pool.get(l) ?? 0;
    if (n > 0) pool.set(l, n - 1);
    else out.push(l);
  }
  return out;
}

/** describeChange, or null when a logged spec isn't the shape it expects. */
function safeDescribe(undo: unknown): ChangeDetail | null {
  try {
    return undo && typeof undo === "object" ? describeChange(undo as UndoSpec) : null;
  } catch {
    return null;
  }
}

/** What a logged change did, in the user's terms. Null for an unknown shape. */
export function describeChange(spec: UndoSpec): ChangeDetail | null {
  switch (spec.kind) {
    case "journal":
      return { action: "add", items: [{ label: journalLabel(spec.entry) }] };
    case "journal_edit":
      return {
        action: "edit",
        items: [
          {
            label: journalLabel(spec.before),
            fields: JOURNAL_FIELDS.map((f) => ({
              name: f.name,
              before: f.get(spec.before),
              after: f.get(spec.after),
            })).filter((f) => f.before !== f.after),
          },
        ],
      };
    case "journal_delete":
      return {
        action: "delete",
        items: spec.entries.map((e) => ({
          label: journalLabel(e),
          fields: JOURNAL_FIELDS.slice(1)
            .map((f) => ({ name: f.name, before: f.get(e), after: null }))
            .filter((f) => f.before !== null),
        })),
      };
    case "plan": {
      const removed = linesMissing(spec.before, spec.after);
      const added = linesMissing(spec.after, spec.before);
      const action = added.length === 0 ? "delete" : removed.length === 0 ? "add" : "edit";
      return {
        action,
        items: [
          ...removed.map((l) => ({ label: planLineLabel(l), change: "removed" as const })),
          ...added.map((l) => ({ label: planLineLabel(l), change: "added" as const })),
        ],
      };
    }
    case "transactions":
      return { action: "add", items: spec.rows.map((r) => ({ label: txnLabel(r) })) };
    case "transactions_edit":
      return {
        action: "edit",
        items: spec.rows.map(({ before, after }) => ({
          label: txnLabel(before),
          fields: txnDiff(before, after),
        })),
      };
    case "transactions_delete":
      return {
        action: "delete",
        items: spec.rows.map((r) => ({ label: txnLabel(r), fields: txnValues(r) })),
      };
    case "model":
      return {
        action: "add",
        items: [{ label: `Template: ${spec.model.name}`, fields: modelValues(spec.model) }],
      };
    case "model_edit":
      return {
        action: "edit",
        items: [
          {
            label: `Template: ${spec.before.name}`,
            fields: MODEL_FIELDS.map((f) => ({
              name: f.name,
              before: f.get(spec.before),
              after: f.get(spec.after),
            })).filter((f) => f.before !== f.after),
          },
        ],
      };
    case "target":
      return {
        action: "edit",
        items: [
          {
            label: `Target for ${spec.targetLabel}`,
            fields: [{ name: "Template", before: spec.beforeName, after: spec.afterName }],
          },
        ],
      };
    case "no_target": {
      const text = (marked: boolean) => (marked ? "No target" : "Counts toward the target");
      return {
        action: "edit",
        items: [
          {
            label: spec.label,
            fields: [{ name: "Target", before: text(!spec.after), after: text(spec.after) }],
          },
        ],
      };
    }
    case "cash_purpose":
      return {
        action: "edit",
        items: [
          {
            label: spec.label,
            fields: PURPOSE_FIELDS.map((f) => ({
              name: f.name,
              before: f.get(spec.before),
              after: f.get(spec.after),
            })).filter((f) => f.before !== f.after),
          },
        ],
      };
    case "account_check":
      return {
        action: "add",
        items: spec.rows.map((r) => {
          const gap = `Differs: ${fmtNum(r.record)} here, ${fmtNum(r.shown)} at the broker or bank${
            r.together ? ` for ${r.together.join(" + ")}` : ""
          }`;
          return {
            label: `${r.name} · ${r.outcome === "matched" ? "Matched" : gap} · ${spec.asOf}`,
          };
        }),
      };
    default:
      return null;
  }
}

const PURPOSE_FIELDS: { name: string; get: (e: Earmark | null) => string | null }[] = [
  { name: "Role", get: (e) => (e?.role === "reserved" ? "Reserved" : "Investable") },
  { name: "Label", get: (e) => e?.purpose || null },
];

/** A template's mix in one line, e.g. "Equity (EXAMPLE-FUND-A) 60%, Bonds 40%". */
export function mixLabel(
  mix: readonly { label: string; pct: number; ticker?: string | null }[] | null,
): string {
  return (mix ?? [])
    .map((s) => `${s.label}${s.ticker && s.ticker !== s.label ? ` (${s.ticker})` : ""} ${s.pct}%`)
    .join(", ");
}

/** A template's rules in one line; null for a list of funds. */
export function rulesLabel(m: Pick<ModelPortfolioRow, "rules" | "allocation">): string | null {
  const stored = readStoredRules(m);
  if (stored.kind !== "rules") return null;
  const names = new Map(listBuckets().map((b) => [b.id, b.name]));
  return describeRules(stored.rules, (id) => names.get(id)).join(". ");
}

const MODEL_FIELDS: { name: string; get: (m: ModelPortfolioRow) => string | null }[] = [
  { name: "Name", get: (m) => m.name },
  { name: "Tagline", get: (m) => m.tagline },
  { name: "Mix", get: (m) => mixLabel(m.allocation) },
  { name: "Rules", get: rulesLabel },
];

function modelValues(m: ModelPortfolioRow): ChangeField[] {
  return MODEL_FIELDS.slice(1)
    .map((f) => ({ name: f.name, before: null, after: f.get(m) }))
    .filter((f) => f.after);
}

// ── Undo ────────────────────────────────────────────────────────────────

const CHANGED_SINCE: Record<UndoSpec["kind"], string> = {
  journal: "That journal entry was edited or removed since, so it wasn't undone.",
  journal_edit: "That journal entry was edited or removed since, so it wasn't undone.",
  journal_delete: "Those journal entries can't be put back as they were, so nothing was undone.",
  plan: "Your plan changed since this edit. Undo the later changes first, or edit the plan yourself.",
  transactions:
    "Some of those transactions were edited or removed since, so nothing was undone. Edit them in History instead.",
  transactions_edit:
    "Some of those transactions were edited or removed since, so nothing was undone. Edit them in History instead.",
  transactions_delete:
    "Those transactions can't be put back as they were, so nothing was undone. Add them again in History instead.",
  model: "That template was edited or removed since, so it wasn't undone.",
  model_edit: "That template was edited or removed since, so it wasn't undone.",
  target: "That target was changed since, so it wasn't undone.",
  no_target: "That portfolio or holding was changed since, so it wasn't undone.",
  cash_purpose: "That account's purpose was changed since, so it wasn't undone.",
  account_check: "That check is no longer there, so it wasn't undone.",
};

/**
 * Refusal text when changing a portfolio's ledger from `before` to `after`
 * would break its balance rows (see anchor-integrity), or null.
 */
function anchorRefusal(before: AnchorRow[], after: AnchorRow[]): string | null {
  const problems = newAnchorProblems(before, after);
  if (problems.length === 0) return null;
  return `Undoing this would break your balances: ${describeAnchorProblems(problems)}. Nothing was undone. Change the later balance in History first.`;
}

/** Group rows by bucket. */
function byBucket<T extends { bucketId: string }>(rows: T[]): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const r of rows) out.set(r.bucketId, [...(out.get(r.bucketId) ?? []), r]);
  return out;
}

/**
 * Refusal when putting `rows` back would add a manual row for a ticker a
 * broker connection now syncs into that portfolio (it would count twice).
 */
function brokerRefusal(rows: Transaction[]): string | null {
  for (const r of rows) {
    const broker = syncedBrokerForTicker(r.bucketId, r.ticker);
    if (broker) {
      return `A broker connection (${broker}) now keeps ${r.ticker} up to date in that portfolio, so putting the earlier row back would count it twice. Nothing was undone.`;
    }
  }
  return null;
}

/**
 * Put ledger rows back, then the holding details the change made disappear.
 * A holding's details return only where the restore's rebuild just created a
 * default row; one that already existed (the user added the fund again and set
 * its details since) is left as it is.
 */
function restoreLedger(
  rows: Transaction[],
  holdings: HoldingRow[],
  owned: string[],
  refusal: string,
): true | string {
  const bucketIds = [...new Set(rows.map((r) => r.bucketId))];
  const existing = new Set(holdingRowsForBuckets(bucketIds).map((h) => h.id));
  if (!restoreTransactions(rows, owned)) return refusal;
  return restoreHoldingRows(holdings, owned, existing) || refusal;
}

/** The holding `key` names (see {@link holdingMarkKey}), as it is now. */
const holdingAt = (bucketId: string, key: string) =>
  listHoldings(bucketId).find((h) => holdingMarkKey(h) === key);

/**
 * Whether one of `later` changes set the same "No target" mark. It is only on or off, so
 * after on, off, on it reads as the first change left it, though that change is no longer
 * what set it. The row keeps no time for the mark, so one the user cleared and set again
 * in the app can't be told apart.
 */
function noTargetSetLater(
  later: readonly UndoSpec[],
  item: { bucketId: string; holdingKey: string | null },
): boolean {
  const same = (x: { bucketId: string; holdingKey: string | null }) =>
    x.bucketId === item.bucketId && x.holdingKey === item.holdingKey;
  return later.some(
    (s) =>
      (s.kind === "no_target" && same(s)) ||
      (s.kind === "transactions_edit" && (s.marked ?? []).some(same)),
  );
}

/**
 * Reverse one change if what it wrote is still exactly as it left it: true, or why not.
 * `later` holds the user's changes logged after it and not undone, whichever app made them.
 */
function reverse(spec: UndoSpec, later: readonly UndoSpec[]): true | string {
  switch (spec.kind) {
    case "journal": {
      const current = getJournalEntry(spec.entry.id);
      if (!current || !same(journalSnapshot(current), spec.entry)) return CHANGED_SINCE.journal;
      deleteJournalEntry(spec.entry.id);
      return true;
    }
    case "journal_edit": {
      const current = getJournalEntry(spec.after.id);
      if (!current || !same(current, spec.after)) return CHANGED_SINCE.journal_edit;
      return restoreJournalEntries([spec.before]) || CHANGED_SINCE.journal_edit;
    }
    case "journal_delete": {
      if (spec.entries.some((e) => getJournalEntry(e.id))) return CHANGED_SINCE.journal_delete;
      return restoreJournalEntries(spec.entries) || CHANGED_SINCE.journal_delete;
    }
    case "plan": {
      const current = getPlan();
      if ((current?.markdown ?? "") !== spec.after) return CHANGED_SINCE.plan;
      upsertPlan({ markdown: spec.before, selectedModelId: current?.selectedModelId ?? null });
      return true;
    }
    case "transactions": {
      const owned = listBuckets().map((b) => b.id);
      if (!owned.includes(spec.bucketId)) return CHANGED_SINCE.transactions;
      const ledger = listTransactionsByBucket(spec.bucketId);
      const byId = new Map(ledger.map((t) => [t.id, t]));
      const batch = ledger.filter((t) => t.importBatchId === spec.importBatchId);
      if (batch.length !== spec.rows.length) return CHANGED_SINCE.transactions;
      for (const snap of spec.rows) {
        const current = byId.get(snap.id);
        if (!current || !same(pick(current, TXN_SNAPSHOT_FIELDS), snap)) {
          return CHANGED_SINCE.transactions;
        }
      }
      // Removing an app's starting balance after the user added a later
      // balance for the same fund would leave that later one with no start.
      const refusal = anchorRefusal(
        ledger,
        ledger.filter((t) => t.importBatchId !== spec.importBatchId),
      );
      if (refusal) return refusal;
      deleteTransactionBatch(spec.importBatchId, [spec.bucketId]);
      return true;
    }
    case "transactions_edit": {
      const owned = listBuckets().map((b) => b.id);
      const current = new Map(
        getOwnedTransactions(
          spec.rows.map((r) => r.after.id),
          owned,
        ).map((t) => [t.id, t]),
      );
      for (const { after } of spec.rows) {
        const now = current.get(after.id);
        if (!now || !sameTxn(now, after)) return CHANGED_SINCE.transactions_edit;
      }
      const befores = new Map(spec.rows.map((r) => [r.before.id, r.before]));
      for (const bucketId of byBucket(spec.rows.map((r) => r.after)).keys()) {
        const ledger = listTransactionsByBucket(bucketId);
        const refusal = anchorRefusal(
          ledger,
          ledger.map((t) => befores.get(t.id) ?? t),
        );
        if (refusal) return refusal;
      }
      const afters = new Map(spec.rows.map((r) => [r.after.id, r.after]));
      const synced = brokerRefusal(
        spec.rows
          .map((r) => r.before)
          .filter((b) => tickerKey(b.ticker) !== tickerKey(afters.get(b.id)?.ticker ?? "")),
      );
      if (synced) return synced;
      const restored = restoreLedger(
        spec.rows.map((r) => r.before),
        spec.holdings ?? [],
        owned,
        CHANGED_SINCE.transactions_edit,
      );
      if (restored !== true) return restored;
      // The marked holding stands on its own again, so its mark leaves the other one,
      // unless that one's own mark was set since.
      for (const m of spec.marked ?? []) {
        const holding = noTargetSetLater(later, m) ? null : holdingAt(m.bucketId, m.holdingKey);
        if (holding?.noTarget) setHoldingNoTarget(holding.id, false);
      }
      return true;
    }
    case "transactions_delete": {
      const owned = listBuckets().map((b) => b.id);
      if (!spec.rows.every((r) => owned.includes(r.bucketId))) {
        return CHANGED_SINCE.transactions_delete;
      }
      for (const [bucketId, rows] of byBucket(spec.rows)) {
        const ledger = listTransactionsByBucket(bucketId);
        const ids = new Set(ledger.map((t) => t.id));
        if (rows.some((r) => ids.has(r.id))) return CHANGED_SINCE.transactions_delete;
        const refusal = anchorRefusal(ledger, [...ledger, ...rows]);
        if (refusal) return refusal;
      }
      const synced = brokerRefusal(spec.rows);
      if (synced) return synced;
      const restored = restoreLedger(
        spec.rows,
        spec.holdings ?? [],
        owned,
        CHANGED_SINCE.transactions_delete,
      );
      if (restored === true) reinstateEarmarks(spec.purposes ?? []);
      return restored;
    }
    case "model": {
      const current = getOwnModelRow(spec.model.id);
      if (!current || !sameModel(current, spec.model)) return CHANGED_SINCE.model;
      const using = targetsUsing(spec.model.id);
      if (using.plan || using.bucketIds.length > 0) {
        return "That template is a target now. Set another target first, then undo this.";
      }
      deleteModelPortfolio(spec.model.id);
      return true;
    }
    case "model_edit": {
      const current = getOwnModelRow(spec.after.id);
      if (!current || !sameModel(current, spec.after)) return CHANGED_SINCE.model_edit;
      return restoreModelRow(spec.before) || CHANGED_SINCE.model_edit;
    }
    case "target": {
      if (currentTarget(spec.target) !== spec.after) return CHANGED_SINCE.target;
      if (spec.before !== null && !getModelPortfolio(spec.before)) {
        return "The earlier template no longer exists, so the target wasn't put back.";
      }
      try {
        assignTarget(spec.target, spec.before);
      } catch (e) {
        if (e instanceof TargetError) return CHANGED_SINCE.target;
        throw e;
      }
      return true;
    }
    case "no_target": {
      if (noTargetSetLater(later, spec)) return CHANGED_SINCE.no_target;
      if (spec.holdingKey === null) {
        const bucket = listBuckets().find((b) => b.id === spec.bucketId);
        if (bucket?.noTarget !== spec.after) return CHANGED_SINCE.no_target;
        updateBucket(bucket.id, { noTarget: !spec.after });
        return true;
      }
      const holding = holdingAt(spec.bucketId, spec.holdingKey);
      if (holding?.noTarget !== spec.after) return CHANGED_SINCE.no_target;
      setHoldingNoTarget(holding.id, !spec.after);
      return true;
    }
    case "cash_purpose": {
      const { before, after } = spec;
      const current = listEarmarks().find((e) => e.id === after.id);
      // Compared with its update time, which every change moves, the user's own in the app
      // included: a purpose set away and back since is no longer this change's.
      if (!current || !same(current, after)) return CHANGED_SINCE.cash_purpose;
      if (later.some((s) => s.kind === "cash_purpose" && s.after.id === after.id)) {
        return CHANGED_SINCE.cash_purpose;
      }
      if (before) return restoreEarmark(before) || CHANGED_SINCE.cash_purpose;
      deleteAccountEarmark(current.bucketId, current.ticker ?? "");
      return true;
    }
    case "account_check": {
      const ids = spec.rows.map((r) => r.id);
      return deleteAccountCheck(spec.checkId, ids) || CHANGED_SINCE.account_check;
    }
    default:
      return "This change can't be undone.";
  }
}

class UndoRefused extends Error {}

/** The tools whose changes can set a "No target" mark or a cash account's purpose. */
const SETTING_TOOLS = ["set_no_target", "set_cash_purpose", "edit_transactions"];

/** The user's changes to those settings made after `changeId` and not undone, by any app. */
function laterSettingChanges(userId: string, changeId: string): UndoSpec[] {
  // By rowid: two changes can share a millisecond, and only the oldest are ever deleted.
  return getAppDb()
    .select({ undo: mcpChange.undo })
    .from(mcpChange)
    .where(
      and(
        eq(mcpChange.userId, userId),
        inArray(mcpChange.tool, SETTING_TOOLS),
        isNull(mcpChange.undoneAt),
        sql`${mcpChange}.rowid > (select c.rowid from ${mcpChange} c where c.id = ${changeId})`,
      ),
    )
    .all()
    .map((r) => r.undo as UndoSpec);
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
  try {
    db.transaction(() => {
      const result = reverse(spec, laterSettingChanges(userId, row.id));
      // A refusal can come after part of the reversal was written (a holding
      // that can't be restored after its rows were): throwing rolls it all back.
      if (result !== true) throw new UndoRefused(result);
      db.update(mcpChange).set({ undoneAt: new Date() }).where(eq(mcpChange.id, row.id)).run();
    });
  } catch (e) {
    if (e instanceof UndoRefused) return { ok: false, error: "changed_since", message: e.message };
    throw e;
  }
  return { ok: true };
}
