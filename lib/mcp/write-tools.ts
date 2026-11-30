import "server-only";
// The MCP tools that change a user's data, registered only for a connection
// granted `macrotide:write`. Changes apply at once (no approval step); each one
// is written together with a change-log row in one DB transaction, so the user
// can see and undo it from Account → Connected apps (lib/mcp/changes.ts).
//
// The tools are deliberately additive: a new journal entry, a new plan line, a
// new batch of ledger events. Nothing here edits or deletes existing data, so
// the worst a misled agent can do is add rows the user then undoes.
import { createHash } from "node:crypto";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { isRateLimited, type RateLimitConfig, rateLimit } from "@/lib/api/rate-limit";
import { getAppDb } from "@/lib/db/context";
import { type Bucket, listBuckets } from "@/lib/db/queries/buckets";
import { createJournalEntry, JOURNAL_KINDS } from "@/lib/db/queries/journal";
import { getPlan } from "@/lib/db/queries/plan";
import { syncedBrokerForTicker } from "@/lib/db/queries/project-holdings";
import { persistPlanEdit } from "@/lib/portfolio/apply-plan-edit";
import { recordTransactions, txnInput } from "@/lib/portfolio/record-transactions";
import { LEDGER_KINDS } from "@/lib/portfolio/txn-import";
import {
  findRecentDuplicate,
  journalSnapshot,
  recordChange,
  transactionSnapshots,
} from "./changes";

/** Writes per minute per user, on top of the endpoint's overall limit. */
export const MCP_WRITE_RATE_LIMIT: RateLimitConfig = {
  scope: "mcp-write",
  limit: 30,
  windowMs: 60_000,
};

/** Most transactions one `record_transactions` call may add. */
export const MAX_TRANSACTIONS_PER_CALL = 200;

export interface WriteContext {
  userId: string;
  clientId: string;
  clientLabel: string;
  /** Run `fn` in the caller's owner DB context. */
  inCtx: <T>(fn: () => T | Promise<T>) => Promise<T>;
}

type ToolResult = {
  content: { type: "text"; text: string }[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

const UNDO_NOTE = "The user can undo this in Account → Connected apps.";

function ok(text: string, data: Record<string, unknown>): ToolResult {
  return {
    content: [{ type: "text", text: `${text}\n${UNDO_NOTE}` }],
    structuredContent: data,
  };
}

function fail(message: string): ToolResult {
  return { isError: true, content: [{ type: "text", text: message }] };
}

/** A problem with the caller's input, safe and useful to show the model. */
export class ToolInputError extends Error {}

const GENERIC_FAILURE =
  "Couldn't save this change, so nothing was saved. Try once more; if it fails again, tell the user.";

/** JSON with object keys sorted, so equal arguments hash the same. */
function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : 1));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/** Identifies a call by its tool and arguments, for retry detection. */
export function requestHashOf(tool: string, args: unknown): string {
  return createHash("sha256")
    .update(`${tool}\n${stableJson(args)}`)
    .digest("hex");
}

const ONE_LINE = /^[^\r\n]+$/;

/** Resolve a portfolio by id, exact name, then a unique partial name. */
export function resolvePortfolio(buckets: Bucket[], ref: string): Bucket | null {
  const q = ref.trim().toLowerCase();
  if (!q) return null;
  const exact =
    buckets.find((b) => b.id.toLowerCase() === q) ??
    buckets.find((b) => b.name.toLowerCase() === q);
  if (exact) return exact;
  const partial = buckets.filter((b) => b.name.toLowerCase().includes(q));
  return partial.length === 1 ? partial[0] : null;
}

/** Register the write tools on `server` for one request's caller. */
export function registerWriteTools(server: McpServer, w: WriteContext): void {
  /**
   * Shared guard + transaction for every write. An identical call from the same
   * app within a few minutes (a retry after a timeout, or the model calling
   * again) returns the first result instead of applying twice, unless
   * `allowDuplicate` says the repeat is real.
   */
  const write = async (
    tool: string,
    args: Record<string, unknown>,
    fn: (requestHash: string) => ToolResult,
    allowDuplicate = false,
  ): Promise<ToolResult> => {
    try {
      const requestHash = requestHashOf(tool, args);
      // The duplicate check and the write share one synchronous transaction, so
      // two identical calls arriving together can't both pass the check.
      const outcome = await w.inCtx(() =>
        getAppDb().transaction(() => {
          const earlier = allowDuplicate
            ? null
            : findRecentDuplicate(w.userId, w.clientId, requestHash);
          if (earlier) return { kind: "duplicate", earlier } as const;
          // Only successful writes count, so an agent correcting a bad call
          // isn't locked out by its own mistakes.
          if (isRateLimited(w.userId, MCP_WRITE_RATE_LIMIT)) return { kind: "limited" } as const;
          return { kind: "done", result: fn(requestHash) } as const;
        }),
      );
      if (outcome.kind === "duplicate") {
        const { earlier } = outcome;
        const minutes = Math.max(
          1,
          Math.round((Date.now() - earlier.createdAt.getTime()) / 60_000),
        );
        const again =
          tool === "record_transactions"
            ? " If the user really made these same transactions again, call once more with allowDuplicate: true."
            : "";
        return {
          content: [
            {
              type: "text",
              text: `Already done ${minutes} min ago: ${earlier.summary}. Nothing was added again.${again}`,
            },
          ],
          structuredContent: { changeId: earlier.id, duplicate: true },
        };
      }
      if (outcome.kind === "limited") {
        return fail(
          `Write limit reached (${MCP_WRITE_RATE_LIMIT.limit} a minute). Retry in a minute.`,
        );
      }
      const { result } = outcome;
      if (!result.isError) rateLimit(w.userId, MCP_WRITE_RATE_LIMIT);
      return result;
    } catch (e) {
      if (e instanceof ToolInputError) return fail(e.message);
      // Anything else is ours, not the caller's: don't hand internals to the model.
      console.error(`[mcp] ${tool} failed:`, e);
      return fail(GENERIC_FAILURE);
    }
  };

  const log = (
    tool: string,
    summary: string,
    undo: Parameters<typeof recordChange>[0]["undo"],
    requestHash: string,
  ) =>
    recordChange({
      userId: w.userId,
      clientId: w.clientId,
      clientLabel: w.clientLabel,
      tool,
      summary,
      undo,
      requestHash,
    });

  server.registerTool(
    "add_journal_entry",
    {
      title: "Add journal entry",
      description:
        "Add an entry to the user's investing journal: a note, a decision they made, an open " +
        "question, or something they're reading. Use it when the user asks you to log something. " +
        "Applies immediately; the user can undo it.",
      inputSchema: z.object({
        kind: z
          .enum(JOURNAL_KINDS)
          .describe(
            "note = an observation; decision = a choice they made; question = to revisit; reading = an article or resource.",
          ),
        title: z.string().trim().max(200).optional().describe("Short title (optional)."),
        body: z.string().trim().min(1).max(4000).describe("The entry's text."),
        url: z.string().url().optional().describe("Source link, e.g. for a reading entry."),
        tags: z.array(z.string().trim().min(1).max(40)).max(10).optional(),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    ({ kind, title, body, url, tags }) =>
      write("add_journal_entry", { kind, title, body, url, tags }, (requestHash) => {
        const row = createJournalEntry({
          kind,
          title: title ?? null,
          body,
          url: url ?? null,
          tags: tags ?? null,
          source: "connected_app",
          pinned: false,
        });
        const summary = `Added a ${kind} to the journal${title ? `: "${title}"` : ""}`;
        const changeId = log(
          "add_journal_entry",
          summary,
          { kind: "journal", entry: journalSnapshot(row) },
          requestHash,
        );
        return ok(`${summary}.`, { id: row.id, changeId });
      }),
  );

  server.registerTool(
    "add_to_plan",
    {
      title: "Add to plan",
      description:
        "Add one line to a section of the user's written investing plan (e.g. Principles, Risk, " +
        "Commitments, Target); a missing section is created at the end. Read the plan first " +
        "(read_plan) so the line goes in the right section and isn't a duplicate. Applies " +
        "immediately; the user can undo it.",
      inputSchema: z.object({
        section: z
          .string()
          .trim()
          .min(1)
          .max(80)
          .regex(ONE_LINE, "One line, no line breaks.")
          .describe("Section heading, without '##'."),
        line: z
          .string()
          .trim()
          .min(1)
          .max(500)
          .regex(ONE_LINE, "One line, no line breaks.")
          .describe("The line to add, without a leading bullet; it's added as a list item."),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    ({ section, line }) =>
      write("add_to_plan", { section, line }, (requestHash) => {
        const before = getPlan()?.markdown ?? "";
        const add = `- ${line.replace(/^[-*]\s*/, "")}`;
        const after = persistPlanEdit({ section, add, rm: null }).markdown;
        const summary = `Added to the plan's ${section} section: "${line}"`;
        const changeId = log("add_to_plan", summary, { kind: "plan", before, after }, requestHash);
        return ok(`${summary}.`, { section, changeId });
      }),
  );

  server.registerTool(
    "record_transactions",
    {
      title: "Record transactions",
      description:
        "Record ledger events in one of the user's portfolios: trades (buy, sell, dividend, ...), " +
        "position balances (opening = a starting balance, snapshot = a restatement), or cash " +
        `events. Kinds: ${LEDGER_KINDS.join(", ")}. Tickers a broker connection already syncs ` +
        "into that portfolio are refused. Give only facts the user stated: `amount` is " +
        "the positive baht amount (the sign comes from the kind), plus `units` when known; never " +
        "derive units from a price yourself. Dates are YYYY-MM-DD. Read the portfolio first " +
        "(read_portfolio) to avoid recording something twice. Applies immediately as one batch; " +
        "the user can undo the whole batch.",
      inputSchema: z.object({
        portfolio: z
          .string()
          .trim()
          .min(1)
          .describe("The portfolio's name (e.g. 'Tax') or id, as read_portfolio returns it."),
        transactions: z.array(txnInput).min(1).max(MAX_TRANSACTIONS_PER_CALL),
        allowDuplicate: z
          .boolean()
          .optional()
          .describe(
            "Set true only when the user confirms they really made the same transactions again; an identical batch within 10 minutes is otherwise treated as a retry and not recorded twice.",
          ),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    ({ portfolio, transactions, allowDuplicate }) =>
      write(
        "record_transactions",
        { portfolio, transactions },
        (requestHash) => {
          const buckets = listBuckets();
          const bucket = resolvePortfolio(buckets, portfolio);
          if (!bucket) {
            const names = buckets.map((b) => `"${b.name}"`).join(", ") || "none yet";
            throw new ToolInputError(
              `No single portfolio matches "${portfolio}". The user's portfolios are: ${names}. Pass one of these names.`,
            );
          }
          // A broker connection already syncs these tickers into this portfolio:
          // recording them here would fold on top of the synced lots and count
          // the position twice (the same guard as the holding-proposal path).
          const synced = [...new Set(transactions.map((t) => t.ticker.trim()))]
            .map((ticker) => ({ ticker, broker: syncedBrokerForTicker(bucket.id, ticker) }))
            .filter((s) => s.broker);
          if (synced.length > 0) {
            const list = synced.map((s) => `${s.ticker} (synced from ${s.broker})`).join(", ");
            throw new ToolInputError(
              `A broker connection already keeps ${list} up to date in "${bucket.name}". Recording them here would count them twice, so nothing was recorded.`,
            );
          }
          const { inserted, importBatchId } = recordTransactions(bucket.id, transactions);
          const tickers = [...new Set(inserted.map((t) => t.ticker))];
          const summary = `Recorded ${inserted.length} transaction${inserted.length === 1 ? "" : "s"} in "${bucket.name}" (${tickers.slice(0, 5).join(", ")}${tickers.length > 5 ? ", …" : ""})`;
          const changeId = log(
            "record_transactions",
            summary,
            {
              kind: "transactions",
              bucketId: bucket.id,
              importBatchId,
              rows: transactionSnapshots(inserted),
            },
            requestHash,
          );
          return ok(`${summary}.`, {
            portfolio: bucket.name,
            count: inserted.length,
            ids: inserted.map((t) => t.id),
            changeId,
          });
        },
        allowDuplicate === true,
      ),
  );
}
