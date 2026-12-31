import "server-only";
// check_account and save_account_check: compare a portfolio with what its broker or
// bank shows, and remember when each holding and cash account last matched
// (docs/explanation/account-checks.md). Comparing only reads. Saving runs the same
// comparison again, so what is stored is Macrotide's own finding, never an agent's
// claim; it adds rows, so it needs `macrotide:write`, is logged and can be undone. Both
// leave the ledger alone: a difference is fixed with the record and edit tools.
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  accountCheckStatuses,
  type CheckInput,
  CheckInputError,
  compareAccount,
  saveAccountCheck,
} from "@/lib/db/queries/account-checks";
import { type Bucket, listBuckets } from "@/lib/db/queries/buckets";
import { FundChoiceError } from "@/lib/db/queries/fund-links";
import {
  accountChecksLine,
  type CheckResult,
  checkText,
  differencesIn,
  FIGURES_FROM,
  RECENT_MATCH_DAYS,
} from "@/lib/portfolio/account-check";
import { addDays } from "@/lib/portfolio/fund-windows";
import { requirePortfolio } from "./target-tools";
import { makeWriter, ok, ToolInputError, type ToolResult, type WriteContext } from "./write-tools";

/** When to check, said once: the server instructions and both tools use it. */
export const WHEN_TO_CHECK =
  "Check an account after recording a move in it, and before a decision that relies on an account " +
  `read_portfolio (accountChecks) doesn't show as matched in the last ${RECENT_MATCH_DAYS} days. ` +
  "Ask the user for the figures of only the accounts that matter to the question, not all of them.";

const isDay = (d: string) =>
  /^\d{4}-\d{2}-\d{2}$/.test(d) &&
  !Number.isNaN(Date.parse(`${d}T00:00:00Z`)) &&
  new Date(`${d}T00:00:00Z`).toISOString().startsWith(d);

const figures = {
  portfolio: z
    .string()
    .trim()
    .min(1)
    .describe("The portfolio's name or id (read_portfolio). Use the id when two share a name."),
  asOf: z
    .string()
    .refine(isDay, "Use a real date as YYYY-MM-DD.")
    .describe(
      "The date the broker's or bank's figures are from (YYYY-MM-DD). For a screen just opened, today. The record is read as it was at the end of that day.",
    ),
  complete: z
    .boolean()
    .describe(
      "true only when `holdings` lists every fund and stock this portfolio holds, at every broker it uses: then a holding left out counts as one the broker doesn't have. false for some of them, or for cash alone. Cash accounts left out are never counted as missing.",
    ),
  holdings: z
    .array(
      z.object({
        code: z.string().trim().min(1).max(64).describe("The code as the broker shows it."),
        units: z
          .number()
          .finite()
          .nonnegative()
          .describe("Units held, with every decimal shown. Never worked out from a value."),
        fundProjId: z
          .string()
          .trim()
          .min(1)
          .max(64)
          .optional()
          .describe("Only when the result says more than one fund has used the code."),
      }),
    )
    .max(300)
    .default([])
    .describe("Funds and stocks the broker shows."),
  cash: z
    .array(
      z.object({
        account: z
          .string()
          .trim()
          .min(1)
          .max(64)
          .describe("The cash account's name in Macrotide (read_portfolio, cashAccounts)."),
        alsoCovers: z
          .array(z.string().trim().min(1).max(64))
          .max(20)
          .optional()
          .describe(
            "Other Macrotide accounts that are part of the same real account, such as a part set aside as reserved: `balance` is then compared with their total.",
          ),
        balance: z
          .number()
          .finite()
          .describe("The full balance in the account's own currency, reserved money included."),
        currency: z
          .string()
          .trim()
          .length(3)
          .transform((c) => c.toUpperCase())
          .optional()
          .describe("Needed for an account not in baht, e.g. USD."),
      }),
    )
    .max(50)
    .default([])
    .describe("Cash balances the broker or bank shows."),
};

interface Figures {
  portfolio: string;
  asOf: string;
  complete: boolean;
  holdings: CheckInput["holdings"][number][];
  cash: CheckInput["cash"][number][];
}

/** The one portfolio `ref` names. Two of the same name need the id: checking the wrong
 * one would look like a broken record. */
function onePortfolio(ref: string): Bucket {
  const same = listBuckets().filter((b) => b.name.toLowerCase() === ref.trim().toLowerCase());
  if (same.length > 1)
    throw new ToolInputError(
      `${same.length} portfolios are named "${ref}". Pass the id of the one to check: ${same.map((b) => b.id).join(", ")}.`,
    );
  return requirePortfolio(ref);
}

/** Turn a tool call into a comparison's input, or say what is wrong with it. */
function inputOf(f: Figures): CheckInput {
  // One day of slack: the user's day can be ahead of the server's.
  const latest = addDays(new Date().toISOString().slice(0, 10), 1);
  if (f.asOf > latest) throw new ToolInputError(`asOf ${f.asOf} is in the future.`);
  if (f.holdings.length === 0 && f.cash.length === 0 && !f.complete)
    throw new ToolInputError(
      "Give at least one figure: `holdings` (code and units) or `cash` (account and balance).",
    );
  const bucket = onePortfolio(f.portfolio);
  return {
    bucket,
    asOf: f.asOf,
    complete: f.complete,
    holdings: f.holdings,
    cash: f.cash,
  };
}

/** Run `fn`, turning the query layer's input errors into ones the caller can read. */
function readable<T>(fn: () => T): T {
  try {
    return fn();
  } catch (e) {
    if (e instanceof CheckInputError || e instanceof FundChoiceError)
      throw new ToolInputError(e.message);
    throw e;
  }
}

const FIX =
  "Show the user the differences and the possible reasons, and find the cause with them. Change the record only once they agree, with the record and edit tools this connection has (or they can in Macrotide), then check again. For a fund or stock, never record a balance just to make the figures agree: it hides the missing entry and leaves cost and return wrong. A bank account is kept by its balance, so there the new balance (cash_balance on the date of the figures) is a normal fix.";

export function registerCheckReadTool(
  server: McpServer,
  inCtx: <T>(fn: () => T | Promise<T>) => Promise<T>,
  canSave: boolean,
  render: (
    output: Record<string, unknown>,
    detail: "summary" | "full" | undefined,
    summary: string,
    next: string[],
  ) => ToolResult,
  errorResult: (e: unknown) => ToolResult,
): void {
  server.registerTool(
    "check_account",
    {
      title: "Check an account",
      description:
        "Compare a portfolio, or some of its holdings and cash accounts, with what the broker or " +
        "bank shows on a date (a screenshot, a statement, a figure the user types). Compares units " +
        "and cash balances, not value. Returns what matches, what differs and by how much, what is " +
        "missing on either side, what couldn't be compared and why, and possible reasons to look " +
        `into. Changes and stores nothing. ${WHEN_TO_CHECK} Give the figures exactly as shown; if a ` +
        "screen shows only value, ask for the screen with units.",
      inputSchema: z.object({
        ...figures,
        detail: z
          .enum(["summary", "full"])
          .optional()
          .describe("'summary' (default): text. 'full': the same as structured data."),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ detail, ...given }) => {
      try {
        return await inCtx(() => {
          const result = readable(() => compareAccount(inputOf(given)));
          const gaps = differencesIn(result) > 0;
          const next = [
            ...(gaps ? [FIX] : []),
            ...(!gaps && result.matched.length > 0 && canSave
              ? [
                  "save_account_check with the same figures, so Macrotide knows when it last matched",
                ]
              : []),
          ];
          return render({ ...result }, detail, checkText(result), next);
        });
      } catch (e) {
        return errorResult(e);
      }
    },
  );
}

/** "Checked "Core" against figures from 2026-01-31: 4 matched, 1 differs" */
function savedSummary(r: CheckResult): string {
  const gaps = differencesIn(r);
  const parts = [
    r.matched.length > 0 ? `${r.matched.length} matched` : null,
    gaps > 0 ? `${gaps} differ${gaps === 1 ? "s" : ""}` : null,
  ].filter(Boolean);
  return `Checked "${r.portfolio}" against figures from ${r.asOf}: ${parts.join(", ")}`;
}

export function registerCheckWriteTool(server: McpServer, w: WriteContext): void {
  const write = makeWriter(w);
  server.registerTool(
    "save_account_check",
    {
      title: "Save an account check",
      description:
        "Compare like check_account, and save the result, so read_portfolio can say when each " +
        "holding and cash account last matched its broker or bank. Takes the same figures, and " +
        "where they came from. Call it once the figures match, or to note a difference the user " +
        "wants to leave open. It never changes a holding, a balance or an entry. A saved match " +
        "stops counting by itself when entries dated on or before it are added, edited or deleted. " +
        `${WHEN_TO_CHECK} Applies immediately; the user can undo it.`,
      inputSchema: z.object({
        ...figures,
        figuresFrom: z
          .enum(FIGURES_FROM)
          .describe(
            "Where the figures came from. sync: read from the broker by software. screenshot: an image or statement the user gave. typed: the user told you.",
          ),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    ({ figuresFrom, ...given }) =>
      write(
        "save_account_check",
        { ...given, figuresFrom },
        (step) => {
          const input = inputOf(given);
          const { result, rows, repeat } = readable(() => saveAccountCheck(input, figuresFrom));
          if (rows.length === 0)
            throw new ToolInputError(
              `${checkText(result)}\nNothing was compared, so nothing was saved.`,
            );
          const status = accountCheckStatuses([input.bucket]);
          const text = [checkText(result), accountChecksLine(status)].filter(Boolean).join("\n");
          const data = { ...result, status: status[0] ?? null };
          if (repeat)
            return {
              content: [
                {
                  type: "text",
                  text: `${text}\nThis check was saved moments ago; nothing was saved again.`,
                },
              ],
              structuredContent: { ...data, duplicate: true },
            };
          const summary = savedSummary(result);
          const changeId = step.log(summary, {
            kind: "account_check",
            checkId: rows[0].checkId,
            portfolio: result.portfolio,
            asOf: result.asOf,
            rows: rows.map((r) => ({
              id: r.id,
              name: r.ticker,
              outcome: r.outcome,
              record: r.recordUnits,
              shown: r.shownUnits,
              ...(r.together ? { together: r.together } : {}),
            })),
          });
          return ok(`${text}\nSaved.${differencesIn(result) > 0 ? ` ${FIX}` : ""}`, {
            ...data,
            changeId,
          });
        },
        // The same figures are given again after a fix, with another outcome: the query
        // tells a retry from that by what it found.
        true,
      ),
  );
}
