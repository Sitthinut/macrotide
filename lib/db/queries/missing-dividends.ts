// The missing-dividends check for the caller's portfolios: every US and SET stock in the
// ledger, held or sold, against the dividends its market data lists. Reads only. The
// arithmetic is in lib/portfolio/missing-dividends.ts.

import "server-only";
import { ensureDividends } from "@/lib/jobs/refresh-dividends";
import { BASE_CURRENCY, inferHoldingCurrency } from "@/lib/market/currency";
import { fxRatesOn } from "@/lib/market/fx";
import { mayFetchMarketData } from "@/lib/market/lookup-limit";
import { isSetTicker, setTickerOf } from "@/lib/market/set-symbols";
import { tickerKey } from "@/lib/market/sources";
import { cleanUsSecurityName } from "@/lib/market/us-security-name";
import {
  checkDividends,
  type DividendCheck,
  exDateOfNote,
  type RecordedDividend,
} from "@/lib/portfolio/missing-dividends";
import { toLedgerTxn } from "@/lib/portfolio/transaction-analytics";
import type { Bucket } from "./buckets";
import { foldableEvents } from "./resolve-derived-units";
import { setFactsByTicker } from "./set-securities";
import { listTransactionsForBuckets, type Transaction } from "./transactions";
import { getDividends, getSplits } from "./us-dividends";
import { currentUsListings } from "./us-securities";

export interface PositionDividend extends DividendCheck {
  portfolio: string;
  bucketId: string;
  /** As the ledger holds it. */
  ticker: string;
  name: string;
  currency: string;
  /** The broker connection that keeps this position, whose sync brings its dividends. */
  syncedFrom: string | null;
}

/** A stock the check couldn't cover, and why. */
export interface UncheckedStock {
  ticker: string;
  portfolio: string;
  reason: string;
}

export interface DividendReport {
  dividends: PositionDividend[];
  unchecked: UncheckedStock[];
  /** When the oldest of the dividend lists used was fetched (ISO), null with none. */
  dataAsOf: string | null;
}

/** Most lists one call may have to fetch; the nightly job keeps the ledger's ones. */
const MAX_FETCHES = 12;

const KNOWN = new Set(["dividend", "reinvest"]);

/** Fetch the dividend lists nobody has yet, and refresh stale ones, within limits. */
async function fillDividends(symbols: readonly string[]): Promise<void> {
  const week = Date.now() - 7 * 86_400_000;
  const wanted = symbols.filter((s) => {
    const at = getDividends(s).fetchedAt;
    return !at || Date.parse(at) < week;
  });
  let setRefused = false;
  for (const symbol of wanted.slice(0, MAX_FETCHES)) {
    const fromYahoo = isSetTicker(symbol);
    if (fromYahoo && setRefused) continue;
    if (!mayFetchMarketData()) return;
    const had = getDividends(symbol).fetchedAt;
    await ensureDividends(symbol);
    // Yahoo refuses by address: one refusal means the other SET stocks fail too. US ones
    // come from elsewhere.
    if (fromYahoo && getDividends(symbol).fetchedAt === had) setRefused = true;
  }
}

/** What a ledger dividend paid in the security's own currency. */
function receivedOf(
  r: Transaction,
  currency: string,
  rates: ReadonlyMap<string, number>,
): number | null {
  const thb = Math.abs(r.amount);
  if (!(thb > 0)) return null;
  if (currency === BASE_CURRENCY) return thb;
  const typed = r.tradeCurrency === currency ? r.nativeInputs?.amount : undefined;
  if (typed) return typed;
  const stated = r.tradeCurrency === currency && r.fxToThb && r.fxToThb !== 1 ? r.fxToThb : null;
  const rate = stated ?? rates.get(`${currency} ${r.tradeDate}`);
  return rate ? thb / rate : null;
}

export async function dividendReport(
  buckets: readonly Bucket[],
  opts: { ticker?: string; today?: string } = {},
): Promise<DividendReport> {
  const today = opts.today ?? new Date().toISOString().slice(0, 10);
  const names = new Map(buckets.map((b) => [b.id, b.name]));
  const want = opts.ticker ? [tickerKey(opts.ticker), setTickerOf(opts.ticker)] : null;
  const rows = listTransactionsForBuckets(buckets.map((b) => b.id)).filter(
    (r) => r.quoteSource === "market" && (!want || want.includes(tickerKey(r.ticker))),
  );
  const positions = new Map<string, { bucketId: string; ticker: string; rows: Transaction[] }>();
  for (const r of rows) {
    const key = `${r.bucketId}\n${tickerKey(r.ticker)}`;
    const p = positions.get(key);
    if (p) p.rows.push(r);
    else positions.set(key, { bucketId: r.bucketId, ticker: r.ticker, rows: [r] });
  }

  // The listing behind each ticker: a SET stock's own, or the US symbol it trades under
  // now (a renamed one's dividends are listed under the new symbol).
  const tickers = [...new Set([...positions.values()].map((p) => tickerKey(p.ticker)))];
  const listed = new Map<string, { symbol: string; name: string }>();
  for (const [t, f] of setFactsByTicker(tickers)) listed.set(t, { symbol: t, name: f.name });
  for (const [t, u] of currentUsListings(tickers.filter((t) => !isSetTicker(t))))
    listed.set(t, { symbol: tickerKey(u.currentSymbol), name: cleanUsSecurityName(u.name) });

  await fillDividends([...new Set([...listed.values()].map((l) => l.symbol))]);
  const foreign = rows.flatMap((r) => {
    const currency = inferHoldingCurrency("market", r.ticker);
    return KNOWN.has(r.kind) && currency !== BASE_CURRENCY ? [{ currency, date: r.tradeDate }] : [];
  });
  const rates = await fxRatesOn(foreign).catch(() => new Map<string, number>());

  const report: DividendReport = { dividends: [], unchecked: [], dataAsOf: null };
  for (const p of positions.values()) {
    const portfolio = names.get(p.bucketId) ?? "";
    const listing = listed.get(tickerKey(p.ticker));
    const skip = (reason: string) => report.unchecked.push({ ticker: p.ticker, portfolio, reason });
    if (!listing) {
      skip("Macrotide has no dividend list for this symbol");
      continue;
    }
    const { dividends, fetchedAt } = getDividends(listing.symbol);
    if (!fetchedAt) {
      skip("its dividend list couldn't be fetched yet; try again later");
      continue;
    }
    if (!report.dataAsOf || fetchedAt < report.dataAsOf) report.dataAsOf = fetchedAt;

    const given = new Map(p.rows.map((r) => [r.id, r.units != null && r.units > 0]));
    const events = foldableEvents(p.rows).map((r) => ({
      ...toLedgerTxn(r),
      unitsGiven: r.kind === "dividend" || r.kind === "fee" || given.get(r.id) === true,
    }));
    const currency = inferHoldingCurrency("market", p.ticker);
    const recorded: RecordedDividend[] = p.rows
      .filter((r) => KNOWN.has(r.kind))
      .map((r) => ({
        id: r.id,
        date: r.tradeDate,
        received: receivedOf(r, currency, rates),
        exDate: exDateOfNote(r.note),
      }));
    const synced = p.rows.find((r) => r.externalId);
    for (const check of checkDividends({
      events,
      dividends: dividends.flatMap((d) =>
        d.cashAmount == null ? [] : [{ ...d, cashAmount: d.cashAmount }],
      ),
      splits: getSplits(listing.symbol),
      recorded,
      today,
    }))
      report.dividends.push({
        ...check,
        portfolio,
        bucketId: p.bucketId,
        ticker: p.ticker,
        name: listing.name,
        currency,
        syncedFrom: synced ? synced.source?.trim() || "a connected broker" : null,
      });
  }
  report.dividends.sort(
    (a, b) => b.exDate.localeCompare(a.exDate) || a.ticker.localeCompare(b.ticker),
  );
  return report;
}

/** The ex-dates, among those these dividend rows name in their notes, that the portfolio's
 * ledger already has a dividend for, or that two of the rows name. */
export function repeatedDividends(
  ledger: readonly Pick<Transaction, "ticker" | "kind" | "note">[],
  rows: readonly { ticker: string; kind: string; note?: string | null }[],
): { ticker: string; exDate: string }[] {
  const keyOf = (r: { ticker: string; kind: string; note?: string | null }) => {
    const exDate = KNOWN.has(r.kind) ? exDateOfNote(r.note) : null;
    return exDate ? { key: `${tickerKey(r.ticker)} ${exDate}`, ticker: r.ticker, exDate } : null;
  };
  const seen = new Set(ledger.flatMap((r) => keyOf(r)?.key ?? []));
  return rows.flatMap((r) => {
    const k = keyOf(r);
    if (!k) return [];
    if (seen.has(k.key)) return [{ ticker: k.ticker, exDate: k.exDate }];
    seen.add(k.key);
    return [];
  });
}
