"use client";

// SymbolCombobox — the fund/ticker autocomplete, composed from the shared
// Combobox. The user's own holdings surface first, then live priceable SHARE
// CLASSES from the central catalog (GET /api/fund-classes, ≥2 chars), each tagged
// "· YOURS" / "· ACC" / "· DIV" so sibling classes are distinguishable. There is NO
// static seed: the catalog is the single authority for what exists and how it's
// priced. The in-input price-source badge (Fund ⇄ Custom) rides along.

import { useEffect, useMemo, useState } from "react";
import { Combobox } from "@/components/ui/Combobox";
import { filterKnownTickers, type TickerSuggestion } from "@/lib/data/known-holdings";
import type { ShareClassListItem } from "@/lib/db/queries/funds";
import type { ListedOn } from "@/lib/db/queries/listed-codes";
import type { SetSuggestion } from "@/lib/db/queries/set-securities";
import type { UsSecurity } from "@/lib/db/queries/us-securities";
import { isSetCode } from "@/lib/fetchers/quote-source";
import { useResource } from "@/lib/fetchers/swr";
import { isSetTicker, setCodeOf } from "@/lib/market/set-symbols";
import type { QuoteSource } from "@/lib/market/sources";
import { findIndexNames } from "@/lib/market/tracked-index";
import { cleanUsSecurityName } from "@/lib/market/us-security-name";
import { symbolCode } from "@/lib/portfolio/symbol-label";

// Short labels for the in-input price-source badge — the asset class, not the
// provider. "Fund" reads clearer than "TH" for a Thai mutual fund. `market` covers
// both US stocks and ETFs, so its badge resolves to "Stock"/"ETF" from the matched
// security (below); "US" is the fallback before that resolves.
const TYPE_BADGE_CODES: Record<QuoteSource, string> = {
  thai_mutual_fund: "Fund",
  market: "US",
  manual: "Custom",
  cash: "Cash",
};

// One dropdown row — a holdings suggestion, a live Thai catalog class, or a US
// stock/ETF. `distributionPolicy` is Thai-only (Acc/Div tag); `securityType` US-only.
interface SymbolSuggestion {
  ticker: string;
  name: string;
  quoteSource: QuoteSource;
  fromHoldings?: boolean;
  distributionPolicy?: string | null;
  securityType?: "stock" | "etf" | "reit" | "dr";
  /** The catalog the row came from; absent for the user's own holdings. */
  listedOn?: ListedOn;
  /** An index rather than something to hold: `ticker` is its name. */
  index?: boolean;
}

export interface SymbolPick {
  ticker: string;
  name?: string;
  quoteSource: QuoteSource;
  /** Which security was picked, for a code that more than one uses. */
  listedOn?: ListedOn;
}

export interface SymbolComboboxProps {
  value: string;
  /** Explicit per-row source (a user toggle); when set, the badge reads "overridden". */
  quoteSource?: QuoteSource;
  /** Marks `quoteSource` as a deliberate choice (badge highlight) vs. an inference. */
  sourceLocked?: boolean;
  /** Local suggestion pool — the user's own holdings (live catalog merged in below). */
  pool: TickerSuggestion[];
  onChange: (ticker: string) => void;
  onPick: (s: SymbolPick) => void;
  /** Flip the price source (Thai fund ⇄ Stock / ETF). Without it the badge only
   *  shows the type: for a symbol whose price source doesn't apply. */
  onToggleSource?: () => void;
  openUp?: boolean;
  /** Also suggests indexes, and hands a picked one here by name. */
  onPickIndex?: (name: string) => void;
  onEnter?: () => void;
  label?: string;
  placeholder?: string;
}

export function SymbolCombobox({
  value,
  quoteSource,
  sourceLocked,
  pool,
  onChange,
  onPick,
  onToggleSource,
  openUp,
  onPickIndex,
  onEnter,
  label = "Symbol",
  placeholder = "Symbol",
}: SymbolComboboxProps) {
  const withIndexes = onPickIndex != null;
  // Debounce the query so the filter + catalog fetch don't refire on every key.
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setDebounced(value), 120);
    return () => clearTimeout(t);
  }, [value]);
  const query = symbolCode(debounced.trim());

  const local = useMemo(() => (query ? filterKnownTickers(pool, query) : []), [pool, query]);

  // Live catalog autocomplete — real priceable share classes, ≥2 chars only.
  const { data: catalog } = useResource<{ items: ShareClassListItem[]; total: number }>(
    query.length >= 2 ? `/api/fund-classes?query=${encodeURIComponent(query)}&limit=8` : null,
  );

  // US stocks & ETFs — so a US ticker (AAPL, QQQ, GOOG) is discoverable in the same
  // dropdown, priced through the market chain rather than falling through to custom.
  const { data: usCatalog } = useResource<{ items: UsSecurity[]; total: number }>(
    query.length >= 2 ? `/api/us-securities?query=${encodeURIComponent(query)}&limit=6` : null,
  );

  // Stocks listed in Thailand, found by plain code (PTT) and held as PTT.BK.
  const { data: setCatalog } = useResource<{ items: SetSuggestion[] }>(
    query.length >= 2 ? `/api/set-securities?query=${encodeURIComponent(query)}` : null,
  );

  // Merge local + catalog, deduped by ticker (local wins so the "YOURS" tag holds).
  const items = useMemo<SymbolSuggestion[]>(() => {
    const seen = new Set<string>();
    const out: SymbolSuggestion[] = [];
    for (const s of local) {
      const key = s.ticker.trim().toUpperCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        ticker: s.ticker,
        name: s.name,
        quoteSource: s.quote_source,
        fromHoldings: s.fromHoldings,
      });
    }
    for (const c of catalog?.items ?? []) {
      const key = c.ticker.trim().toUpperCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        ticker: c.ticker,
        name: c.englishName ?? c.thaiName ?? c.abbrName ?? c.ticker,
        quoteSource: "thai_mutual_fund",
        distributionPolicy: c.distributionPolicy,
        listedOn: "fund",
      });
    }
    for (const u of usCatalog?.items ?? []) {
      const key = u.symbol.trim().toUpperCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        ticker: u.symbol,
        name: cleanUsSecurityName(u.name),
        quoteSource: "market",
        securityType: u.securityType,
        listedOn: "US",
      });
    }
    for (const s of setCatalog?.items ?? []) {
      if (seen.has(s.ticker)) continue;
      seen.add(s.ticker);
      out.push({
        ticker: s.ticker,
        name: s.name,
        quoteSource: "market",
        securityType: s.securityType,
        listedOn: "SET",
      });
    }
    // Everything spelled exactly as typed comes first, so a code that more than one
    // security uses shows them together.
    const typed = setCodeOf(query);
    const rank = (s: SymbolSuggestion) =>
      s.fromHoldings ? 0 : setCodeOf(s.ticker) === typed ? 1 : 2;
    out.sort((a, b) => rank(a) - rank(b));
    if (!withIndexes) return out;
    const indexes = findIndexNames(debounced).map(
      (name): SymbolSuggestion => ({
        ticker: name,
        name: "Any fund that tracks this index",
        quoteSource: "market",
        index: true,
      }),
    );
    const own = out.filter((s) => rank(s) === 0).length;
    return [...out.slice(0, own), ...indexes, ...out.slice(own)];
  }, [local, catalog, usCatalog, setCatalog, query, debounced, withIndexes]);

  // Unknown until the catalog resolver confirms it — custom by default, no shape guess.
  const effective = quoteSource ?? "manual";
  const hasTicker = value.trim().length > 0;
  // A `market` badge resolves to the actual type (Stock/ETF) of the matched US
  // security; "US" until the lookup lands.
  const usType = useMemo(() => {
    const v = value.trim().toUpperCase();
    return (usCatalog?.items ?? []).find((u) => u.symbol.toUpperCase() === v)?.securityType;
  }, [usCatalog, value]);
  const badgeCode =
    effective === "market"
      ? isSetTicker(value) || isSetCode(value)
        ? "Thai"
        : usType === "etf"
          ? "ETF"
          : usType === "stock"
            ? "Stock"
            : TYPE_BADGE_CODES.market
      : TYPE_BADGE_CODES[effective];

  return (
    <Combobox<SymbolSuggestion>
      value={symbolCode(value)}
      onChange={onChange}
      onPick={(s) =>
        s.index
          ? onPickIndex?.(s.ticker)
          : onPick({
              ticker: s.ticker,
              name: s.name,
              quoteSource: s.quoteSource,
              listedOn: s.listedOn,
            })
      }
      onEnter={onEnter}
      items={items}
      getKey={(s) => `${s.index ? "index" : s.quoteSource}:${s.ticker}`}
      label={label}
      placeholder={placeholder}
      openUp={openUp}
      trailing={
        hasTicker && !withIndexes ? (
          <>
            <span className="field-fade" aria-hidden="true" />
            {onToggleSource ? (
              <button
                type="button"
                className="type-badge"
                data-overridden={Boolean(sourceLocked)}
                title="Price source — tap to switch (Thai fund ⇄ Stock / ETF)"
                // Keep the input focused so the dropdown doesn't close on the tap.
                onMouseDown={(e) => e.preventDefault()}
                onClick={onToggleSource}
              >
                {badgeCode}
              </button>
            ) : (
              <span className="type-badge" data-readonly="true" title="Type">
                {badgeCode}
              </span>
            )}
          </>
        ) : undefined
      }
      renderItem={(s) => (
        <>
          <div className="combobox__option-ticker">
            {s.index ? s.ticker : symbolCode(s.ticker)}
            {s.index && (
              <span className="combobox__option-tag" data-tone="accent">
                · INDEX
              </span>
            )}
            {s.fromHoldings && (
              <span className="combobox__option-tag" data-tone="muted">
                · YOURS
              </span>
            )}
            {s.distributionPolicy === "accumulating" && (
              <span className="combobox__option-tag" data-tone="accent">
                · ACC
              </span>
            )}
            {s.distributionPolicy === "dividend" && (
              <span className="combobox__option-tag" data-tone="accent">
                · DIV
              </span>
            )}
            {!s.index &&
              s.quoteSource === "market" &&
              (s.securityType || isSetTicker(s.ticker)) && (
                <span
                  className="combobox__option-tag"
                  data-tone={s.securityType === "etf" ? "accent" : "muted"}
                >
                  · {isSetTicker(s.ticker) ? "THAI" : "US"}{" "}
                  {s.securityType === "reit"
                    ? "REIT"
                    : s.securityType === "dr"
                      ? "RECEIPT"
                      : s.securityType === "etf"
                        ? "ETF"
                        : "STOCK"}
                </span>
              )}
          </div>
          <div className="combobox__option-name">{s.name}</div>
        </>
      )}
    />
  );
}
