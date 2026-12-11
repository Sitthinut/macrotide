import "server-only";
// Recording ledger events from a list of submitted transactions: the shared
// write path behind POST /api/transactions and the MCP `record_transactions`
// tool. Validation (the input schema) and row building live here so both
// callers store exactly the same facts. Runs in the caller's DB context;
// callers check that the bucket belongs to the user first.
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { canonicalTickerMap, catalogQuoteSource } from "@/lib/db/queries/funds";
import {
  insertTransactions,
  listTransactionsByBucket,
  type Transaction,
  type TransactionInsert,
} from "@/lib/db/queries/transactions";
import { tickerKey } from "@/lib/market/sources";
import { nativeInputsSchema } from "@/lib/portfolio/native-inputs";
import {
  isAnchorKind,
  isCashAnchorKind,
  isCashKind,
  LEDGER_KINDS,
  promoteAnchorKinds,
  signedAmount,
} from "@/lib/portfolio/txn-import";

// One submitted transaction. `amount` is a POSITIVE magnitude — the server
// applies the sign from `kind` (see signedAmount), so a client can never send a
// sign that disagrees with the kind. This is a reject-gate, not a coercer: a
// row that violates the schema (bad kind, missing/negative amount on a cash
// event) is rejected, never silently fixed.
export const txnInput = z
  .object({
    // Anchored: a full datetime ("…T00:00:00+07:00") must be rejected, not
    // prefix-matched — a stored datetime breaks every date-only fold downstream.
    tradeDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "tradeDate must be ISO (YYYY-MM-DD)"),
    // The unified ledger accepts trade deltas AND position anchors
    // (opening = Starting balance, snapshot = Restatement) — see ADR 0004.
    kind: z.enum(LEDGER_KINDS),
    ticker: z.string().trim().min(1).max(64),
    englishName: z.string().trim().max(200).optional(),
    units: z.number().finite().nonnegative().nullish(),
    pricePerUnit: z.number().finite().nonnegative().nullish(),
    // The asset's current/market price per unit (a Balance's "current price").
    // Trades derive their own from the execution price, so this is optional.
    marketPrice: z.number().finite().nonnegative().nullish(),
    // A Balance's stated current ฿ VALUE, when the source shows value not units
    // (the Thai-app case). Units are DERIVED from value ÷ NAV(tradeDate) here —
    // never required as input. Ignored once `units` is given.
    value: z.number().finite().nonnegative().nullish(),
    // "No money moved" override on a Set balance (cash_balance) — see settlement-cash.ts.
    reconcile: z.boolean().nullish(),
    amount: z.number().finite().nonnegative(),
    fee: z.number().finite().nonnegative().nullish(),
    // Omitted → "cash" for a cash event (deposit / withdraw / cash_balance), else
    // "market". Resolved in recordTransactions, so an omission is told apart from
    // an explicit (wrong) source.
    quoteSource: z.string().trim().min(1).max(40).optional(),
    tradeCurrency: z
      .string()
      .trim()
      .min(1)
      .max(8)
      .transform((c) => c.toUpperCase())
      .default("THB"),
    // Trade-date rate, native → THB. Omitted → 1, which only a THB row may rely on:
    // a foreign cash row must state it (see the refinements below).
    fxToThb: z.number().finite().positive().optional(),
    // Raw native figures the user typed (non-THB rows), kept verbatim as
    // provenance. The THB money columns above stay authoritative; these are
    // never derived from or folded — display/audit only.
    nativeInputs: nativeInputsSchema.nullish(),
    note: z.string().trim().max(500).optional(),
    source: z.string().trim().max(120).optional(),
  })
  // A cash-moving trade must carry the money fact: a positive ฿ `amount`, OR a unit
  // count (a units-only trade — its amount derives from units × NAV(date) at the fold,
  // the symmetric twin of an amount-only trade deriving units). Splits and the
  // position anchors (opening/snapshot) carry no cash, so their amount is zero.
  .refine(
    (r) =>
      r.kind === "split" ||
      isAnchorKind(r.kind) ||
      r.amount > 0 ||
      (r.units != null && r.units > 0),
    { message: "a trade needs a ฿ amount or a unit count", path: ["amount"] },
  )
  // A cash event records a cash ACCOUNT, never a security: one routed to a market
  // source would be priced as whatever symbol shares the account's name.
  .refine((r) => !isCashKind(r.kind) || r.quoteSource == null || r.quoteSource === "cash", {
    message:
      'deposit, withdraw and cash_balance record a cash account: quoteSource must be "cash" (or omitted)',
    path: ["quoteSource"],
  })
  // A foreign cash account's money fact is its NATIVE balance or amount (`units`)
  // at the trade-date rate: without either, the fold would read baht as dollars.
  .refine((r) => !isCashKind(r.kind) || r.tradeCurrency === "THB" || r.fxToThb != null, {
    message: "a non-THB cash event needs fxToThb, the trade-date rate (1 unit in THB)",
    path: ["fxToThb"],
  })
  // A zero balance (closing the account) carries no figure, so it needs no units.
  .refine(
    (r) =>
      !isCashKind(r.kind) ||
      r.tradeCurrency === "THB" ||
      r.units != null ||
      !((r.value ?? 0) > 0 || r.amount > 0),
    {
      message: "a non-THB cash event needs units, the amount in the account's own currency",
      path: ["units"],
    },
  );

export const postBody = z.object({
  bucketId: z.string().trim().min(1),
  transactions: z.array(txnInput).min(1).max(2000),
});

export type TransactionInput = z.infer<typeof txnInput>;

/**
 * Build and insert the ledger rows for `transactions` into `bucketId`, as one
 * import batch. Applies anchor promotion, the catalog's ticker case and quote
 * source, and the kind's sign; stores only the facts given (ADR 0004).
 */
export function recordTransactions(
  bucketId: string,
  transactions: TransactionInput[],
): { inserted: Transaction[]; importBatchId: string } {
  // Auto-promote anchors (ADR 0004): the FIRST anchor for a fund is its
  // Starting balance (opening); any LATER anchor — a quarterly re-paste of
  // current holdings — becomes a Restatement (snapshot), which re-bases units
  // WITHOUT re-counting the money as a new contribution. So a user who just
  // re-pastes their portfolio every few months gets correct invested/return.
  const alreadyAnchored = listTransactionsByBucket(bucketId)
    .filter((t) => isAnchorKind(t.kind))
    .map((t) => t.ticker);
  const kinds = promoteAnchorKinds(alreadyAnchored, transactions);
  const tickers = transactions.map((t) => t.ticker);
  const catalogSources = catalogQuoteSource(tickers);
  // Store the catalog's official ticker case; a custom asset / cash name keeps the
  // typed case. Comparisons elsewhere are case-folded via tickerKey regardless.
  const canon = canonicalTickerMap(tickers);

  // FACTS-ONLY LEDGER (ADR 0004). The route does NO derivation — it stores only the
  // money facts the user gave: a read `units`, a Balance's ฿ `value`, or a trade's ฿
  // `amount`. The missing unit count (a value-only Balance, or an amount-only trade)
  // is derived from value/amount ÷ NAV(tradeDate) at the projection fold
  // (lib/db/queries/resolve-derived-units.ts), so it self-corrects when that date's
  // NAV lands or is corrected — no estimate is ever frozen here.
  const importBatchId = randomUUID();
  const rows: TransactionInsert[] = transactions.map((t, i) => {
    const kind = kinds[i];
    const anchor = isAnchorKind(kind);
    // A cash event is always a cash account, named as the user typed it: a
    // catalog fund or listed symbol that shares its name never re-routes or
    // re-cases it into a security.
    const cash = isCashKind(kind);
    const ticker = cash ? t.ticker.trim() : (canon.get(tickerKey(t.ticker)) ?? t.ticker.trim());
    const catalogSource = catalogSources.get(tickerKey(ticker));
    const quoteSource = cash
      ? "cash"
      : catalogSource === "thai_mutual_fund"
        ? catalogSource
        : (t.quoteSource ?? "market");
    return {
      bucketId,
      ticker,
      englishName: t.englishName ?? null,
      quoteSource,
      kind,
      tradeDate: t.tradeDate,
      // A read unit count is a fact; a value-only Balance / amount-only trade leaves
      // it NULL for the fold to derive.
      units: t.units ?? null,
      // The stated current value — the fact for a value-only Balance; NULL otherwise.
      value: anchor ? (t.value ?? null) : null,
      // "No money moved" override — only on a Set balance (cash_balance).
      reconcile: isCashAnchorKind(kind) ? (t.reconcile ?? false) : null,
      pricePerUnit: t.pricePerUnit ?? null,
      // A Balance's user-entered current price; a trade's execution price (if given)
      // doubles as its market point. Never a value derived from units here.
      marketPrice: t.marketPrice ?? (anchor ? null : (t.pricePerUnit ?? null)),
      // Authoritative sign applied here from the (possibly promoted) kind.
      amount: signedAmount(kind, t.amount),
      fee: t.fee ?? null,
      tradeCurrency: t.tradeCurrency,
      fxToThb: t.fxToThb ?? 1,
      // The verbatim native figures — kept only for a non-THB row (a THB row's
      // stored columns already ARE the native fact).
      nativeInputs: t.tradeCurrency === "THB" ? null : (t.nativeInputs ?? null),
      note: t.note ?? null,
      source: t.source ?? null,
      importBatchId,
    };
  });
  return { inserted: insertTransactions(rows), importBatchId };
}

const CURRENCY_CODES = new Set(Intl.supportedValuesOf("currency"));

/**
 * Plain-language warnings for rows that saved but read like a cash/symbol mix-up:
 * a cash account named like a listed fund or security (it stays cash, but the name
 * invites confusion), or a non-cash row whose ticker is a currency code (likely a
 * cash balance recorded as a security). Never blocks a write.
 */
export function cashTickerWarnings(transactions: TransactionInput[]): string[] {
  const listed = catalogQuoteSource(
    transactions
      .filter((t) => isCashKind(t.kind) || CURRENCY_CODES.has(t.ticker.trim().toUpperCase()))
      .map((t) => t.ticker),
  );
  const out = new Set<string>();
  for (const t of transactions) {
    const ticker = t.ticker.trim();
    if (isCashKind(t.kind)) {
      const source = listed.get(ticker.toUpperCase());
      if (source === "thai_mutual_fund" || source === "market") {
        out.add(
          `"${ticker}" was recorded as a cash account, but it is also the symbol of a listed ${source === "market" ? "security" : "fund"}. Name a cash account after the account (for example "Broker USD account"), not a symbol.`,
        );
      }
    } else if (
      (t.quoteSource ?? "market") !== "cash" &&
      CURRENCY_CODES.has(ticker.toUpperCase()) &&
      // A listed security whose symbol is also a currency code (AMD, ALL) is real.
      (listed.get(ticker.toUpperCase()) ?? "manual") === "manual"
    ) {
      out.add(
        `"${ticker}" was recorded as a ${t.kind} of a security, but it is also a currency code. If it is cash, delete it and record a cash_balance (or deposit) with the account's name as ticker.`,
      );
    }
  }
  return [...out];
}
