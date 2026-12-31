// Yahoo Finance chart provider.
//
// Endpoint: https://query1.finance.yahoo.com/v8/finance/chart/{SYMBOL}
// No API key required. Requires a User-Agent header (Yahoo rejects requests
// without one). Yahoo occasionally 429s — callers should cache.
//
// Three traps in this endpoint, each of which would store a wrong price or dividend:
//   • `range=max` ignores `interval=1d` and answers with monthly or quarterly bars,
//     dated at the period's start and carrying its closing price. A full history is
//     asked for by dates instead, and an answer in any other interval is refused.
//   • Prices and dividends from before a split come back divided by it. A SET stock's
//     are put back to what was quoted and paid that day, since a ledger holds the
//     shares held that day.
//   • One SET dividend is sometimes listed twice, on its ex-date and its record date.
//
// Symbols of interest:
//   ^SET.BK  — Thailand SET index
//   ^GSPC    — S&P 500
//   ^IXIC    — Nasdaq Composite
//   ^N225    — Nikkei 225
//   THB=X    — USD/THB
//   AAPL, PTT.BK, etc.

import type { DividendFetch, StockSplit, UsDividend } from "../corporate-actions";
import { isSetTicker } from "../set-symbols";
import { BROWSER_USER_AGENT } from "../user-agent";
import { isTimeout, PROVIDER_TIMEOUT_MS, providerFetch } from "./http";
import {
  type Provider,
  ProviderError,
  type Quote,
  type SeriesInterval,
  type SeriesPoint,
  type SeriesRange,
} from "./types";

interface YahooChartResponse {
  chart: {
    result?: Array<{
      meta: {
        symbol: string;
        currency: string;
        regularMarketPrice: number;
        chartPreviousClose: number;
        previousClose?: number;
        longName?: string;
        shortName?: string;
        exchangeName?: string;
        dataGranularity?: string;
        regularMarketTime: number;
      };
      events?: {
        dividends?: Record<string, { date: number; amount: number }>;
        splits?: Record<string, { date: number; numerator: number; denominator: number }>;
      };
      timestamp?: number[];
      indicators: {
        quote: Array<{
          close?: Array<number | null>;
        }>;
      };
    }>;
    error?: { code: string; description: string } | null;
  };
}

const BASE_URLS = [
  "https://query2.finance.yahoo.com/v8/finance/chart",
  "https://query1.finance.yahoo.com/v8/finance/chart",
];
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function fetchOnce(
  base: string,
  symbol: string,
  range: SeriesRange,
  interval: SeriesInterval,
): Promise<Response> {
  const url = new URL(`${base}/${encodeURIComponent(symbol)}`);
  if (range === "max") {
    url.searchParams.set("period1", "0");
    url.searchParams.set("period2", String(Math.ceil(Date.now() / 1000)));
  } else {
    url.searchParams.set("range", range);
  }
  url.searchParams.set("interval", interval);
  url.searchParams.set("includePrePost", "false");
  if (isSetTicker(symbol)) url.searchParams.set("events", "div,split");
  return providerFetch(url, {
    headers: {
      "User-Agent": BROWSER_USER_AGENT,
      Accept: "application/json",
      "Accept-Language": "en-US,en;q=0.9",
    },
    cache: "no-store",
  });
}

async function fetchChart(
  symbol: string,
  range: SeriesRange,
  interval: SeriesInterval,
  attempts = 3,
) {
  let lastError: ProviderError | null = null;
  for (let attempt = 0; attempt < attempts; attempt++) {
    for (const base of BASE_URLS) {
      try {
        const res = await fetchOnce(base, symbol, range, interval);
        if (res.status === 429) {
          lastError = new ProviderError(`Yahoo returned 429 for ${symbol}`, "yahoo", 429);
          continue;
        }
        if (!res.ok) {
          throw new ProviderError(
            `Yahoo returned ${res.status} for ${symbol}`,
            "yahoo",
            res.status,
          );
        }
        const json = (await res.json()) as YahooChartResponse;
        if (json.chart.error) {
          throw new ProviderError(
            `${json.chart.error.code}: ${json.chart.error.description}`,
            "yahoo",
          );
        }
        const result = json.chart.result?.[0];
        if (!result) throw new ProviderError(`No chart result for ${symbol}`, "yahoo", 404);
        const got = result.meta.dataGranularity;
        if (got && got !== interval) {
          throw new ProviderError(
            `Yahoo sent ${got} bars for ${symbol}, not ${interval}`,
            "yahoo",
            422,
          );
        }
        if (isSetTicker(symbol) && result.meta.currency !== "THB") {
          throw new ProviderError(
            `Yahoo priced ${symbol} in ${result.meta.currency}, not THB`,
            "yahoo",
            422,
          );
        }
        return result;
      } catch (err) {
        if (isTimeout(err)) {
          throw new ProviderError(
            `Yahoo timed out after ${PROVIDER_TIMEOUT_MS} ms for ${symbol}`,
            "yahoo",
          );
        }
        lastError = err instanceof ProviderError ? err : new ProviderError(String(err), "yahoo");
        if (lastError.status && lastError.status !== 429) throw lastError;
      }
    }
    if (attempt < attempts - 1) {
      await sleep(800 * (attempt + 1) + Math.random() * 400);
    }
  }
  throw lastError ?? new ProviderError(`Failed to fetch ${symbol}`, "yahoo");
}

type YahooResult = NonNullable<YahooChartResponse["chart"]["result"]>[number];

const dayOf = (unixSeconds: number): string =>
  new Date(unixSeconds * 1000).toISOString().slice(0, 10);

function splitsOf(r: YahooResult): StockSplit[] {
  return Object.values(r.events?.splits ?? {})
    .map((s) => ({ exDate: dayOf(s.date), ratio: s.numerator / s.denominator }))
    .filter((s) => Number.isFinite(s.ratio) && s.ratio > 0 && s.ratio !== 1)
    .sort((a, b) => a.exDate.localeCompare(b.exDate));
}

/** What a split-adjusted figure of `date` was multiplied by to reach today's shares. */
const splitFactorAfter = (splits: readonly StockSplit[], date: string): number =>
  splits.reduce((f, s) => (s.exDate > date ? f * s.ratio : f), 1);

const round6 = (n: number): number => Math.round(n * 1e6) / 1e6;

/** The same amount this many days apart is one payment listed twice; no SET company
 * pays the same dividend again within a week. */
const SAME_PAYMENT_DAYS = 7;

function dividendsOf(r: YahooResult): UsDividend[] {
  const splits = splitsOf(r);
  const out: UsDividend[] = [];
  const paid = Object.values(r.events?.dividends ?? {}).sort((a, b) => a.date - b.date);
  for (const d of paid) {
    if (!Number.isFinite(d.amount) || d.amount <= 0) continue;
    const exDate = dayOf(d.date);
    const cashAmount = round6(d.amount * splitFactorAfter(splits, exDate));
    const twin = out.some(
      (p) =>
        p.cashAmount === cashAmount &&
        Date.parse(exDate) - Date.parse(p.exDate) <= SAME_PAYMENT_DAYS * 86_400_000,
    );
    if (twin) continue;
    out.push({ exDate, payableDate: null, recordDate: null, cashAmount, special: false });
  }
  return out.reverse();
}

/**
 * A SET stock's dividends and splits, newest dividend first. The payment date and any
 * tax are not in the feed. Never throws: a refusal reads as not fetched, so the caller
 * keeps what it has.
 */
export async function fetchSetDividends(ticker: string): Promise<DividendFetch> {
  try {
    const r = await fetchChart(ticker, "max", "1d");
    return { fetched: true, dividends: dividendsOf(r), splits: splitsOf(r) };
  } catch {
    return { fetched: false, dividends: [] };
  }
}

/** A SET security's name when Yahoo lists it there; null when it says it doesn't.
 * Throws when Yahoo refuses to answer, which says nothing either way. */
export async function lookUpSetSecurity(ticker: string): Promise<{ name: string } | null> {
  try {
    const { meta } = await fetchChart(ticker, "1mo", "1d", 1);
    return meta.exchangeName === "SET" ? { name: meta.longName ?? meta.shortName ?? ticker } : null;
  } catch (err) {
    if (err instanceof ProviderError && (err.status === 404 || err.status === 422)) return null;
    throw err;
  }
}

function toQuote(r: YahooResult): Quote {
  return {
    ticker: r.meta.symbol,
    name: r.meta.longName ?? r.meta.shortName ?? r.meta.symbol,
    currency: r.meta.currency,
    price: r.meta.regularMarketPrice,
    previousClose: r.meta.previousClose ?? r.meta.chartPreviousClose,
    asOfUnix: r.meta.regularMarketTime,
  };
}

export const yahooProvider: Provider = {
  id: "yahoo",
  matches(source: string, _ticker: string): boolean {
    return source === "market";
  },
  async fetchSeries(
    ticker: string,
    range: SeriesRange,
    interval: SeriesInterval,
  ): Promise<{ quote: Quote; series: SeriesPoint[] }> {
    const r = await fetchChart(ticker, range, interval);
    const timestamps = r.timestamp ?? [];
    const closes = r.indicators.quote[0]?.close ?? [];
    // The SET quotes in satang; the feed's figures carry float noise (38.70000076).
    const asQuoted = isSetTicker(ticker) ? splitsOf(r) : null;
    const series: SeriesPoint[] = [];
    for (let i = 0; i < timestamps.length; i++) {
      const c = closes[i];
      if (c == null) continue;
      const close = asQuoted
        ? Math.round(c * splitFactorAfter(asQuoted, dayOf(timestamps[i])) * 100) / 100
        : c;
      series.push({ t: timestamps[i], close });
    }
    return { quote: toQuote(r), series };
  },
};
