// How a symbol is written on screen. A stock listed in Thailand is stored as PTT.BK and
// shown as its broker shows it, PTT. About one SET code in eight is also a US ticker
// (TOP is Thai Oil and TOP Financial), so when the user has both, each says which it is.
// Connected apps get the stored ticker, never these labels.
//
// Pure + client-safe: no DB, no network.

import { isSetTicker, setCodeOf } from "@/lib/market/set-symbols";
import { tickerKey } from "@/lib/market/sources";

/** A ticker without the exchange suffix: PTT.BK → PTT. Anything else is unchanged. */
export const symbolCode = (ticker: string): string =>
  isSetTicker(ticker) ? setCodeOf(ticker) : ticker;

interface SymbolRow {
  ticker: string;
  quoteSource?: string | null;
}

export interface SymbolLabels {
  /** The symbol for a sentence, a chart axis or a title: PTT, or TOP (Thai) / TOP (US). */
  label(ticker: string): string;
  /** The holdings-row chip: "Stock", or "Thai stock" / "US stock" when both are held. */
  kind<K extends string | null>(row: SymbolRow, kind: K): K | string;
}

/** Labels for a set of rows: a code is qualified only when two of them share it. */
export function symbolLabels(rows: readonly SymbolRow[]): SymbolLabels {
  const thai = new Set<string>();
  const us = new Set<string>();
  const fund = new Set<string>();
  for (const r of rows) {
    // A cash account or custom asset is the user's own name, not a listed code.
    if (r.quoteSource === "thai_mutual_fund") fund.add(tickerKey(r.ticker));
    else if (r.quoteSource !== "market") continue;
    else if (isSetTicker(r.ticker)) thai.add(setCodeOf(r.ticker));
    else us.add(tickerKey(r.ticker));
  }
  return {
    label(ticker) {
      const code = symbolCode(ticker);
      const key = tickerKey(code);
      if (isSetTicker(ticker)) {
        if (us.has(key)) return `${code} (Thai)`;
        return fund.has(key) ? `${code} (listed)` : code;
      }
      if (!thai.has(key)) return code;
      if (us.has(key)) return `${code} (US)`;
      return fund.has(key) ? `${code} (fund)` : code;
    },
    kind(row, kind) {
      const key = tickerKey(symbolCode(row.ticker));
      if (!kind || row.quoteSource !== "market" || !thai.has(key) || !us.has(key)) return kind;
      const where = isSetTicker(row.ticker) ? "Thai" : "US";
      return `${where} ${kind === "Stock" ? "stock" : kind}`;
    },
  };
}
