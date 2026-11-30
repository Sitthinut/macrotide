import "server-only";
// The MCP server macrotide exposes to a user's own agents (Claude, Codex, a
// server-side agent). It serves the Advisor's read tools over MCP, so an agent
// sees the same deterministic figures the in-app Advisor does.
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
import { type DbContext, runWithDbContext } from "@/lib/db/context";
import { JOURNAL_KINDS, type JournalKind, listJournalEntries } from "@/lib/db/queries/journal";
import { getPlan } from "@/lib/db/queries/plan";
import { parsePlan } from "@/lib/portfolio/plan-parser";
import { MCP_WRITE_SCOPE } from "./scopes";
import { registerWriteTools } from "./write-tools";

/** Who is calling and what they may do, resolved by the MCP route's auth gate. */
export interface McpPrincipal {
  userId: string;
  /** OAuth client id, or `key:<id>` for an app key. */
  clientId: string;
  /** The app's name for the change log (client name, or "App key: <name>"). */
  clientLabel: string;
  scopes: ReadonlySet<string>;
}

/** Longest text a tool returns. Claude's apps accept ~150k characters per result
 *  and Claude Code ~25k tokens; staying under 90k keeps both safe. */
export const MAX_RESULT_CHARS = 90_000;

const JOURNAL_PAGE_DEFAULT = 20;
const JOURNAL_PAGE_MAX = 50;

export const MCP_INSTRUCTIONS = [
  "macrotide holds this user's investment portfolios (Thai mutual funds, ETFs, stocks), their written investing plan and their journal.",
  "Amounts are in Thai baht unless a field names another currency. Dates are ISO (YYYY-MM-DD).",
  "Start with read_portfolio and no arguments: it returns the whole book plus a per-portfolio breakdown. Pass `portfolio` (a name such as 'Tax') to focus one.",
  "Figures are computed from the user's own ledger. Quote them; never estimate a number a tool did not return.",
  "Every tool takes detail='summary' (the default, compact text) or detail='full' (every field and id, as structured data).",
  "Lists say how many items exist and return a `cursor` for the next page.",
].join("\n");

const READ_ONLY_NOTE = "This connection can read only; it cannot change anything.";

const WRITE_NOTE = [
  "This connection can also add journal entries (add_journal_entry), add lines to the plan (add_to_plan) and record ledger events (record_transactions).",
  "Changes apply immediately and are additive. Each is recorded, and the user can undo it in Account → Connected apps.",
  "Write only what the user asked for or stated; read first so nothing is recorded twice.",
].join("\n");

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

/** Plain-text fallback for outputs without an Advisor shaper. */
function messageOf(output: unknown): string {
  if (output && typeof output === "object" && "message" in output) {
    const m = (output as { message?: unknown }).message;
    if (typeof m === "string") return m;
  }
  return JSON.stringify(output);
}

// The subset of the AI SDK tool shape the adapter relies on.
type AdvisorTool = {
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
    next: () => ["find_cheaper_alternatives with a fund's code for lower-fee peers"],
    narrowHint: "Lower `limit` or add filters.",
    footer: searchFooter("funds", 10, 30),
  },
  {
    name: "find_cheaper_alternatives",
    title: "Find cheaper alternatives",
    next: () => ["find_funds to search by index, asset class or theme"],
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
  const server = new McpServer(
    { name: "macrotide", title: "macrotide", version: "1.0.0" },
    {
      instructions: `${MCP_INSTRUCTIONS}\n${principal.scopes.has(MCP_WRITE_SCOPE) ? WRITE_NOTE : READ_ONLY_NOTE}`,
    },
  );
  const inCtx = <T>(fn: () => T | Promise<T>) => runWithDbContext(ctx, fn) as Promise<T>;
  const advisor = createAdvisorTools({ userId: principal.userId }) as unknown as Record<
    string,
    AdvisorTool
  >;

  for (const spec of READ_TOOLS) {
    const tool = advisor[spec.name];
    if (!tool?.execute) throw new Error(`Advisor tool ${spec.name} is missing`);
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
            const head = `- [${e.kind}] ${String(e.createdAt).slice(0, 10)}${e.title ? ` ${e.title}` : ""}${e.tags.length ? ` (tags: ${e.tags.join(", ")})` : ""}`;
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

  if (principal.scopes.has(MCP_WRITE_SCOPE)) {
    registerWriteTools(server, {
      userId: principal.userId,
      clientId: principal.clientId,
      clientLabel: principal.clientLabel,
      inCtx,
    });
  }

  return server;
}
