import "server-only";
// The MCP server macrotide exposes to a user's own agents (Claude, Codex, a
// server-side agent). It serves the read tools in lib/advisor/tools.ts over MCP, so an
// agent sees the same deterministic figures the app shows.
//
// Every tool runs inside the caller's owner DB context (`runWithDbContext`), so
// the query layer's per-user scoping (`ownedBy`) applies exactly as it does for
// a signed-in request. The context is captured when the server is built for a
// request and re-entered in each tool callback, so a tool never runs without it.
//
// Results follow the agent-facing conventions in docs/reference/mcp.md: a
// compact summary by default (`detail: "full"` for every field and id), lists
// that say how much exists and how to get the rest, a short "next" hint of
// useful follow-up calls, and errors that name valid input.
import { randomUUID } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { createAdvisorTools } from "@/lib/advisor/tools";
import { BusyError, takeTurn } from "@/lib/api/work-turns";
import { type DbContext, runWithDbContext } from "@/lib/db/context";
import { listBuckets } from "@/lib/db/queries/buckets";
import { withFundReads } from "@/lib/db/queries/fund-links";
import { JOURNAL_KINDS, type JournalKind, listJournalEntries } from "@/lib/db/queries/journal";
import { getPlan } from "@/lib/db/queries/plan";
import { listTransactionsForBuckets } from "@/lib/db/queries/transactions";
import { setTickerOf } from "@/lib/market/set-symbols";
import { tickerKey } from "@/lib/market/sources";
import { parsePlan } from "@/lib/portfolio/plan-parser";
import { LEDGER_KINDS } from "@/lib/portfolio/txn-import";
import { registerCashTools } from "./cash-tools";
import { registerCheckReadTool, registerCheckWriteTool, WHEN_TO_CHECK } from "./check-tools";
import { registerCompareTool } from "./compare-tool";
import { registerDividendTools } from "./dividend-tools";
import { registerEditTools } from "./edit-tools";
import { MCP_LIMITS } from "./limits";
import { accessOf } from "./scopes";
import {
  registerTargetEditTools,
  registerTargetReadTool,
  registerTargetWriteTools,
} from "./target-tools";
import { registerWriteTools, resolvePortfolio } from "./write-tools";

/** Who is calling and what they may do, resolved by the MCP route's auth gate. */
export interface McpPrincipal {
  userId: string;
  /** OAuth client id, or `key:<id>` for an API key. */
  clientId: string;
  /** The app's name for the change log (client name, or "API key: <name>"). */
  clientLabel: string;
  scopes: ReadonlySet<string>;
}

/** Longest text a tool returns. Claude's apps accept ~150k characters per result
 *  and Claude Code ~25k tokens; staying under 90k keeps both safe. */
export const MAX_RESULT_CHARS = 90_000;

const JOURNAL_PAGE_DEFAULT = 20;
const JOURNAL_PAGE_MAX = 50;
const LEDGER_PAGE_DEFAULT = 50;
const LEDGER_PAGE_MAX = 200;

export const MCP_INSTRUCTIONS = [
  "macrotide holds this user's investment portfolios (Thai mutual funds, ETFs, stocks), their written investing plan and their journal.",
  "Amounts are in Thai baht unless a field names another currency. Dates are ISO (YYYY-MM-DD).",
  "Start with read_portfolio and no arguments: it returns the whole book plus a per-portfolio breakdown. Pass `portfolio` (a name such as 'Tax') to focus one.",
  "A target is the template (model portfolio) drift is measured against: the plan's target for the whole book, or a portfolio's own. read_target_models lists them.",
  "Some targets are made of rules instead of a list of funds: shares, limits and a cash reserve any fitting fund can meet. read_portfolio then says how each rule stands instead of drift. Never call such a target met unless it says 'On plan'. It may count money marked \"no target\" in the stocks share, and it measures reserved cash by its own rule.",
  'Money the user marked "no target" and cash they reserved are outside the target: drift is measured on the rest. Never suggest buying or selling what is marked "no target", or investing reserved cash.',
  "Figures are computed from the user's own ledger. Quote them; never estimate a number a tool did not return.",
  `The ledger is only right if nothing is missing from it, so accounts are checked against the broker or bank with check_account. ${WHEN_TO_CHECK}`,
  "Every tool takes detail='summary' (the default, compact text) or detail='full' (every field and id, as structured data).",
  "Lists say how many items exist and return a `cursor` for the next page.",
].join("\n");

const READ_ONLY_NOTE = "This connection can read only; it cannot change anything.";

const WRITE_NOTE = [
  "This connection can also add journal entries (add_journal_entry), add lines to the plan (add_to_plan), record ledger events (record_transactions), save when an account last matched its broker or bank (save_account_check) and create the user's own target templates (create_target_model).",
  "Changes apply immediately. Each is recorded, and the user can undo it in Account → Connected apps.",
  "Write only what the user asked for or stated; read first so nothing is recorded twice.",
].join("\n");

const EDIT_NOTE = [
  "It can also edit and delete existing data by id: edit_transactions and delete_transactions (ids from read_transactions), edit_journal_entry and delete_journal_entries (ids from read_journal), edit_plan and remove_from_plan (text as read_plan shows it), and set targets: edit_target_model and set_target (ids from read_target_models), and sort_target_holding for where one holding belongs in a target made of rules.",
  'It can also change what counts toward the target and the return, only when the user says so: mark a portfolio or holding "no target", or clear that (set_no_target), and set whether a cash account is investable or reserved (set_cash_purpose).',
  `Edit or delete only what the user asked to change. Deletes name specific rows, at most ${MCP_LIMITS.maxDeleteRowsPerCall} per call; there is no delete-all.`,
  `Each app may make ${MCP_LIMITS.changesPerHour} changes an hour and ${MCP_LIMITS.changesPerDay} a day, and delete ${MCP_LIMITS.deletedRowsPerDay} rows and edit ${MCP_LIMITS.editedRowsPerDay} rows a day; a refusal says when the limit frees up.`,
].join("\n");

const ADD_ONLY_NOTE =
  "It can't edit or delete existing data, or change what counts toward the target or the return; if the user asks for that, tell them to reconnect this app with editing allowed, or to make the change in macrotide.";

const detailSchema = z
  .enum(["summary", "full"])
  .optional()
  .describe(
    "'summary' (default): compact text with the figures an answer needs. 'full': every field and id as structured data.",
  );

type ToolResult = {
  content: { type: "text"; text: string }[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

/** Cap a text result, telling the agent it was cut and how to get less. */
export function capText(text: string, hint: string): string {
  if (text.length <= MAX_RESULT_CHARS) return text;
  return `${text.slice(0, MAX_RESULT_CHARS)}\n\n[Truncated: this result was longer than ${MAX_RESULT_CHARS} characters. ${hint}]`;
}

function withNext(text: string, next: string[]): string {
  if (next.length === 0) return text;
  return `${text}\n\nNext: ${next.join(" · ")}`;
}

function errorResult(e: unknown): ToolResult {
  const message = e instanceof Error ? e.message : String(e);
  if (e instanceof BusyError) return { isError: true, content: [{ type: "text", text: message }] };
  return {
    isError: true,
    content: [
      {
        type: "text",
        text: `${message}\nCheck the arguments against this tool's input schema and try again.`,
      },
    ],
  };
}

/** A read tool's result in the requested detail. */
function render(
  output: unknown,
  detail: "summary" | "full" | undefined,
  summary: string,
  next: string[],
  narrowHint: string,
): ToolResult {
  if (detail === "full") {
    const structured =
      output && typeof output === "object" && !Array.isArray(output)
        ? (output as Record<string, unknown>)
        : { result: output };
    const json = JSON.stringify(structured);
    // Over the cap, send only the truncated text: clients that forward
    // structuredContent to the model would otherwise get the oversized object.
    if (json.length > MAX_RESULT_CHARS) {
      return { content: [{ type: "text", text: capText(json, narrowHint) }] };
    }
    return { content: [{ type: "text", text: json }], structuredContent: { ...structured, next } };
  }
  return { content: [{ type: "text", text: capText(withNext(summary, next), narrowHint) }] };
}

/** Plain-text fallback for outputs without a shaper (lib/advisor/shape.ts). */
function messageOf(output: unknown): string {
  if (output && typeof output === "object" && "message" in output) {
    const m = (output as { message?: unknown }).message;
    if (typeof m === "string") return m;
  }
  return JSON.stringify(output);
}

// The subset of the AI SDK tool shape the adapter relies on.
type ReadTool = {
  description?: string;
  inputSchema: unknown;
  execute?: (input: never, options: never) => unknown;
  toModelOutput?: (arg: { output: unknown }) => { type: string; value: unknown };
};

interface ReadToolSpec {
  name: string;
  title: string;
  next: (output: unknown) => string[];
  narrowHint: string;
  /** Extra summary text appended after the shaped view (e.g. a cut-off notice). */
  footer?: (input: Record<string, unknown>, output: unknown) => string | null;
}

/** A search's footer when it hit its limit. `listKey` names the result array. */
function searchFooter(listKey: string, defaultLimit: number, max: number) {
  return (input: Record<string, unknown>, output: unknown): string | null => {
    const limit = typeof input.limit === "number" ? input.limit : defaultLimit;
    const out = (output ?? {}) as Record<string, unknown>;
    const list = out[listKey];
    const shown = Array.isArray(list) ? list.length : 0;
    if (shown < limit) return null;
    // `count` is the total number of matches for some searches, the shown
    // number for others; mention it only when it says more.
    const total = typeof out.count === "number" && out.count > shown ? out.count : null;
    const of = total ? ` of ${total}` : "";
    return `Showing the top ${shown}${of} matches (limit ${limit}, max ${max}). Narrow the search or raise \`limit\` for more.`;
  };
}

const READ_TOOLS: ReadToolSpec[] = [
  {
    name: "read_portfolio",
    title: "Read portfolio",
    next: (output) =>
      (output as { hasHoldings?: boolean } | null)?.hasHoldings === false
        ? []
        : [
            "read_performance for returns over a period against SET and the S&P 500",
            "read_plan to compare with the written plan",
            "check_account before relying on an account that hasn't matched recently",
            "find_cheaper_alternatives with a held fund's code for lower-fee peers",
          ],
    narrowHint: "Pass `portfolio` to read one portfolio at a time.",
  },
  {
    name: "read_performance",
    title: "Read performance",
    next: () => ["read_portfolio for allocation, drift, fees and realized gains"],
    narrowHint: "Pass a shorter `range` or one `portfolio`.",
  },
  {
    name: "read_plan",
    title: "Read plan",
    next: () => ["read_journal for past decisions and open questions"],
    narrowHint: "Use detail='summary'.",
  },
  {
    name: "find_funds",
    title: "Find funds",
    next: () => [
      "compare_funds with a few of these codes for cost, returns, risk and what differs",
      "find_cheaper_alternatives with a fund's code for lower-fee peers",
    ],
    narrowHint: "Lower `limit` or add filters.",
    footer: searchFooter("funds", 10, 30),
  },
  {
    name: "find_cheaper_alternatives",
    title: "Find cheaper alternatives",
    next: () => [
      "compare_funds with the held code and an alternative's to see them side by side",
      "find_funds to search by index, asset class or theme",
    ],
    narrowHint: "Lower `limit`.",
  },
  {
    name: "find_us_securities",
    title: "Find US securities",
    next: () => [],
    narrowHint: "Lower `limit` or narrow the query.",
    footer: searchFooter("securities", 10, 30),
  },
];

function planSummary(): string {
  const plan = getPlan();
  const markdown = plan?.markdown ?? "";
  if (!markdown.trim()) return "The user hasn't written a plan yet.";
  return markdown;
}

function planFull(): Record<string, unknown> {
  const plan = getPlan();
  const markdown = plan?.markdown ?? "";
  const parsed = parsePlan(markdown);
  return {
    hasPlan: markdown.trim().length > 0,
    markdown,
    spine: parsed.spine,
    extras: parsed.extras,
    selectedModelId: plan?.selectedModelId ?? null,
  };
}

function encodeCursor(offset: number): string {
  return Buffer.from(JSON.stringify({ o: offset })).toString("base64url");
}

/** Decode a journal cursor; throws a message the agent can act on. */
export function decodeCursor(cursor: string | undefined): number {
  if (!cursor) return 0;
  try {
    const { o } = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as { o?: unknown };
    if (typeof o === "number" && Number.isInteger(o) && o >= 0) return o;
  } catch {
    // fall through
  }
  throw new Error(
    "Invalid `cursor`. Pass the `nextCursor` value from the previous page, or omit it to start over.",
  );
}

/**
 * Build the MCP server for one request. `ctx` is the caller's owner DB context
 * (its `userId` is never null); every tool re-enters it.
 */
export function buildMcpServer(principal: McpPrincipal, ctx: DbContext): McpServer {
  if (!ctx.userId || ctx.userId !== principal.userId || ctx.isDemo) {
    throw new Error("MCP server needs a signed-in user's owner context");
  }
  const access = accessOf(principal.scopes);
  const server = new McpServer(
    { name: "macrotide", title: "macrotide", version: "1.0.0" },
    {
      instructions: `${MCP_INSTRUCTIONS}\n${
        access === "read"
          ? READ_ONLY_NOTE
          : `${WRITE_NOTE}\n${access === "edit" ? EDIT_NOTE : ADD_ONLY_NOTE}`
      }`,
    },
  );
  const inCtx = async <T>(fn: () => T | Promise<T>): Promise<T> => {
    await takeTurn(ctx);
    return await runWithDbContext(ctx, fn);
  };
  const readTools = createAdvisorTools({ userId: principal.userId }) as unknown as Record<
    string,
    ReadTool
  >;

  for (const spec of READ_TOOLS) {
    const tool = readTools[spec.name];
    if (!tool?.execute) throw new Error(`Read tool ${spec.name} is missing`);
    const baseSchema = tool.inputSchema as z.ZodObject<z.ZodRawShape>;
    const inputSchema = baseSchema.extend({ detail: detailSchema });
    const execute = tool.execute as (input: unknown, options: unknown) => Promise<unknown>;

    if (spec.name === "read_plan") {
      server.registerTool(
        spec.name,
        {
          title: spec.title,
          description: tool.description,
          inputSchema: z.object({ detail: detailSchema }),
          annotations: { readOnlyHint: true, openWorldHint: false },
        },
        async ({ detail }) => {
          try {
            return await inCtx(() =>
              render(planFull(), detail, planSummary(), spec.next(null), spec.narrowHint),
            );
          } catch (e) {
            return errorResult(e);
          }
        },
      );
      continue;
    }

    server.registerTool(
      spec.name,
      {
        title: spec.title,
        description: tool.description,
        inputSchema,
        annotations: { readOnlyHint: true, openWorldHint: false },
      },
      async (args: Record<string, unknown>) => {
        const { detail, ...input } = args as Record<string, unknown> & {
          detail?: "summary" | "full";
        };
        try {
          return await inCtx(async () => {
            const output = await execute(input, { toolCallId: randomUUID(), messages: [] });
            const shaped = tool.toModelOutput?.({ output });
            let summary =
              shaped && typeof shaped.value === "string" ? shaped.value : messageOf(output);
            const footer = spec.footer?.(input, output);
            if (footer) summary = `${summary}\n\n${footer}`;
            return render(output, detail, summary, spec.next(output), spec.narrowHint);
          });
        } catch (e) {
          return errorResult(e);
        }
      },
    );
  }

  server.registerTool(
    "read_journal",
    {
      title: "Read journal",
      description:
        "Read the user's investing journal: notes, decisions, open questions and reading. " +
        "Newest first (pinned entries lead). Filter by kind, tag or a since-date. Returns one " +
        "page at a time with the total count; pass `cursor` from the previous page to continue.",
      inputSchema: z.object({
        kind: z.enum(JOURNAL_KINDS).optional().describe("Restrict to one entry kind."),
        tag: z.string().min(1).optional().describe("Only entries carrying this tag."),
        since: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}/, "Use an ISO date such as 2026-01-01.")
          .optional()
          .describe("ISO date (e.g. '2026-01-01'); only entries created on or after it."),
        limit: z
          .number()
          .int()
          .positive()
          .max(JOURNAL_PAGE_MAX)
          .optional()
          .describe(`Entries per page (default ${JOURNAL_PAGE_DEFAULT}, max ${JOURNAL_PAGE_MAX}).`),
        cursor: z
          .string()
          .optional()
          .describe("The `nextCursor` from the previous page. Omit for the first page."),
        detail: detailSchema,
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ kind, tag, since, limit, cursor, detail }) => {
      try {
        const offset = decodeCursor(cursor);
        const size = limit ?? JOURNAL_PAGE_DEFAULT;
        return await inCtx(() => {
          const rows = listJournalEntries({ kind: kind as JournalKind | undefined, since });
          const matching = tag ? rows.filter((r) => (r.tags ?? []).includes(tag)) : rows;
          const page = matching.slice(offset, offset + size);
          const nextOffset = offset + page.length;
          const nextCursor = nextOffset < matching.length ? encodeCursor(nextOffset) : null;
          const entries = page.map((r) => ({
            id: r.id,
            kind: r.kind,
            title: r.title,
            body: r.body,
            url: r.url ?? null,
            tags: r.tags ?? [],
            pinned: Boolean(r.pinned),
            createdAt: r.createdAt,
          }));
          const header =
            matching.length === 0
              ? "No matching journal entries."
              : `Showing entries ${offset + 1}-${nextOffset} of ${matching.length}.`;
          const lines = entries.map((e) => {
            const head = `- #${e.id} [${e.kind}] ${String(e.createdAt).slice(0, 10)}${e.title ? ` ${e.title}` : ""}${e.tags.length ? ` (tags: ${e.tags.join(", ")})` : ""}`;
            return `${head}\n  ${(e.body ?? "").replace(/\n/g, "\n  ")}${e.url ? `\n  ${e.url}` : ""}`;
          });
          const next = nextCursor
            ? [`read_journal with cursor="${nextCursor}" for the next page`]
            : [];
          return render(
            { total: matching.length, offset, entries, nextCursor },
            detail,
            [header, ...lines].join("\n"),
            next,
            "Lower `limit` or filter by kind, tag or since.",
          );
        });
      } catch (e) {
        return errorResult(e);
      }
    },
  );

  registerReadTransactions(server, inCtx, access === "edit");
  registerTargetReadTool(
    server,
    inCtx,
    (output, detail, summary, next) =>
      render(output, detail, summary, next, "Use detail='summary'."),
    errorResult,
  );
  registerDividendTools(
    server,
    inCtx,
    (output, detail, summary, next) =>
      render(output, detail, summary, next, "Lower `limit`, or pass `ticker` or `since`."),
    errorResult,
    access !== "read",
  );

  registerCompareTool(
    server,
    inCtx,
    (output, detail, summary, next) =>
      render(output, detail, summary, next, "Compare fewer funds."),
    errorResult,
  );

  registerCheckReadTool(
    server,
    inCtx,
    access !== "read",
    (output, detail, summary, next) =>
      render(output, detail, summary, next, "Check fewer holdings at a time."),
    errorResult,
  );

  const writeCtx = {
    userId: principal.userId,
    clientId: principal.clientId,
    clientLabel: principal.clientLabel,
    inCtx,
  };
  if (access !== "read") {
    registerWriteTools(server, writeCtx);
    registerTargetWriteTools(server, writeCtx);
    registerCheckWriteTool(server, writeCtx);
  }
  if (access === "edit") {
    registerEditTools(server, writeCtx);
    registerTargetEditTools(server, writeCtx);
    registerCashTools(server, writeCtx);
  }

  return server;
}

function fmtBaht(n: number): string {
  return `฿${n.toLocaleString("en-US", { maximumFractionDigits: 2 })}`;
}

/** read_transactions: ledger rows with the ids the edit and delete tools take. */
function registerReadTransactions(
  server: McpServer,
  inCtx: <T>(fn: () => T | Promise<T>) => Promise<T>,
  canEdit: boolean,
): void {
  server.registerTool(
    "read_transactions",
    {
      title: "Read transactions",
      description:
        "List the ledger events behind the user's portfolios (trades, balances, cash events), " +
        "newest first, each with its id. Filter by portfolio, ticker, kind or a date range. " +
        "Returns one page at a time with the total count; pass `cursor` from the previous page " +
        "to continue. Use read_portfolio for positions and totals; this is the raw ledger.",
      inputSchema: z.object({
        portfolio: z
          .string()
          .trim()
          .min(1)
          .optional()
          .describe("One portfolio's name (e.g. 'Tax') or id. Omit for all."),
        ticker: z.string().trim().min(1).optional().describe("Only this ticker."),
        kind: z.enum(LEDGER_KINDS).optional().describe("Only this kind."),
        since: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD.")
          .optional()
          .describe("Only events on or after this date (YYYY-MM-DD)."),
        until: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD.")
          .optional()
          .describe("Only events on or before this date (YYYY-MM-DD)."),
        limit: z
          .number()
          .int()
          .positive()
          .max(LEDGER_PAGE_MAX)
          .optional()
          .describe(`Rows per page (default ${LEDGER_PAGE_DEFAULT}, max ${LEDGER_PAGE_MAX}).`),
        cursor: z
          .string()
          .optional()
          .describe("The `nextCursor` from the previous page. Omit for the first page."),
        detail: detailSchema,
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ portfolio, ticker, kind, since, until, limit, cursor, detail }) => {
      try {
        const offset = decodeCursor(cursor);
        const size = limit ?? LEDGER_PAGE_DEFAULT;
        return await inCtx(() => {
          const buckets = listBuckets();
          let scope = buckets;
          if (portfolio) {
            const one = resolvePortfolio(buckets, portfolio);
            if (!one) {
              const names = buckets.map((b) => `"${b.name}"`).join(", ") || "none yet";
              throw new Error(
                `No single portfolio matches "${portfolio}". The user's portfolios are: ${names}.`,
              );
            }
            scope = [one];
          }
          const names = new Map(buckets.map((b) => [b.id, b.name]));
          // A SET stock is recorded under its .BK ticker: its plain code finds it too.
          const want = ticker ? [tickerKey(ticker), setTickerOf(ticker)] : null;
          const matching = withFundReads(listTransactionsForBuckets(scope.map((b) => b.id)))
            .filter(
              (t) =>
                (!want || want.includes(tickerKey(t.ticker))) &&
                (!kind || t.kind === kind) &&
                (!since || t.tradeDate >= since) &&
                (!until || t.tradeDate <= until),
            )
            .sort((a, b) =>
              a.tradeDate === b.tradeDate ? b.id - a.id : a.tradeDate < b.tradeDate ? 1 : -1,
            );
          const page = matching.slice(offset, offset + size);
          const nextOffset = offset + page.length;
          const nextCursor = nextOffset < matching.length ? encodeCursor(nextOffset) : null;
          const rows = page.map((t) => ({
            id: t.id,
            portfolio: names.get(t.bucketId) ?? null,
            tradeDate: t.tradeDate,
            kind: t.kind,
            ticker: t.ticker,
            units: t.units,
            amount: Math.abs(t.amount),
            value: t.value,
            pricePerUnit: t.pricePerUnit,
            fee: t.fee,
            currency: t.tradeCurrency,
            note: t.note,
            brokerSynced: t.externalId !== null,
            // Under a code more than one fund has carried: the fund the row counts
            // toward, and whether the operator should pick or re-pick it.
            ...(t.fund?.projId
              ? {
                  fund: {
                    fundProjId: t.fund.projId,
                    name: t.fund.name,
                    status: t.fund.live ? "live" : "closed",
                    picked: t.fund.by === "pick",
                    ...(t.fund.flag ? { flag: t.fund.flag } : {}),
                  },
                }
              : {}),
          }));
          const header =
            matching.length === 0
              ? "No matching transactions."
              : `Showing transactions ${offset + 1}-${nextOffset} of ${matching.length}, newest first.`;
          const lines = rows.map((r) => {
            const parts = [
              `#${r.id} ${r.tradeDate} ${r.kind} ${r.ticker}`,
              r.amount ? fmtBaht(r.amount) : null,
              r.units != null ? `${r.units} units` : null,
              r.value != null ? `value ${fmtBaht(r.value)}` : null,
              r.fee ? `fee ${fmtBaht(r.fee)}` : null,
              r.currency !== "THB" ? `(${r.currency} row)` : null,
              scope.length > 1 ? `in "${r.portfolio}"` : null,
              r.brokerSynced ? "[broker-synced]" : null,
              r.fund
                ? `fund: ${r.fund.status === "live" ? "Live" : "Closed"} ${r.fund.name}${
                    r.fund.flag === "needs_pick"
                      ? " [dates can't tell the funds apart: ask the user which fund]"
                      : r.fund.flag === "pick_contradicted"
                        ? " [the picked fund wasn't open on this date]"
                        : ""
                  }`
                : null,
              r.note ? `note: ${r.note}` : null,
            ];
            return `- ${parts.filter(Boolean).join(" · ")}`;
          });
          const next = [
            ...(nextCursor
              ? [`read_transactions with cursor="${nextCursor}" for the next page`]
              : []),
            ...(canEdit && rows.length > 0
              ? ["edit_transactions or delete_transactions with these ids to fix a row"]
              : []),
          ];
          return render(
            { total: matching.length, offset, transactions: rows, nextCursor },
            detail,
            [header, ...lines].join("\n"),
            next,
            "Lower `limit` or filter by portfolio, ticker, kind or dates.",
          );
        });
      } catch (e) {
        return errorResult(e);
      }
    },
  );
}
