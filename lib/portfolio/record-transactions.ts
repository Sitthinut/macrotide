import "server-only";
// Recording ledger events from a list of submitted transactions: the shared
// write path behind POST /api/transactions and the MCP `record_transactions`
// tool. Validation (the input schema) and row building live here so both
// callers store exactly the same facts. Runs in the caller's DB context;
// callers check that the bucket belongs to the user first.
import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  FundChoiceError,
  type FundLink,
  fundChoices,
  pickKey,
  withFundLinks,
} from "@/lib/db/queries/fund-links";
import { type CatalogSymbol, canonicalTickerMap, catalogQuoteSource } from "@/lib/db/queries/funds";
import { heldLedgerCodes, type LedgerCode } from "@/lib/db/queries/holdings";
import { LISTED_ON, type ListedAs, resolveListings } from "@/lib/db/queries/listed-codes";
import {
  insertTransactions,
  listTransactionsByBucket,
  type Transaction,
  type TransactionInsert,
} from "@/lib/db/queries/transactions";
import { fxRatesOn } from "@/lib/market/fx";
import { FRANKFURTER_CURRENCIES } from "@/lib/market/providers/frankfurter";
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
// The row schema minus one rule: a foreign cash event's trade-date rate. The
// connector accepts rows without it and fills the day's rate in before recording
// (fillTradeDateRates); every other caller validates with `txnInput`.
export const txnInputRateOptional = z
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
    // The fund to link to when more than one fund has used the code (its proj_id):
    // overrides the trade-date rule for a holding not bound yet. Never stored on the row.
    fundProjId: z.string().trim().min(1).max(64).optional(),
    // Which security a code means when more than one uses it (TOP is a Thai and a US
    // stock). Never stored on the row: a SET stock is told apart by its .BK ticker.
    listedOn: z
      .enum(LISTED_ON)
      .optional()
      .describe(
        "Only for a code more than one security uses: SET (the Thai stock), US, or fund (the Thai fund).",
      ),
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

/** A foreign cash event with no trade-date rate: recording it would read baht as its currency. */
export function lacksTradeDateRate(r: {
  kind: string;
  tradeCurrency: string;
  fxToThb?: number | null;
}): boolean {
  return isCashKind(r.kind) && r.tradeCurrency !== "THB" && r.fxToThb == null;
}

export const txnInput = txnInputRateOptional.refine((r) => !lacksTradeDateRate(r), {
  message: "a non-THB cash event needs fxToThb, the trade-date rate (1 unit in THB)",
  path: ["fxToThb"],
});

export const postBody = z.object({
  bucketId: z.string().trim().min(1),
  transactions: z.array(txnInput).min(1).max(2000),
});

export type TransactionInput = z.infer<typeof txnInput>;

export type { FundLink };
export { FundChoiceError };

const round2 = (n: number) => Math.round(n * 100) / 100;

/** A row given under a renamed fund's shown code, recorded under its ledger code. */
export interface RecordedUnder {
  ticker: string;
  recordedAs: string;
}

/** Rows after `routeToLedgerCodes`: which of them moved, and each move once. */
export interface LedgerRouting<T> {
  rows: T[];
  moved: Set<number>;
  recordedUnder: RecordedUnder[];
}

/** A row `recordTransactions` never moves to a held code: a cash event or cash account. */
export const isCashInput = (t: TransactionInput) => isCashKind(t.kind) || t.quoteSource === "cash";

/**
 * Send each security row given under a code the portfolio shows for a renamed fund
 * to the code its ledger holds that fund under (see `heldLedgerCodes`), priced as
 * that position is, so it offsets those units instead of opening a second position.
 * A cash row is never moved, nor one whose own source names a different kind of
 * asset than the held position (a US security under a code a Thai fund shows). Returns the rows, which of them moved, and each move
 * once, for the caller to report.
 */
export function routeToLedgerCodes<T extends { ticker: string; quoteSource?: string | null }>(
  bucketId: string,
  rows: readonly T[],
  isCash: (row: T) => boolean,
): LedgerRouting<T> {
  // Folding the portfolio is the costly part: skip it when nothing could move.
  const codes = rows.some((r) => !isCash(r))
    ? heldLedgerCodes(bucketId)
    : new Map<string, LedgerCode>();
  const moved = new Set<number>();
  const recordedUnder = new Map<string, RecordedUnder>();
  const out = rows.map((r, i) => {
    const code = isCash(r) ? undefined : codes.get(tickerKey(r.ticker));
    if (!code || (r.quoteSource != null && r.quoteSource !== code.quoteSource)) return r;
    moved.add(i);
    const ticker = r.ticker.trim();
    recordedUnder.set(`${tickerKey(ticker)} ${code.ticker}`, { ticker, recordedAs: code.ticker });
    return { ...r, ticker: code.ticker, quoteSource: code.quoteSource };
  });
  return { rows: out, moved, recordedUnder: [...recordedUnder.values()] };
}

/**
 * The checked picks of fund in rows already routed (see {@link fundChoices}). A pick
 * on a row moved to a renamed fund's ledger code is dropped: it named a fund under
 * the code as given, and the row joins the holding that code is held as.
 */
export function fundChoicesFor(
  bucketId: string,
  routed: LedgerRouting<TransactionInput>,
): Map<string, CatalogSymbol> {
  return fundChoices(
    bucketId,
    routed.rows
      .map((r, i) => (routed.moved.has(i) ? { ...r, fundProjId: undefined } : r))
      .filter((r) => !isCashInput(r)),
  );
}

/**
 * Build and insert the ledger rows for `transactions` into `bucketId`, as one
 * import batch. Records a SET stock's plain code under its ticker (`resolveListings`,
 * reported as `listedAs`), then sends a renamed fund's rows to the code its ledger holds it under,
 * then applies anchor promotion, the catalog's ticker case and quote source, and
 * the kind's sign; stores only the facts given (ADR 0004). A caller that already
 * settled the listings and routed these same rows (to check them first) passes that `routing`, and the
 * checked picks of fund (`fundChoicesFor`) as `bindTo`. Throws FundChoiceError for a
 * pick that can't be recorded, before writing anything. Reports the fund each code
 * more than one fund has used is linked to (`linkedTo`).
 */
export function recordTransactions(
  bucketId: string,
  given: TransactionInput[],
  routing?: LedgerRouting<TransactionInput>,
  bindTo?: ReadonlyMap<string, CatalogSymbol>,
): {
  inserted: Transaction[];
  importBatchId: string;
  recordedUnder: RecordedUnder[];
  linkedTo: FundLink[];
  listedAs: ListedAs[];
} {
  const listed = routing
    ? { rows: given, listedAs: [] }
    : resolveListings(bucketId, given, isCashInput);
  // Before anchor promotion, so a Balance re-entered under the fund's new code is a
  // Restatement of the position it already holds, not a second Starting balance.
  const routed = routing ?? routeToLedgerCodes(bucketId, listed.rows, isCashInput);
  const picks = bindTo ?? fundChoicesFor(bucketId, routed);
  const transactions = routed.rows;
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
  // The fund a row's own pick names, checked by `fundChoices` (ADR 0007): stored as
  // a fact on that row, alongside the bind hint the rebuild uses. A row without a
  // pick, a cash row, or a row moved to a renamed fund's ledger code (its pick is
  // dropped) states none.
  const statedFund = (t: TransactionInput, i: number) => {
    const pick =
      !routed.moved.has(i) && !isCashInput(t) && t.fundProjId
        ? picks.get(pickKey(t.ticker, t.fundProjId))
        : undefined;
    return pick && pick.projId === t.fundProjId?.trim()
      ? { fundProjId: pick.projId, fundClassName: pick.className }
      : {};
  };
  const rows: TransactionInsert[] = transactions.map((t, i) => {
    const kind = kinds[i];
    const anchor = isAnchorKind(kind);
    // A cash event is always a cash account, named as the user typed it: a
    // catalog fund or listed symbol that shares its name never re-routes or
    // re-cases it into a security.
    const cash = isCashKind(kind);
    // A row moved to a held ledger code keeps that code and its position's source:
    // the old code may have left the catalog, or now name a different fund.
    const held = routed.moved.has(i);
    const ticker =
      cash || held ? t.ticker.trim() : (canon.get(tickerKey(t.ticker)) ?? t.ticker.trim());
    const catalogSource = catalogSources.get(tickerKey(ticker));
    const quoteSource = cash
      ? "cash"
      : held
        ? (t.quoteSource ?? "market")
        : catalogSource === "thai_mutual_fund" && t.listedOn !== "US"
          ? catalogSource
          : (t.quoteSource ?? "market");
    // A cash account's units ARE its money at the trade-date rate, so a cash row
    // that gave only its units gets its baht figure here: the contribution
    // (`amount`) or the balance (`value`) the return and net-invested read. A row
    // left at 0 would count a deposit as gain and a withdrawal as loss.
    const fx = t.fxToThb ?? 1;
    const cashBaht = cash && (t.units ?? 0) > 0 ? round2((t.units ?? 0) * fx) : null;
    const value =
      anchor && cashBaht != null && !((t.value ?? 0) > 0) ? cashBaht : (t.value ?? null);
    // Only a missing or zero figure is filled: a stated one (the baht actually paid,
    // spread included) is the fact, in either sign, as signedAmount reads it.
    const amount =
      cash && !isCashAnchorKind(kind) && cashBaht != null && !(Math.abs(t.amount ?? 0) > 0)
        ? cashBaht
        : t.amount;
    // The other way round for a baht deposit or withdrawal that gave only its amount:
    // that amount is the account's own money, and the balance is folded from units.
    const units =
      cash &&
      !isCashAnchorKind(kind) &&
      t.tradeCurrency === "THB" &&
      !((t.units ?? 0) > 0) &&
      t.amount > 0
        ? t.amount
        : (t.units ?? null);
    return {
      bucketId,
      ticker,
      englishName: t.englishName ?? null,
      quoteSource,
      kind,
      tradeDate: t.tradeDate,
      // A read unit count is a fact; a value-only Balance / amount-only trade leaves
      // it NULL for the fold to derive.
      units,
      // The stated current value — the fact for a value-only Balance; NULL otherwise.
      value: anchor ? value : null,
      // "No money moved" override — only on a Set balance (cash_balance).
      reconcile: isCashAnchorKind(kind) ? (t.reconcile ?? false) : null,
      pricePerUnit: t.pricePerUnit ?? null,
      // A Balance's user-entered current price; a trade's execution price (if given)
      // doubles as its market point. Never a value derived from units here.
      marketPrice: t.marketPrice ?? (anchor ? null : (t.pricePerUnit ?? null)),
      // Authoritative sign applied here from the (possibly promoted) kind.
      amount: signedAmount(kind, amount),
      fee: t.fee ?? null,
      tradeCurrency: t.tradeCurrency,
      fxToThb: fx,
      // The verbatim native figures — kept only for a non-THB row (a THB row's
      // stored columns already ARE the native fact).
      nativeInputs: t.tradeCurrency === "THB" ? null : (t.nativeInputs ?? null),
      note: t.note ?? null,
      source: t.source ?? null,
      importBatchId,
      ...statedFund(t, i),
    };
  });
  const { result: inserted, linkedTo } = withFundLinks(
    bucketId,
    rows.filter((r) => r.quoteSource !== "cash"),
    picks,
    () => insertTransactions(rows),
  );
  return {
    inserted,
    importBatchId,
    recordedUnder: routed.recordedUnder,
    linkedTo,
    listedAs: listed.listedAs,
  };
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

/** A trade-date rate the connector looked up because the row didn't give one. */
export interface FilledRate {
  currency: string;
  date: string;
  rate: number;
}

/** Most distinct currencies whose rates one call looks up. */
export const MAX_FILLED_CURRENCIES = 3;

/**
 * Fill each non-THB row's missing `fxToThb` with that day's rate, from the same
 * source the web form's rate field uses, so a connected app doesn't have to know
 * the rate (the row's baht figure follows from it when the row is built). One
 * converter build covers every pair, for at most MAX_FILLED_CURRENCIES
 * currencies and only ones Frankfurter publishes (so a currency only the keyed
 * providers might carry is never asked for). Each currency's series is cached
 * for a day, so repeats cost nothing upstream; the provider chain itself still
 * runs in its usual order on a miss. A row whose rate isn't found or isn't looked up is left unchanged,
 * for the caller to refuse. Returns the rows and the rates used, so the caller
 * can say which rate it applied.
 */
export async function fillTradeDateRates(
  transactions: TransactionInput[],
): Promise<{ transactions: TransactionInput[]; filled: FilledRate[] }> {
  const wanted = transactions.filter(
    (t) =>
      t.tradeCurrency !== "THB" && t.fxToThb == null && FRANKFURTER_CURRENCIES.has(t.tradeCurrency),
  );
  const currencies = [...new Set(wanted.map((t) => t.tradeCurrency))].slice(
    0,
    MAX_FILLED_CURRENCIES,
  );
  const pairs = new Map<string, { currency: string; date: string }>();
  for (const t of wanted) {
    if (!currencies.includes(t.tradeCurrency)) continue;
    pairs.set(`${t.tradeCurrency} ${t.tradeDate}`, {
      currency: t.tradeCurrency,
      date: t.tradeDate,
    });
  }
  if (pairs.size === 0) return { transactions, filled: [] };
  const rates = await fxRatesOn([...pairs.values()]);
  const filled: FilledRate[] = [];
  for (const [key, p] of pairs) {
    const rate = rates.get(key);
    if (rate != null) filled.push({ ...p, rate });
  }
  const out = transactions.map((t) => {
    if (t.tradeCurrency === "THB" || t.fxToThb != null) return t;
    const rate = rates.get(`${t.tradeCurrency} ${t.tradeDate}`);
    return rate != null && pairs.has(`${t.tradeCurrency} ${t.tradeDate}`)
      ? { ...t, fxToThb: rate }
      : t;
  });
  return { transactions: out, filled };
}
