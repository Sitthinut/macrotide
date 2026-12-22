import "server-only";
// set_cash_purpose: the connected-app twin of the app's Purpose control on a cash
// account (docs/explanation/cash.md). It writes the same earmark row and moves no money,
// but it changes the user's return and drift and can overwrite a purpose they set, so it
// needs `macrotide:edit`.
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { listBuckets } from "@/lib/db/queries/buckets";
import { type EarmarkRole, listEarmarks, setAccountEarmark } from "@/lib/db/queries/earmarks";
import { type Holding, listHoldings } from "@/lib/db/queries/holdings";
import { tickerKey } from "@/lib/market/sources";
import { cashAccountKey } from "@/lib/portfolio/earmarks";
import { requirePortfolio } from "./target-tools";
import { makeWriter, ONE_LINE, ok, ToolInputError, type WriteContext } from "./write-tools";

/** The one cash account `ref` names, or an error saying which there are. */
function requireCashAccount(ref: string, portfolio: string | undefined) {
  const buckets = portfolio === undefined ? listBuckets() : [requirePortfolio(portfolio)];
  const nameOf = new Map(buckets.map((b) => [b.id, b.name]));
  const held = listHoldings().filter((h) => nameOf.has(h.bucketId));
  const named = held.filter((h) => tickerKey(h.ticker) === tickerKey(ref));
  const matches = named.filter((h) => h.quoteSource === "cash");
  const place = (h: Holding) => `"${h.ticker}" in "${nameOf.get(h.bucketId)}"`;
  if (matches.length > 1) {
    throw new ToolInputError(
      `More than one cash account is named "${ref}": ${matches.map(place).join(", ")}. Pass \`portfolio\` to say which.`,
    );
  }
  if (matches.length === 0) {
    const accounts =
      held
        .filter((h) => h.quoteSource === "cash")
        .map(place)
        .join(", ") || "none yet";
    throw new ToolInputError(
      named.length > 0
        ? `${place(named[0])} isn't a cash account, so it has no purpose to set. Cash accounts: ${accounts}.`
        : `No cash account is named "${ref}"${portfolio === undefined ? "" : ` in "${buckets[0].name}"`}. Cash accounts: ${accounts}.`,
    );
  }
  const bucket = buckets.find((b) => b.id === matches[0].bucketId);
  if (!bucket) throw new Error("cash account without its portfolio");
  return { account: matches[0], bucket };
}

export function registerCashTools(server: McpServer, w: WriteContext): void {
  const write = makeWriter(w);
  server.registerTool(
    "set_cash_purpose",
    {
      title: "Set a cash account's purpose",
      description:
        "Set what a cash account is for: its role, and optionally a label such as 'Emergency fund'. " +
        "investable (the default) is cash waiting to be invested: it counts in the return, in drift " +
        "and in the hints to put cash to work. reserved is cash set aside: it is left out of all " +
        "three. Both always stay in net worth. Only on the user's word: call this when the user says " +
        "what the money is for, never because of an account's name or size. The role covers the " +
        "whole account. To reserve part of one, first record the split with record_transactions, as " +
        "two cash_balance rows on the same date (the existing account down to what stays, a new " +
        "account up to the rest), then set the new account's role. read_portfolio lists each cash " +
        "account's role and label. Applies immediately; the user can undo it.",
      inputSchema: z.object({
        account: z
          .string()
          .trim()
          .min(1)
          .max(64)
          .describe("The cash account's name (read_portfolio, cashAccounts)."),
        portfolio: z
          .string()
          .trim()
          .min(1)
          .optional()
          .describe(
            "Its portfolio's name or id. Needed when more than one portfolio has an account of that name.",
          ),
        role: z
          .enum(["investable", "reserved"])
          .describe("investable: counts toward the return and the target. reserved: set aside."),
        label: z
          .string()
          .trim()
          .min(1)
          .max(120)
          .regex(ONE_LINE, "One line, no line breaks.")
          .nullable()
          .optional()
          .describe("What the money is for. Omit to keep the current label; null clears it."),
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    },
    ({ account: ref, portfolio, role, label }) =>
      write(
        "set_cash_purpose",
        { account: ref, portfolio, role, label },
        (step) => {
          const { account, bucket } = requireCashAccount(ref, portfolio);
          const place = `${account.ticker} in "${bucket.name}"`;
          const key = cashAccountKey(bucket.id, account.ticker);
          const before =
            listEarmarks().find(
              (e) =>
                e.scope === "account" && e.ticker && cashAccountKey(e.bucketId, e.ticker) === key,
            ) ?? null;
          const now: { role: EarmarkRole; label: string | null } = {
            role: before?.role === "reserved" ? "reserved" : "investable",
            label: before?.purpose || null,
          };
          const purpose = label === undefined ? now.label : label;
          if (now.role === role && now.label === purpose) {
            throw new ToolInputError(
              `${place} is ${role} already${purpose ? `, labelled "${purpose}"` : ""}; nothing changed.`,
            );
          }
          const after = setAccountEarmark({
            bucketId: bucket.id,
            ticker: account.ticker,
            role,
            // A partial reserve set through the API stays as it was.
            amount: before?.amount ?? null,
            currency: before?.currency ?? null,
            purpose,
          });
          const summary = `Set ${place} to ${role}${purpose ? `, labelled "${purpose}"` : ""}`;
          const changeId = step.log(summary, {
            kind: "cash_purpose",
            label: `${account.ticker} in ${bucket.name}`,
            before,
            after,
          });
          const notes = [
            role === "reserved" && after.amount !== null
              ? `Only ${after.amount.toLocaleString("en-US")}${after.currency ? ` ${after.currency}` : ""} of it is set aside, the amount already stored for it.`
              : null,
            bucket.noTarget
              ? `The whole "${bucket.name}" portfolio is marked "no target", so drift leaves this account out either way.`
              : null,
          ].filter(Boolean);
          return ok([`${summary}.`, ...notes].join(" "), {
            portfolio: bucket.name,
            account: account.ticker,
            role,
            label: purpose,
            before: now,
            ...(after.amount !== null ? { amount: after.amount } : {}),
            changeId,
          });
        },
        // Applies a value, so a repeat leaves the same state: skip the retry check.
        true,
      ),
  );
}
