import "server-only";
// read_missing_dividends: dividends the user's shares should have received that the ledger
// doesn't hold. It only suggests. Recording one is record_transactions' job, after the
// user says what arrived and when: the tax, and often the payment date, aren't in the
// market data, and a guess in the ledger would be read as a fact.
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { listBuckets } from "@/lib/db/queries/buckets";
import { dividendReport, type PositionDividend } from "@/lib/db/queries/missing-dividends";
import { exDateNote } from "@/lib/portfolio/missing-dividends";
import { resolvePortfolio, type ToolResult } from "./write-tools";

const PAGE_DEFAULT = 25;
const PAGE_MAX = 100;

const money = (n: number, currency: string): string =>
  `${currency === "THB" ? "฿" : currency === "USD" ? "$" : `${currency} `}${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 6 })}`;
const count = (n: number): string => n.toLocaleString("en-US", { maximumFractionDigits: 6 });

/** What the market data can't say about a dividend. */
function unknownsOf(d: PositionDividend): string[] {
  return [
    ...(d.paymentDate ? [] : ["paymentDate"]),
    "taxWithheld",
    ...(d.currency === "THB" ? [] : ["exchangeRate"]),
  ];
}

/** The row to record once the user has confirmed, with the blanks only they can fill. */
function draftOf(d: PositionDividend) {
  return {
    kind: "dividend",
    ticker: d.ticker,
    tradeDate: d.paymentDate,
    amount: null,
    ...(d.currency === "THB" ? {} : { tradeCurrency: d.currency }),
    note: exDateNote(d.exDate),
  };
}

/** Why a person should look at an unclear one. */
function reasonOf(d: PositionDividend): string | undefined {
  if (d.status !== "unclear") return undefined;
  const split = d.unrecordedSplit;
  if (split) {
    const label =
      split.ratio >= 1 ? `${count(split.ratio)}-for-1` : `1-for-${count(1 / split.ratio)}`;
    return `a ${label} split on ${split.exDate} isn't in the ledger, so the share count may be wrong; if the units recorded before it don't include it, record the split first`;
  }
  const rows = `transaction ${d.rowIds.join(", ")}`;
  return d.payments
    ? `this ex-date had ${d.payments.length} payments, and the ledger may hold only part of them (${rows})`
    : `the ledger has a dividend near this date with a different amount (${rows})`;
}

function itemOf(d: PositionDividend) {
  const reason = reasonOf(d);
  return {
    portfolio: d.portfolio,
    ticker: d.ticker,
    name: d.name,
    exDate: d.exDate,
    paymentDate: d.paymentDate,
    currency: d.currency,
    amountPerShare: d.amountPerShare,
    ...(d.payments ? { payments: d.payments } : {}),
    sharesHeld: d.shares,
    ...(d.sharesEstimated ? { sharesEstimated: true } : {}),
    grossAmount: d.gross,
    status: d.status,
    ...(d.maybeNotPaid ? { maybeNotPaid: true } : {}),
    unknown: unknownsOf(d),
    ...(reason ? { reason } : {}),
    ...(d.rowIds.length > 0 ? { transactionIds: d.rowIds } : {}),
    ...(d.syncedFrom ? { syncedFrom: d.syncedFrom } : {}),
    ...(d.status === "missing" && !d.syncedFrom ? { toRecord: draftOf(d) } : {}),
  };
}
type Item = ReturnType<typeof itemOf>;

function lineOf(i: Item): string {
  const facts = [
    `ex-date ${i.exDate}`,
    `${money(i.amountPerShare, i.currency)} a share × ${count(i.sharesHeld)} shares${i.sharesEstimated ? " (estimated)" : ""} = ${money(i.grossAmount, i.currency)} before tax`,
    i.paymentDate ? `payment date ${i.paymentDate}` : null,
    i.payments ? `${i.payments.length} payments on one ex-date` : null,
    i.status === "not_paid_yet" ? "not paid yet" : null,
    i.maybeNotPaid ? "recent, so it may not be paid yet" : null,
    i.reason ? `check: ${i.reason}` : null,
    i.syncedFrom ? `kept by ${i.syncedFrom}'s sync, so it can't be recorded here` : null,
  ];
  return `- ${i.ticker} (${i.name}) in "${i.portfolio}": ${facts.filter(Boolean).join(" · ")}`;
}

export function registerDividendTools(
  server: McpServer,
  inCtx: <T>(fn: () => T | Promise<T>) => Promise<T>,
  render: (
    output: Record<string, unknown>,
    detail: "summary" | "full" | undefined,
    summary: string,
    next: string[],
  ) => ToolResult,
  errorResult: (e: unknown) => ToolResult,
  canWrite: boolean,
): void {
  server.registerTool(
    "read_missing_dividends",
    {
      title: "Read missing dividends",
      description:
        "Dividends the user's US and Thai (SET) stocks and ETFs should have received, from the " +
        "shares held before each ex-date, that their ledger doesn't show. Suggestions only: nothing " +
        "is recorded. Each has the ex-date, amount per share, shares held and the gross amount, and " +
        "`unknown` lists what the market data can't say (payment date, tax withheld, exchange rate). " +
        "Never fill those in yourself or assume a usual tax rate: ask the user what arrived and " +
        "when. Then record it with record_transactions: `toRecord` with the payment date as " +
        "tradeDate, the baht that reached the account after tax as amount, and its note kept as it " +
        "is, since the note is how this check knows the dividend is recorded. `unclear` ones need " +
        "a look first; the reason says why. US dividends go back five years. Thai mutual funds' " +
        "dividends aren't covered.",
      inputSchema: z.object({
        portfolio: z
          .string()
          .trim()
          .min(1)
          .optional()
          .describe("One portfolio's name (e.g. 'Tax') or id. Omit for all."),
        ticker: z.string().trim().min(1).max(64).optional().describe("Only this stock."),
        since: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD.")
          .optional()
          .describe("Only ex-dates on or after this date (YYYY-MM-DD). Omit for all."),
        limit: z
          .number()
          .int()
          .positive()
          .max(PAGE_MAX)
          .optional()
          .describe(
            `Dividends to return, newest first (default ${PAGE_DEFAULT}, max ${PAGE_MAX}).`,
          ),
        detail: z
          .enum(["summary", "full"])
          .optional()
          .describe(
            "'summary' (default): compact text. 'full': every field, with `toRecord` rows, as structured data.",
          ),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ portfolio, ticker, since, limit, detail }) => {
      try {
        return await inCtx(async () => {
          const all = listBuckets();
          const one = portfolio ? resolvePortfolio(all, portfolio) : null;
          if (portfolio && !one) {
            const names = all.map((b) => `"${b.name}"`).join(", ") || "none yet";
            throw new Error(
              `No single portfolio matches "${portfolio}". The user's portfolios are: ${names}.`,
            );
          }
          const report = await dividendReport(one ? [one] : all, { ticker });
          const inRange = report.dividends.filter((d) => !since || d.exDate >= since);
          const open = inRange.filter((d) => d.status !== "recorded");
          const shown = open.slice(0, limit ?? PAGE_DEFAULT).map(itemOf);
          const recordable = shown.some((i) => "toRecord" in i);
          const tally = (s: PositionDividend["status"]) =>
            open.filter((d) => d.status === s).length;
          const totals = {
            missing: tally("missing"),
            unclear: tally("unclear"),
            notPaidYet: tally("not_paid_yet"),
            recorded: inRange.length - open.length,
          };
          const lines = [
            open.length === 0
              ? `No missing dividends. ${totals.recorded} declared since the shares were bought ${totals.recorded === 1 ? "is" : "are"} in the ledger.`
              : `${totals.missing} missing, ${totals.unclear} to check, ${totals.notPaidYet} not paid yet; ${totals.recorded} already in the ledger.`,
            ...(open.length > shown.length
              ? [`Showing the newest ${shown.length} of ${open.length}; raise \`limit\` for more.`]
              : []),
            ...shown.map(lineOf),
            ...(shown.length > 0
              ? [
                  "Unknown for each: the tax withheld, the exchange rate for a non-baht one, and the payment date where none is shown. Ask the user.",
                ]
              : []),
            ...(report.unchecked.length > 0
              ? [
                  `Not checked: ${report.unchecked.map((u) => `${u.ticker} in "${u.portfolio}" (${u.reason})`).join("; ")}.`,
                ]
              : []),
          ];
          return render(
            { ...totals, dividends: shown, unchecked: report.unchecked, dataAsOf: report.dataAsOf },
            detail,
            lines.join("\n"),
            recordable && canWrite
              ? [
                  "record_transactions once the user confirms the date and the baht received (detail='full' gives the rows to fill in)",
                ]
              : [],
          );
        });
      } catch (e) {
        return errorResult(e);
      }
    },
  );
}
