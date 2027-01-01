import "server-only";
// The MCP tools that edit or delete a user's existing data, registered only for
// a connection granted both `macrotide:write` and `macrotide:edit`. They act on
// any of the caller's own rows, including ones the user entered by hand, and
// never on another user's: every lookup goes through the user-scoped queries
// (owned buckets for the ledger, `ownedBy` for the journal and plan).
//
// Guards, all enforced here rather than left to the agent:
//   - each change logs the rows as they were, in the same DB transaction, so
//     the user can undo it exactly from Connected apps (lib/mcp/changes.ts);
//   - a call names the rows by id, at most a few per call (lib/mcp/limits.ts);
//     there is no delete-all and no delete by filter;
//   - deletes spend the app's daily delete budget, counted in rows;
//   - rows a broker connection syncs are refused (the next sync would undo the
//     change), as are changes that would break a fund's balance rows.
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { type Bucket, listBuckets } from "@/lib/db/queries/buckets";
import { listEarmarks } from "@/lib/db/queries/earmarks";
import { FundChoiceError, statedFundEdit } from "@/lib/db/queries/fund-links";
import { canonicalTicker, catalogQuoteSource } from "@/lib/db/queries/funds";
import {
  deleteJournalEntry,
  getJournalEntry,
  JOURNAL_KINDS,
  type JournalEntry,
  type JournalEntryUpdate,
  updateJournalEntry,
} from "@/lib/db/queries/journal";
import {
  LISTED_ON,
  ListingChoiceError,
  learnSetCodes,
  resolveListings,
  unlistedWarnings,
} from "@/lib/db/queries/listed-codes";
import { getPlan, upsertPlan } from "@/lib/db/queries/plan";
import { holdingRowsForBuckets, syncedBrokerForTicker } from "@/lib/db/queries/project-holdings";
import {
  deleteTransactionsByIds,
  getOwnedTransactions,
  listTransactionsByBucket,
  type Transaction,
  type TransactionInsert,
  updateTransactions,
} from "@/lib/db/queries/transactions";
import { isSetTicker, setCodeOf } from "@/lib/market/set-symbols";
import { tickerKey } from "@/lib/market/sources";
import { describeAnchorProblems, newAnchorProblems } from "@/lib/portfolio/anchor-integrity";
import type { TxnKind } from "@/lib/portfolio/lots";
import {
  PlanEditError,
  planSectionLines,
  removePlanLine,
  removePlanSection,
  replacePlanLine,
} from "@/lib/portfolio/plan-edit";
import {
  isAnchorKind,
  isCashKind,
  LEDGER_KINDS,
  signedAmount,
  signFor,
} from "@/lib/portfolio/txn-import";
import { holdingMarkKey, txnLabel } from "./changes";
import { MCP_LIMITS } from "./limits";
import {
  makeWriter,
  ONE_LINE,
  ok,
  ToolInputError,
  type WriteContext,
  type WriteStep,
} from "./write-tools";

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Field edits set values, so applying one twice leaves the same row: they skip
 * the retry check, which would otherwise block a real repeat (the user put the
 * old value back and asked again). Deletes and plan edits keep it, since their
 * retry would fail on rows or lines that are already gone.
 */
const IDEMPOTENT = true;
const MONEY_FIELDS = ["units", "amount", "value", "pricePerUnit", "fee"] as const;

const ids = (max: number, what: string) =>
  z
    .array(z.number().int().positive())
    .min(1)
    .max(max)
    .refine((a) => new Set(a).size === a.length, "Each id once.")
    .describe(`Ids of the ${what} (at most ${max}), as the read tools return them.`);

const txnEdit = z.object({
  id: z.number().int().positive().describe("The transaction's id from read_transactions."),
  tradeDate: z.string().regex(ISO_DATE, "Use YYYY-MM-DD.").optional(),
  kind: z
    .enum(LEDGER_KINDS)
    .optional()
    .describe("A new kind of the same family (buy ↔ sell etc.); balances keep theirs."),
  ticker: z.string().trim().min(1).max(64).optional(),
  listedOn: z
    .enum(LISTED_ON)
    .optional()
    .describe(
      "For a code that more than one security uses, with a new ticker or alone to correct " +
        "which one the row means: SET (the Thai stock), US, or fund (the Thai fund).",
    ),
  units: z.number().finite().nonnegative().nullable().optional(),
  amount: z
    .number()
    .finite()
    .nonnegative()
    .optional()
    .describe("Positive baht amount; the sign comes from the kind."),
  value: z
    .number()
    .finite()
    .nonnegative()
    .nullable()
    .optional()
    .describe("A balance's stated baht value. Balances only."),
  pricePerUnit: z.number().finite().nonnegative().nullable().optional(),
  fee: z.number().finite().nonnegative().nullable().optional(),
  note: z.string().trim().max(500).nullable().optional(),
  fundProjId: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .nullable()
    .optional()
    .describe(
      "Under a code more than one fund has used: the fund the row means (its fundProjId, from " +
        "read_transactions or find_funds), or null to clear a pick and let the date decide.",
    ),
});
type TxnEdit = z.infer<typeof txnEdit>;

type TxnPatch = Partial<Omit<TransactionInsert, "id" | "bucketId" | "createdAt">>;

function bucketNames(buckets: Bucket[], ids: Iterable<string>): string {
  const names = [...new Set(ids)].map(
    (id) => `"${buckets.find((b) => b.id === id)?.name ?? "a portfolio"}"`,
  );
  return names.length <= 2 ? names.join(" and ") : `${names.length} portfolios`;
}

function listLabels(labels: string[]): string {
  return `${labels.slice(0, 3).join("; ")}${labels.length > 3 ? `; and ${labels.length - 3} more` : ""}`;
}

/** The caller's rows for `ids`, or a refusal naming the ids it can't find. */
function ownedRows(wanted: number[], buckets: Bucket[]): Transaction[] {
  const rows = getOwnedTransactions(
    wanted,
    buckets.map((b) => b.id),
  );
  const found = new Set(rows.map((r) => r.id));
  const missing = wanted.filter((id) => !found.has(id));
  if (missing.length > 0) {
    throw new ToolInputError(
      `No transaction with id ${missing.join(", ")} in this user's portfolios, so nothing was changed. Use read_transactions to find ids.`,
    );
  }
  const synced = rows.filter((r) => r.externalId);
  if (synced.length > 0) {
    throw new ToolInputError(
      `Transaction ${synced.map((r) => r.id).join(", ")} came from a broker connection, which keeps it up to date; a change here would be overwritten by the next sync, so nothing was changed.`,
    );
  }
  return rows;
}

/** Refuse when changing the ledger of each touched bucket would break its balance rows. */
function guardAnchors(
  bucketIds: Iterable<string>,
  apply: (ledger: Transaction[]) => Transaction[],
) {
  for (const bucketId of new Set(bucketIds)) {
    const ledger = listTransactionsByBucket(bucketId);
    const problems = newAnchorProblems(ledger, apply(ledger));
    if (problems.length > 0) {
      throw new ToolInputError(
        `This would break the user's balances: ${describeAnchorProblems(problems)}. Nothing was changed. Change the later balance first, or ask the user to fix it in History.`,
      );
    }
  }
}

/** The patch one edit makes to `row`, after checking it's allowed and coherent. */
function patchFor(row: Transaction, edit: TxnEdit): TxnPatch {
  const { id: _id, ...fields } = edit;
  const given = Object.entries(fields).filter(([, v]) => v !== undefined);
  if (given.length === 0) {
    throw new ToolInputError(`The edit for transaction ${row.id} changes nothing.`);
  }
  const anchor = isAnchorKind(row.kind);
  const kind = edit.kind ?? row.kind;
  if (kind !== row.kind) {
    if (anchor || isAnchorKind(kind)) {
      throw new ToolInputError(
        `Transaction ${row.id} is ${anchor ? "a balance" : "a trade"}; a balance and a trade can't turn into each other. Delete it and record the right one instead.`,
      );
    }
    if (isCashKind(kind) !== isCashKind(row.kind)) {
      throw new ToolInputError(
        `Transaction ${row.id} can't change from ${row.kind} to ${kind}: a cash event and a fund trade can't turn into each other.`,
      );
    }
  }
  // `listedOn` alone can change the row's ticker too: TOP, listed on the SET, is TOP.BK.
  const newIdentity =
    edit.listedOn !== undefined ||
    (edit.ticker !== undefined && tickerKey(edit.ticker) !== tickerKey(row.ticker));
  if (newIdentity && anchor) {
    throw new ToolInputError(
      `Transaction ${row.id} is a balance, which keeps its ticker. Delete it and record a balance for the right ticker instead.`,
    );
  }
  if (newIdentity && isCashKind(row.kind)) {
    throw new ToolInputError(
      `Transaction ${row.id} belongs to a cash account, which keeps its name. Delete it and record it in the right account instead.`,
    );
  }
  if (row.tradeCurrency !== "THB" && MONEY_FIELDS.some((f) => edit[f] !== undefined)) {
    throw new ToolInputError(
      `Transaction ${row.id} is in ${row.tradeCurrency}; ask the user to change its amounts in History, where the exchange rate is kept with them.`,
    );
  }
  if (edit.value !== undefined && !anchor) {
    throw new ToolInputError(
      `\`value\` applies only to balances; transaction ${row.id} is a trade.`,
    );
  }
  // A restatement, a cash balance and a split move no cash, so their amount is
  // always 0: an amount here would be silently dropped.
  if (edit.amount !== undefined && signFor(kind as TxnKind) === 0) {
    throw new ToolInputError(
      `A ${kind} carries no baht amount, so transaction ${row.id}'s \`amount\` can't be set. Change its units${anchor ? " or value" : ""} instead.`,
    );
  }

  let units = edit.units !== undefined ? edit.units : row.units;
  let magnitude = edit.amount ?? Math.abs(row.amount);
  // A baht deposit or withdrawal holds one figure twice: `units` moves the balance and
  // `amount` the money put in. Giving one gives both, or the gap reads as a gain or loss.
  // As when recording, a 0 beside the other figure is one not given.
  if (isCashKind(row.kind) && !anchor) {
    if (edit.amount !== undefined || edit.units != null) {
      units = edit.units || edit.amount || 0;
      magnitude = edit.amount || edit.units || 0;
    } else if (edit.units === null) {
      units = magnitude;
    }
  }
  if (kind !== "split" && !anchor && !(magnitude > 0) && !(units != null && units > 0)) {
    throw new ToolInputError(`Transaction ${row.id} would need a baht amount or a unit count.`);
  }

  const patch: TxnPatch = {
    tradeDate: edit.tradeDate ?? row.tradeDate,
    kind,
    units,
    amount: signedAmount(kind as TxnKind, magnitude),
    fee: edit.fee !== undefined ? edit.fee : row.fee,
    note: edit.note !== undefined ? edit.note || null : row.note,
  };
  if (anchor && edit.value !== undefined) patch.value = edit.value;
  if (edit.pricePerUnit !== undefined) {
    patch.pricePerUnit = edit.pricePerUnit;
    // A trade's execution price doubles as its market price point; keep them together.
    if (!anchor && (row.marketPrice === null || row.marketPrice === row.pricePerUnit)) {
      patch.marketPrice = edit.pricePerUnit;
    }
  }
  if (newIdentity) {
    // As recordTransactions does: a SET stock's plain code becomes its .BK ticker.
    const named = edit.ticker ?? row.ticker;
    let ticker: string;
    let us = false;
    try {
      const given = {
        // What `listedOn` says wins over a .BK already on the code.
        ticker: edit.listedOn && isSetTicker(named) ? setCodeOf(named) : named,
        listedOn: edit.listedOn,
        tradeCurrency: row.tradeCurrency,
      };
      const { rows } = resolveListings(row.bucketId, [given], () => false, { stated: true });
      ticker = canonicalTicker(rows[0].ticker);
      us = rows[0].listedOn === "US";
    } catch (e) {
      if (e instanceof FundChoiceError)
        throw new ToolInputError(
          `Transaction ${row.id}: ${[e.message, e instanceof ListingChoiceError && e.hint].filter(Boolean).join(" ")} Nothing was changed.`,
        );
      throw e;
    }
    const source = catalogQuoteSource([ticker]).get(tickerKey(ticker));
    if (edit.listedOn === "fund" && source !== "thai_mutual_fund") {
      throw new ToolInputError(
        `Transaction ${row.id}: ${ticker} isn't a Thai fund Macrotide knows. Nothing was changed.`,
      );
    }
    if (tickerKey(ticker) !== tickerKey(row.ticker)) {
      const broker = syncedBrokerForTicker(row.bucketId, ticker);
      if (broker) {
        throw new ToolInputError(
          `A broker connection already keeps ${ticker} up to date in that portfolio (synced from ${broker}); moving transaction ${row.id} onto it would count it twice.`,
        );
      }
      patch.ticker = ticker;
      // The old fund's name would follow the row onto the new ticker; drop it so
      // the holding takes the new ticker's own name (its row, or the ticker).
      patch.englishName = null;
      // Route the new ticker's prices by what it is, as recordTransactions does:
      // a catalogued Thai fund, else a market symbol.
      if (source === "thai_mutual_fund" && !us) patch.quoteSource = source;
      else if (row.quoteSource === "thai_mutual_fund" || us || isSetTicker(ticker))
        patch.quoteSource = "market";
    } else if (
      (us && row.quoteSource === "thai_mutual_fund") ||
      (edit.listedOn === "fund" && row.quoteSource !== "thai_mutual_fund")
    ) {
      // A US ticker and a Thai fund of one code share a position, which keeps its link.
      throw new ToolInputError(
        `Transaction ${row.id} can't switch between the US security and the Thai fund ${ticker} by an edit. Delete it and record it again with listedOn. Nothing was changed.`,
      );
    }
  }
  try {
    Object.assign(
      patch,
      statedFundEdit(
        {
          bucketId: row.bucketId,
          ticker: patch.ticker ?? row.ticker,
          kind,
          tradeDate: patch.tradeDate ?? row.tradeDate,
          quoteSource: patch.quoteSource ?? row.quoteSource,
        },
        edit.fundProjId,
      ),
    );
  } catch (e) {
    if (e instanceof FundChoiceError)
      throw new ToolInputError(`Transaction ${row.id}: ${e.message} Nothing was changed.`);
    throw e;
  }
  return patch;
}

/**
 * What `change` does in `bucketIds` beyond the ledger rows, which undo has to reverse:
 *   - `holdings`: metadata rows (asset class, fee, names, catalog link) it makes
 *     disappear, since a rebuild drops a ticker's row once it has no position;
 *   - `marked`: holdings it marks "No target", because a marked one's rows moved to them;
 *   - `purposes`: the purposes of cash accounts it leaves with no rows.
 */
function sideEffects(bucketIds: string[], change: () => void) {
  const ids = [...new Set(bucketIds)];
  const before = holdingRowsForBuckets(ids);
  const purposesBefore = listEarmarks();
  change();
  const after = holdingRowsForBuckets(ids);
  const kept = new Set(after.map((h) => h.id));
  const markedBefore = new Set(before.filter((h) => h.noTarget).map((h) => h.id));
  const purposes = new Set(listEarmarks().map((e) => e.id));
  return {
    holdings: before.filter((h) => !kept.has(h.id)),
    marked: after
      .filter((h) => h.noTarget && !markedBefore.has(h.id))
      .map((h) => ({ bucketId: h.bucketId, holdingKey: holdingMarkKey(h) })),
    purposes: purposesBefore.filter((e) => !purposes.has(e.id)),
  };
}

/** Register the edit and delete tools on `server` for one request's caller. */
export function registerEditTools(server: McpServer, w: WriteContext): void {
  const write = makeWriter(w);

  server.registerTool(
    "edit_transactions",
    {
      title: "Edit transactions",
      description:
        "Fix fields of existing ledger events in the user's portfolios, by id (from " +
        `read_transactions), up to ${MCP_LIMITS.maxEditRowsPerCall} per call. Give only the fields ` +
        "to change; the rest stay. Works on any of the user's own rows, including ones they " +
        "entered. Balances keep their kind and ticker; broker-synced rows can't be edited. " +
        `Edited rows count against a limit of ${MCP_LIMITS.editedRowsPerDay} a day per app. ` +
        "Applies immediately as one change; the user can undo it.",
      inputSchema: z.object({
        edits: z
          .array(txnEdit)
          .min(1)
          .max(MCP_LIMITS.maxEditRowsPerCall)
          .refine((a) => new Set(a.map((e) => e.id)).size === a.length, "Each id once."),
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    },
    ({ edits }) =>
      write(
        "edit_transactions",
        { edits },
        (step) => {
          const buckets = listBuckets();
          const rows = new Map(
            ownedRows(
              edits.map((e) => e.id),
              buckets,
            ).map((r) => [r.id, r]),
          );
          const patches = edits.map((e) => {
            const row = rows.get(e.id) as Transaction;
            return { id: e.id, patch: patchFor(row, e) };
          });
          const patched = new Map(
            patches.map(({ id, patch }) => [id, { ...(rows.get(id) as Transaction), ...patch }]),
          );
          guardAnchors(
            [...rows.values()].map((r) => r.bucketId),
            (ledger) => ledger.map((t) => patched.get(t.id) ?? t),
          );
          step.editing(patches.length);
          let updated: Transaction[] = [];
          const { holdings, marked } = sideEffects(
            [...rows.values()].map((r) => r.bucketId),
            () => {
              updated = updateTransactions(
                patches,
                buckets.map((b) => b.id),
              );
            },
          );
          const after = new Map(updated.map((r) => [r.id, r]));
          const pairs = edits.map((e) => ({
            before: rows.get(e.id) as Transaction,
            after: after.get(e.id) as Transaction,
          }));
          const n = pairs.length;
          const summary = `Edited ${n} transaction${n === 1 ? "" : "s"} in ${bucketNames(
            buckets,
            pairs.map((p) => p.before.bucketId),
          )}: ${listLabels(pairs.map((p) => txnLabel(p.before)))}`;
          const changeId = step.log(summary, {
            kind: "transactions_edit",
            rows: pairs,
            holdings,
            marked,
          });
          const warnings = unlistedWarnings(
            pairs
              .filter((p) => tickerKey(p.before.ticker) !== tickerKey(p.after.ticker))
              .map((p) => p.after),
          );
          const warningText = warnings.length > 0 ? `\nCheck: ${warnings.join(" ")}` : "";
          return ok(`${summary}.${warningText}`, {
            count: n,
            ids: pairs.map((p) => p.after.id),
            changeId,
            ...(warnings.length > 0 ? { warnings } : {}),
          });
        },
        IDEMPOTENT,
        // As when recording: a new code no catalog has is looked up on the SET first.
        edits.some((e) => e.ticker !== undefined)
          ? async () => {
              const codes = await w.inCtx(() => {
                const rows = getOwnedTransactions(
                  edits.map((e) => e.id),
                  listBuckets().map((b) => b.id),
                );
                const wanted = new Map(edits.map((e) => [e.id, e.ticker]));
                return rows.flatMap((r) => {
                  const code = wanted.get(r.id);
                  const isNew = code && tickerKey(code) !== tickerKey(r.ticker);
                  return isNew && !isCashKind(r.kind) ? [code] : [];
                });
              });
              await w.inCtx(() => learnSetCodes(codes)).catch(() => {});
            }
          : undefined,
      ),
  );

  server.registerTool(
    "delete_transactions",
    {
      title: "Delete transactions",
      description:
        "Delete specific ledger events from the user's portfolios, by id (from " +
        `read_transactions), at most ${MCP_LIMITS.maxDeleteRowsPerCall} per call. There is no ` +
        "delete-all: name each row. Only delete what the user asked to remove. Broker-synced " +
        "rows and a starting balance that later balances rely on can't be deleted. Deleted " +
        `rows count against a limit of ${MCP_LIMITS.deletedRowsPerDay} a day per app. Applies ` +
        "immediately; the user can undo it.",
      inputSchema: z.object({
        ids: ids(MCP_LIMITS.maxDeleteRowsPerCall, "transactions to delete"),
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    },
    ({ ids: wanted }) =>
      write("delete_transactions", { ids: [...wanted].sort((a, b) => a - b) }, (step) => {
        const buckets = listBuckets();
        const rows = ownedRows(wanted, buckets);
        const gone = new Set(wanted);
        guardAnchors(
          rows.map((r) => r.bucketId),
          (ledger) => ledger.filter((t) => !gone.has(t.id)),
        );
        step.deleting(rows.length);
        const { holdings, purposes } = sideEffects(
          rows.map((r) => r.bucketId),
          () =>
            deleteTransactionsByIds(
              wanted,
              buckets.map((b) => b.id),
            ),
        );
        const n = rows.length;
        const summary = `Deleted ${n} transaction${n === 1 ? "" : "s"} from ${bucketNames(
          buckets,
          rows.map((r) => r.bucketId),
        )}: ${listLabels(rows.map(txnLabel))}`;
        const changeId = step.log(summary, {
          kind: "transactions_delete",
          rows,
          holdings,
          purposes,
        });
        return ok(`${summary}.`, { count: n, changeId });
      }),
  );

  server.registerTool(
    "edit_journal_entry",
    {
      title: "Edit journal entry",
      description:
        "Change one of the user's journal entries, by id (from read_journal), including entries " +
        "they wrote themselves. Give only the fields to change. Applies immediately; the user " +
        "can undo it.",
      inputSchema: z.object({
        id: z.number().int().positive().describe("The entry's id from read_journal."),
        kind: z.enum(JOURNAL_KINDS).optional(),
        title: z.string().trim().max(200).nullable().optional(),
        body: z.string().trim().min(1).max(4000).optional(),
        url: z.string().url().nullable().optional(),
        tags: z.array(z.string().trim().min(1).max(40)).max(10).nullable().optional(),
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    },
    ({ id, kind, title, body, url, tags }) =>
      write(
        "edit_journal_entry",
        { id, kind, title, body, url, tags },
        (step) => {
          const before = getJournalEntry(id);
          if (!before) {
            throw new ToolInputError(
              `No journal entry with id ${id} for this user. Use read_journal to find ids.`,
            );
          }
          const patch: JournalEntryUpdate = {};
          if (kind !== undefined) patch.kind = kind;
          if (title !== undefined) patch.title = title || null;
          if (body !== undefined) patch.body = body;
          if (url !== undefined) patch.url = url;
          if (tags !== undefined) patch.tags = tags && tags.length > 0 ? tags : null;
          if (Object.keys(patch).length === 0) {
            throw new ToolInputError("This edit changes nothing; give at least one field.");
          }
          step.editing(1);
          const after = updateJournalEntry(id, patch) as JournalEntry;
          const summary = `Edited a journal entry: "${before.title || (before.body ?? "").slice(0, 60)}"`;
          const changeId = step.log(summary, { kind: "journal_edit", before, after });
          return ok(`${summary}.`, { id, changeId });
        },
        IDEMPOTENT,
      ),
  );

  server.registerTool(
    "delete_journal_entries",
    {
      title: "Delete journal entries",
      description:
        "Delete specific entries from the user's journal, by id (from read_journal), at most " +
        `${MCP_LIMITS.maxDeleteRowsPerCall} per call. There is no delete-all. Only delete what ` +
        "the user asked to remove. Applies immediately; the user can undo it.",
      inputSchema: z.object({
        ids: ids(MCP_LIMITS.maxDeleteRowsPerCall, "journal entries to delete"),
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    },
    ({ ids: wanted }) =>
      write("delete_journal_entries", { ids: [...wanted].sort((a, b) => a - b) }, (step) => {
        const entries = wanted.map((id) => getJournalEntry(id));
        const missing = wanted.filter((_, i) => !entries[i]);
        if (missing.length > 0) {
          throw new ToolInputError(
            `No journal entry with id ${missing.join(", ")} for this user, so nothing was deleted. Use read_journal to find ids.`,
          );
        }
        const rows = entries as JournalEntry[];
        step.deleting(rows.length);
        for (const r of rows) deleteJournalEntry(r.id);
        const n = rows.length;
        const titles = rows.map((r) => `"${r.title || (r.body ?? "").slice(0, 40)}"`);
        const summary = `Deleted ${n} journal entr${n === 1 ? "y" : "ies"}: ${listLabels(titles)}`;
        const changeId = step.log(summary, { kind: "journal_delete", entries: rows });
        return ok(`${summary}.`, { count: n, changeId });
      }),
  );

  const planText = z.string().trim().min(1).max(500).regex(ONE_LINE, "One line, no line breaks.");
  const sectionName = z
    .string()
    .trim()
    .min(1)
    .max(80)
    .regex(ONE_LINE, "One line, no line breaks.")
    .describe("Section heading, without '##', as read_plan shows it.");

  /** Apply a plan edit and log it, turning a missing section or line into input help. */
  const changePlan = (
    step: WriteStep,
    summary: string,
    edit: (markdown: string) => string,
    data: Record<string, unknown>,
  ) => {
    const current = getPlan();
    const before = current?.markdown ?? "";
    let after: string;
    try {
      after = edit(before);
    } catch (e) {
      if (e instanceof PlanEditError) throw new ToolInputError(e.message);
      throw e;
    }
    upsertPlan({ markdown: after, selectedModelId: current?.selectedModelId ?? null });
    const changeId = step.log(summary, { kind: "plan", before, after });
    return ok(`${summary}.`, { ...data, changeId });
  };

  server.registerTool(
    "edit_plan",
    {
      title: "Edit plan",
      description:
        "Replace one line of the user's written plan with new text. Name the section and the " +
        "line exactly as read_plan shows them (without the bullet). To add a line use " +
        "add_to_plan; to remove one use remove_from_plan. Applies immediately; the user can " +
        "undo it.",
      inputSchema: z.object({
        section: sectionName,
        line: planText.describe("The current line, without its bullet."),
        newLine: planText.describe("The replacement, without a bullet."),
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    },
    ({ section, line, newLine }) =>
      write("edit_plan", { section, line, newLine }, (step) => {
        step.editing(1);
        return changePlan(
          step,
          `Changed a line in the plan's ${section} section: "${line}" → "${newLine}"`,
          (md) => replacePlanLine(md, section, line, newLine),
          { section },
        );
      }),
  );

  server.registerTool(
    "remove_from_plan",
    {
      title: "Remove from plan",
      description:
        "Remove one line from a section of the user's written plan, or, with no `line`, the " +
        `whole section (only if it has at most ${MCP_LIMITS.maxPlanSectionLines} lines). Name ` +
        "them exactly as read_plan shows them. Only remove what the user asked to. Applies " +
        "immediately; the user can undo it.",
      inputSchema: z.object({
        section: sectionName,
        line: planText
          .optional()
          .describe("The line to remove, without its bullet. Omit to remove the whole section."),
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    },
    ({ section, line }) =>
      write("remove_from_plan", { section, line }, (step) => {
        if (line !== undefined) {
          step.deleting(1);
          return changePlan(
            step,
            `Removed from the plan's ${section} section: "${line}"`,
            (md) => removePlanLine(md, section, line),
            { section },
          );
        }
        let lines: string[];
        try {
          lines = planSectionLines(getPlan()?.markdown ?? "", section);
        } catch (e) {
          if (e instanceof PlanEditError) throw new ToolInputError(e.message);
          throw e;
        }
        if (lines.length > MCP_LIMITS.maxPlanSectionLines) {
          throw new ToolInputError(
            `"${section}" has ${lines.length} lines, more than the ${MCP_LIMITS.maxPlanSectionLines} a whole-section removal may take. Remove lines one at a time, or ask the user to edit the plan.`,
          );
        }
        step.deleting(Math.max(1, lines.length));
        return changePlan(
          step,
          `Removed the plan's ${section} section (${lines.length} line${lines.length === 1 ? "" : "s"})`,
          (md) => removePlanSection(md, section),
          { section },
        );
      }),
  );
}
