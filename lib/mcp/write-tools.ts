import "server-only";
// The MCP tools that change a user's data, registered only for a connection
// granted `macrotide:write`. Changes apply at once (no approval step); each one
// is written together with a change-log row in one DB transaction, so the user
// can see and undo it from Account → Connected apps (lib/mcp/changes.ts).
//
// These tools are additive: a new journal entry, a new plan line, a new batch
// of ledger events. Editing and deleting existing data needs the separate
// `macrotide:edit` grant (lib/mcp/edit-tools.ts). Both share `makeWriter`, the
// one path every change takes: retry detection, the app's change budget, the
// per-user burst limit, then the write and its change-log row in one DB
// transaction. Every number is in lib/mcp/limits.ts.
import { createHash } from "node:crypto";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { isRateLimited, rateLimit } from "@/lib/api/rate-limit";
import { BusyError } from "@/lib/api/work-turns";
import { getAppDb } from "@/lib/db/context";
import { type Bucket, listBuckets } from "@/lib/db/queries/buckets";
import { fundLinkText } from "@/lib/db/queries/fund-links";
import { createJournalEntry, JOURNAL_KINDS } from "@/lib/db/queries/journal";
import {
  ListingChoiceError,
  learnSetCodes,
  listingText,
  resolveListings,
  unlistedWarnings,
} from "@/lib/db/queries/listed-codes";
import { repeatedDividends } from "@/lib/db/queries/missing-dividends";
import { getPlan } from "@/lib/db/queries/plan";
import { syncedBrokerForTicker } from "@/lib/db/queries/project-holdings";
import { listTransactionsByBucket } from "@/lib/db/queries/transactions";
import { STORAGE_MESSAGES, storageRefusalOf } from "@/lib/db/storage-limit";
import { persistPlanEdit } from "@/lib/portfolio/apply-plan-edit";
import {
  cashTickerWarnings,
  type FilledRate,
  FundChoiceError,
  fillTradeDateRates,
  fundChoicesFor,
  isCashInput,
  lacksTradeDateRate,
  MAX_FILLED_CURRENCIES,
  recordTransactions,
  routeToLedgerCodes,
  txnInputRateOptional,
} from "@/lib/portfolio/record-transactions";
import { LEDGER_KINDS } from "@/lib/portfolio/txn-import";
import {
  type BudgetRefusal,
  checkBudget,
  findRecentDuplicate,
  journalSnapshot,
  recordChange,
  stableJson,
  transactionSnapshots,
  type UndoSpec,
} from "./changes";
import { MCP_LIMITS, MCP_WRITE_RATE_LIMIT } from "./limits";

export { MCP_WRITE_RATE_LIMIT };

export interface WriteContext {
  userId: string;
  clientId: string;
  clientLabel: string;
  /** Run `fn` in the caller's owner DB context. */
  inCtx: <T>(fn: () => T | Promise<T>) => Promise<T>;
}

export type ToolResult = {
  content: { type: "text"; text: string }[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

const UNDO_NOTE = "The user can undo this in Account → Connected apps.";

export function ok(text: string, data: Record<string, unknown>): ToolResult {
  return {
    content: [{ type: "text", text: `${text}\n${UNDO_NOTE}` }],
    structuredContent: data,
  };
}

function fail(message: string, data?: Record<string, unknown>): ToolResult {
  return {
    isError: true,
    content: [{ type: "text", text: message }],
    ...(data ? { structuredContent: data } : {}),
  };
}

/** A problem with the caller's input, safe and useful to show the model. */
export class ToolInputError extends Error {}

/** The app's change budget is spent; says when it frees up. */
export class BudgetError extends ToolInputError {
  constructor(readonly refusal: BudgetRefusal) {
    super(refusal.message);
  }
}

/** What a write's body gets from `makeWriter`. */
export interface WriteStep {
  /**
   * Declare that this change deletes `rows` rows. Checks the app's delete
   * budget first and throws a BudgetError (nothing written) when it's spent.
   * Call before changing anything.
   */
  deleting(rows: number): void;
  /** Like `deleting`, for rows (or text) the change overwrites; checks the edit budget. */
  editing(rows: number): void;
  /** Log the change with its undo spec; returns the change id. */
  log(summary: string, undo: UndoSpec): string;
}

const GENERIC_FAILURE =
  "Couldn't save this change, so nothing was saved. Try once more; if it fails again, tell the user.";

/** Identifies a call by its tool and arguments, for retry detection. */
export function requestHashOf(tool: string, args: unknown): string {
  return createHash("sha256")
    .update(`${tool}\n${stableJson(args)}`)
    .digest("hex");
}

export const ONE_LINE = /^[^\r\n]+$/;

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

const ADD_TOOLS = new Set([
  "add_journal_entry",
  "add_to_plan",
  "record_transactions",
  "create_target_model",
]);

/**
 * The shared guard and transaction for every change a connected app makes. An
 * identical call from the same app within a few minutes (a retry after a
 * timeout, or the model calling again) returns the first result instead of
 * applying twice, unless `allowDuplicate` says the repeat is real.
 */
export function makeWriter(w: WriteContext) {
  return async (
    tool: string,
    args: Record<string, unknown>,
    fn: (step: WriteStep) => ToolResult,
    allowDuplicate = false,
    /**
     * Async work the write needs first (a network lookup), run only once the
     * duplicate, budget and rate-limit checks pass, so a refused call costs
     * nothing upstream. Those checks run again inside the write's transaction.
     */
    prepare?: () => Promise<void>,
  ): Promise<ToolResult> => {
    try {
      const requestHash = requestHashOf(tool, args);
      const gate = () => {
        const earlier = allowDuplicate
          ? null
          : findRecentDuplicate(w.userId, w.clientId, requestHash);
        if (earlier) return { kind: "duplicate", earlier } as const;
        const spent = checkBudget(w.userId, w.clientId);
        if (spent) throw new BudgetError(spent);
        // Only successful writes count toward the burst limit, so an agent
        // correcting a bad call isn't locked out by its own mistakes.
        if (isRateLimited(w.userId, MCP_WRITE_RATE_LIMIT)) return { kind: "limited" } as const;
        return null;
      };
      const early = prepare ? await w.inCtx(gate) : null;
      if (!early && prepare) await prepare();
      // The duplicate check, the budget checks and the write share one
      // synchronous transaction, so two calls arriving together can't both
      // pass a check that only one of them should.
      const outcome =
        early ??
        (await w.inCtx(() =>
          getAppDb().transaction(() => {
            const refused = gate();
            if (refused) return refused;
            let deletedRows = 0;
            let editedRows = 0;
            const step: WriteStep = {
              deleting(rows) {
                const refusal = checkBudget(w.userId, w.clientId, { deleting: rows });
                if (refusal) throw new BudgetError(refusal);
                deletedRows = rows;
              },
              editing(rows) {
                const refusal = checkBudget(w.userId, w.clientId, { editing: rows });
                if (refusal) throw new BudgetError(refusal);
                editedRows = rows;
              },
              log: (summary, undo) =>
                recordChange({
                  userId: w.userId,
                  clientId: w.clientId,
                  clientLabel: w.clientLabel,
                  tool,
                  summary,
                  undo,
                  requestHash,
                  deletedRows,
                  editedRows,
                }),
            };
            const result = fn(step);
            if (!result.isError) rateLimit(w.userId, MCP_WRITE_RATE_LIMIT);
            return { kind: "done", result } as const;
          }),
        ));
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
              text: `Already done ${minutes} min ago: ${earlier.summary}. Nothing was ${ADD_TOOLS.has(tool) ? "added" : "changed"} again.${again}`,
            },
          ],
          structuredContent: { changeId: earlier.id, duplicate: true },
        };
      }
      if (outcome.kind === "limited") {
        return fail(
          `Write limit reached (${MCP_WRITE_RATE_LIMIT.limit} a minute across all of this user's apps). Retry in a minute.`,
        );
      }
      return outcome.result;
    } catch (e) {
      if (e instanceof BudgetError) {
        return fail(e.message, {
          error: "limit_reached",
          resetsAt: e.refusal.resetsAt.toISOString(),
        });
      }
      if (e instanceof ToolInputError || e instanceof BusyError) return fail(e.message);
      const noRoom = storageRefusalOf(e);
      if (noRoom) return fail(STORAGE_MESSAGES[noRoom], { error: noRoom });
      // Anything else is ours, not the caller's: don't hand internals to the model.
      console.error(`[mcp] ${tool} failed:`, e);
      return fail(GENERIC_FAILURE);
    }
  };
}

/** Register the additive write tools on `server` for one request's caller. */
export function registerWriteTools(server: McpServer, w: WriteContext): void {
  const write = makeWriter(w);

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
      write("add_journal_entry", { kind, title, body, url, tags }, (step) => {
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
        const changeId = step.log(summary, { kind: "journal", entry: journalSnapshot(row) });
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
      write("add_to_plan", { section, line }, (step) => {
        const before = getPlan()?.markdown ?? "";
        const add = `- ${line.replace(/^[-*]\s*/, "")}`;
        const after = persistPlanEdit({ section, add, rm: null }).markdown;
        const summary = `Added to the plan's ${section} section: "${line}"`;
        const changeId = step.log(summary, { kind: "plan", before, after });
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
        `events. Kinds: ${LEDGER_KINDS.join(", ")}. A fund bought with money from a sale is a buy: ` +
        "opening and snapshot don't use the sale money up, so it would be counted twice. " +
        "Tickers a broker connection already syncs " +
        "into that portfolio are refused. Give only facts the user stated: `amount` is " +
        "the positive baht amount (the sign comes from the kind), plus `units` when known; never " +
        "derive units from a price yourself. Dates are YYYY-MM-DD. " +
        "A cash account (bank or broker cash) is recorded with deposit, withdraw or cash_balance " +
        '(a balance as of a date) and quoteSource "cash"; its ticker is the account\'s name, such as ' +
        '"Broker USD account", never a currency code or symbol. For an account not in baht, give ' +
        "tradeCurrency (e.g. USD) and units = the amount in that currency, with amount 0 (and no " +
        "value): Macrotide fills in fxToThb (the rate on that date, 1 unit in baht) and the baht " +
        "amount, and says which rate it used. Pass fxToThb only when the user states the rate. " +
        "To move money between two cash accounts, record a withdraw and a deposit of the same amount, " +
        "both on the date it moved. Check both accounts' cash_balance rows first (read_transactions): " +
        "a balance overrides the moves before it. If a later one doesn't include the move yet, date " +
        "the move after it. If one is on that very date, record both new balances as cash_balance " +
        "rows on it instead, since the withdraw would read as new money. " +
        "Give a stock listed in Thailand by its plain code (PTT): it is recorded as PTT.BK, priced in " +
        "baht. A code that is also a US ticker or a Thai fund (TOP, SMART) is refused with the " +
        "choices unless the portfolio already holds one of them; ask the user which, then give the " +
        ".BK ticker or listedOn. " +
        "When more than one fund has used a code (a closed fund's code taken by a live one), each " +
        "row is linked by its date and kind, and each fund is its own position; the result's " +
        "linkedTo says which fund and whether the dates couldn't decide (needsPick). Pass " +
        "fundProjId (from linkedTo.otherFunds or find_funds) only when the user says which fund; " +
        "a fund that wasn't open on the row's date is refused. " +
        "A dividend's amount is the baht that reached the account after tax; for one from " +
        "read_missing_dividends keep the note it gives. " +
        "Read the portfolio first " +
        "(read_portfolio) to avoid recording something twice, and check the account against the " +
        "broker or bank afterwards (check_account). Applies immediately as one batch; " +
        "the user can undo the whole batch.",
      inputSchema: z.object({
        portfolio: z
          .string()
          .trim()
          .min(1)
          .describe("The portfolio's name (e.g. 'Tax') or id, as read_portfolio returns it."),
        transactions: z.array(txnInputRateOptional).min(1).max(MCP_LIMITS.maxAddRowsPerCall),
        allowDuplicate: z
          .boolean()
          .optional()
          .describe(
            "Set true only when the user confirms they really made the same transactions again; an identical batch within 10 minutes is otherwise treated as a retry and not recorded twice.",
          ),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    async ({ portfolio, transactions: given, allowDuplicate }) => {
      // A code no catalog has is asked about, and a foreign row without its rate gets
      // that day's rate, looked up before the
      // write's transaction (it may fetch) and only once the call passes the write
      // checks. The retry check keys on the call as given, so a repeat still
      // reads as a retry. A failed lookup counts as no rate, so the write refuses.
      let transactions = given;
      let filled: FilledRate[] = [];
      return write(
        "record_transactions",
        { portfolio, transactions: given },
        (step) => {
          const unrated = transactions.filter(lacksTradeDateRate);
          if (unrated.length > 0) {
            const list = [...new Set(unrated.map((t) => `${t.tradeCurrency} on ${t.tradeDate}`))];
            throw new ToolInputError(
              `No exchange rate was found for ${list.join(", ")} (Macrotide looks up the ECB's reference currencies, at most ${MAX_FILLED_CURRENCIES} a call). Ask the user for the rate (1 unit in baht) and pass it as fxToThb. Nothing was recorded.`,
            );
          }
          const buckets = listBuckets();
          const bucket = resolvePortfolio(buckets, portfolio);
          if (!bucket) {
            const names = buckets.map((b) => `"${b.name}"`).join(", ") || "none yet";
            throw new ToolInputError(
              `No single portfolio matches "${portfolio}". The user's portfolios are: ${names}. Pass one of these names.`,
            );
          }
          let listedAs: ReturnType<typeof resolveListings>["listedAs"];
          try {
            const listed = resolveListings(bucket.id, transactions, isCashInput, {
              stated: true,
            });
            transactions = listed.rows;
            listedAs = listed.listedAs;
          } catch (e) {
            if (e instanceof FundChoiceError)
              throw new ToolInputError(
                [e.message, e instanceof ListingChoiceError && e.hint, "Nothing was recorded."]
                  .filter(Boolean)
                  .join(" "),
              );
            throw e;
          }
          // A broker connection already syncs these tickers into this portfolio:
          // recording them here would fold on top of the synced lots and count
          // the position twice (the same guard as the holding-proposal path).
          // Checked under the code given and the code each row will be recorded under
          // (a renamed fund's shown code goes to the code its position is held under),
          // and named by the code given.
          const routing = routeToLedgerCodes(bucket.id, transactions, isCashInput);
          const bySymbol = new Map<string, string | null>();
          transactions.forEach((t, i) => {
            const given = t.ticker.trim();
            if (bySymbol.get(given)) return;
            const recordedAs = routing.rows[i].ticker.trim();
            bySymbol.set(
              given,
              syncedBrokerForTicker(bucket.id, given) ??
                (recordedAs !== given ? syncedBrokerForTicker(bucket.id, recordedAs) : null),
            );
          });
          const synced = [...bySymbol]
            .map(([ticker, broker]) => ({ ticker, broker }))
            .filter((s) => s.broker);
          if (synced.length > 0) {
            const list = synced.map((s) => `${s.ticker} (synced from ${s.broker})`).join(", ");
            throw new ToolInputError(
              `A broker connection already keeps ${list} up to date in "${bucket.name}". Recording them here would count them twice, so nothing was recorded.`,
            );
          }
          // A dividend its note already ties to an ex-date is recorded once.
          const repeated = allowDuplicate
            ? []
            : repeatedDividends(listTransactionsByBucket(bucket.id), routing.rows);
          if (repeated.length > 0) {
            const list = repeated.map((d) => `${d.ticker}, ex-date ${d.exDate}`).join("; ");
            throw new ToolInputError(
              `This dividend is already in "${bucket.name}" or twice in this call (${list}). Nothing was recorded. If the user really received a second payment for that ex-date, call again with allowDuplicate: true.`,
            );
          }
          // A pick is refused before the write, or after it (the holding kept its
          // fund), when the write is undone.
          let recorded: ReturnType<typeof recordTransactions>;
          try {
            recorded = recordTransactions(
              bucket.id,
              transactions,
              routing,
              fundChoicesFor(bucket.id, routing),
            );
          } catch (e) {
            if (e instanceof FundChoiceError)
              throw new ToolInputError(`${e.message} Nothing was recorded.`);
            throw e;
          }
          const { inserted, importBatchId, recordedUnder, linkedTo } = recorded;
          const warnings = [...cashTickerWarnings(transactions), ...unlistedWarnings(inserted)];
          const tickers = [...new Set(inserted.map((t) => t.ticker))];
          const summary = `Recorded ${inserted.length} transaction${inserted.length === 1 ? "" : "s"} in "${bucket.name}" (${tickers.slice(0, 5).join(", ")}${tickers.length > 5 ? ", …" : ""})`;
          const changeId = step.log(summary, {
            kind: "transactions",
            bucketId: bucket.id,
            importBatchId,
            rows: transactionSnapshots(inserted),
          });
          const warningText = warnings.length > 0 ? `\nCheck: ${warnings.join(" ")}` : "";
          const rateText =
            filled.length > 0
              ? `\nUsed the day's rate for ${filled.map((f) => `${f.currency} on ${f.date}: ฿${Number(f.rate.toFixed(4))}`).join("; ")}. If the user's rate differs, they can change it in History.`
              : "";
          const movedText =
            recordedUnder.length > 0
              ? `\nRecorded ${recordedUnder.map((m) => `${m.ticker} under ${m.recordedAs}`).join(", ")}: the code this portfolio holds that fund under (it was renamed).`
              : "";
          const linkText = linkedTo.length > 0 ? `\n${fundLinkText(linkedTo)}` : "";
          const listedText = listedAs.length > 0 ? `\n${listingText(listedAs)}` : "";
          return ok(`${summary}.${rateText}${movedText}${listedText}${linkText}${warningText}`, {
            portfolio: bucket.name,
            count: inserted.length,
            ids: inserted.map((t) => t.id),
            changeId,
            ...(filled.length > 0 ? { filledRates: filled } : {}),
            ...(recordedUnder.length > 0 ? { recordedUnder } : {}),
            ...(listedAs.length > 0 ? { listedAs } : {}),
            ...(linkedTo.length > 0 ? { linkedTo } : {}),
            ...(warnings.length > 0 ? { warnings } : {}),
          });
        },
        allowDuplicate === true,
        async () => {
          const r = await w
            .inCtx(() => fillTradeDateRates(given))
            .catch(() => ({ transactions: given, filled: [] as FilledRate[] }));
          transactions = r.transactions;
          filled = r.filled;
          const codes = given.filter((t) => !isCashInput(t)).map((t) => t.ticker);
          await w.inCtx(() => learnSetCodes(codes)).catch(() => {});
        },
      );
    },
  );
}
