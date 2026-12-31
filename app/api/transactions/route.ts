import { NextResponse } from "next/server";
import { withDb } from "@/lib/api/with-db";
import { listBuckets } from "@/lib/db/queries/buckets";
import { listEarmarks } from "@/lib/db/queries/earmarks";
import { withFundReads } from "@/lib/db/queries/fund-links";
import { foldableEvents } from "@/lib/db/queries/resolve-derived-units";
import {
  listTransactionsByBucket,
  listTransactionsForBuckets,
  type Transaction,
} from "@/lib/db/queries/transactions";
import { tickerKey } from "@/lib/market/sources";
import { FundChoiceError, postBody, recordTransactions } from "@/lib/portfolio/record-transactions";
import {
  type CashNudge,
  cashBalancesAsOf,
  foldSettlementCash,
} from "@/lib/portfolio/settlement-cash";
import { toLedgerTxn } from "@/lib/portfolio/transaction-analytics";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  const bucket = new URL(req.url).searchParams.get("bucket") ?? undefined;
  return withDb(() => {
    const owned = listBuckets();
    if (bucket) {
      if (!owned.some((b) => b.id === bucket)) return NextResponse.json([]);
      return NextResponse.json(withFundReads(listTransactionsByBucket(bucket)));
    }
    return NextResponse.json(withFundReads(listTransactionsForBuckets(owned.map((b) => b.id))));
  });
}

export async function POST(req: Request) {
  let json: unknown;
  try {
    json = await req.json();
  } catch {
    return NextResponse.json(
      { error: "bad_request", message: "Expected a JSON body." },
      { status: 400 },
    );
  }

  const parsed = postBody.safeParse(json);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "validation_failed", issues: parsed.error.issues },
      { status: 400 },
    );
  }
  const { bucketId, transactions } = parsed.data;

  return withDb(() => {
    // Scope through the bucket: a user can only write to a bucket they own.
    if (!listBuckets().some((b) => b.id === bucketId)) {
      return NextResponse.json({ error: "bucket_not_found" }, { status: 404 });
    }

    let recorded: ReturnType<typeof recordTransactions>;
    try {
      recorded = recordTransactions(bucketId, transactions);
    } catch (e) {
      if (e instanceof FundChoiceError)
        return NextResponse.json({ error: "fund_choice", message: e.message }, { status: 400 });
      throw e;
    }
    const { inserted, importBatchId, recordedUnder, linkedTo, listedAs } = recorded;
    const cashNudges = fundedFromCashNudges(bucketId, inserted);
    return NextResponse.json(
      {
        inserted,
        importBatchId,
        count: inserted.length,
        // Rows given under a renamed fund's current code, saved under its held code.
        ...(recordedUnder.length > 0 ? { recordedUnder } : {}),
        // What each code a SET stock uses was recorded as, and why.
        ...(listedAs.length > 0 ? { listedAs } : {}),
        // The fund each code more than one fund has used is linked to, and why.
        ...(linkedTo.length > 0 ? { linkedTo } : {}),
        ...(cashNudges.length > 0 ? { cashNudges } : {}),
      },
      { status: 201 },
    );
  });
}

// Below this the money is in satang noise, not a real shortfall.
const NUDGE_EPSILON = 0.005;
const NUDGE_CAP = 3;

/**
 * The funded-from-cash nudge (#232). For each just-inserted buy, the part of its cost
 * the in-transit settlement heuristic did NOT already net (a reinvested switch never
 * fires) — paired with the tracked cash accounts that could have covered it at the buy
 * date. Convenience, not correctness: the client offers a one-tap matching withdraw;
 * ignoring it still reconciles at the next Set balance. Reserved accounts are set
 * aside (#149) and not offered; a non-THB account IS offered — the withdraw records in
 * native units at the buy-date FX rate. Each candidate carries its currency.
 */
function fundedFromCashNudges(bucketId: string, inserted: Transaction[]): CashNudge[] {
  const buys = inserted.filter((t) => t.kind === "buy");
  if (buys.length === 0) return [];

  // The bucket ledger including this batch, folded the same way analytics folds it
  // (derived units resolved), so the shortfall matches what the chart will show.
  const all = listTransactionsByBucket(bucketId);
  const ledger = foldableEvents(all).map(toLedgerTxn);
  const today = new Date().toISOString().slice(0, 10);
  const { buyShortfallById } = foldSettlementCash(ledger, today);

  const reserved = new Set(
    listEarmarks()
      .filter((e) => e.bucketId === bucketId && e.role === "reserved" && e.ticker)
      .map((e) => tickerKey(e.ticker as string)),
  );
  // A cash account's native currency (its rows all share one tradeCurrency); a non-THB
  // account is offered now that the withdraw records in native units at the buy-date
  // FX rate, not by storing THB as its units.
  const currencyByKey = new Map<string, string>();
  const candidates = new Map<string, string>(); // tickerKey → display ticker
  for (const r of all) {
    if (r.quoteSource !== "cash") continue;
    const key = tickerKey(r.ticker);
    currencyByKey.set(key, (r.tradeCurrency ?? "THB").toUpperCase() || "THB");
    if (reserved.has(key) || candidates.has(key)) continue;
    candidates.set(key, r.ticker);
  }
  if (candidates.size === 0) return [];

  const nudges: CashNudge[] = [];
  for (const buy of buys) {
    const shortfall = buyShortfallById.get(buy.id) ?? 0;
    if (shortfall <= NUDGE_EPSILON) continue;
    // Case-fold the per-account balances at the buy date onto the candidate keys.
    const balanceByKey = new Map<string, number>();
    for (const [ticker, balance] of cashBalancesAsOf(ledger, buy.tradeDate)) {
      const key = tickerKey(ticker);
      balanceByKey.set(key, (balanceByKey.get(key) ?? 0) + balance);
    }
    const accounts = [...candidates]
      .map(([key, ticker]) => ({
        ticker,
        balance: balanceByKey.get(key) ?? 0,
        currency: currencyByKey.get(key) ?? "THB",
      }))
      .filter((a) => a.balance >= shortfall - NUDGE_EPSILON)
      .sort((a, b) => b.balance - a.balance)
      .slice(0, NUDGE_CAP);
    if (accounts.length === 0) continue;
    nudges.push({ buyTicker: buy.ticker, tradeDate: buy.tradeDate, shortfall, accounts });
    if (nudges.length >= NUDGE_CAP) break;
  }
  return nudges;
}
