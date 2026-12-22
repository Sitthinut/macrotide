"use client";

// The notice for an entry under a shared code (a closed fund's code taken by a live
// one): which fund it saves to and why, with a compact choice to change it. It stays
// put while the choice changes; only its sentence does. The Record sheet and the Advisor's
// holding card show it; the rule is lib/portfolio/reused-code.ts, the same one the
// server applies when it saves.

import { useEffect, useMemo, useState } from "react";
import { Icon } from "@/components/Icon";
import { SegmentedControl } from "@/components/ui/SegmentedControl";
import { StatusCallout } from "@/components/ui/StatusCallout";
import { useResource } from "@/lib/fetchers/swr";
import { tickerKey } from "@/lib/market/sources";
import { type CodeFunds, type FundChoice, fundPickLine } from "@/lib/portfolio/reused-code";

/**
 * The funds under each of `tickers` that more than one fund has used, keyed by
 * {@link tickerKey}, for portfolio `bucketId` (with no portfolio, the fund it holds a
 * code as is unknown). Waits for typing to settle before asking; empty until then,
 * or when no code is shared. `pending` is true until the answer for the current
 * codes is in, so a save can wait for it.
 */
export function useCodeFunds(
  bucketId: string | null | undefined,
  tickers: readonly string[],
): { codes: Map<string, CodeFunds>; pending: boolean } {
  const wanted = useMemo(
    () => [...new Set(tickers.map(tickerKey).filter(Boolean))].sort().join(","),
    [tickers],
  );
  const [settled, setSettled] = useState(wanted);
  useEffect(() => {
    const t = setTimeout(() => setSettled(wanted), 300);
    return () => clearTimeout(t);
  }, [wanted]);
  const { data, isLoading } = useResource<{ codes: CodeFunds[] }>(
    settled
      ? `/api/fund-classes/under-code?tickers=${encodeURIComponent(settled)}${
          bucketId ? `&bucket=${encodeURIComponent(bucketId)}` : ""
        }`
      : null,
  );
  const codes = useMemo(
    () => new Map((data?.codes ?? []).map((c) => [tickerKey(c.ticker), c])),
    [data],
  );
  return { codes, pending: wanted !== settled || isLoading };
}

export function FundChoiceField({
  ticker,
  choice,
  onPick,
  onPickClass,
}: {
  ticker: string;
  choice: FundChoice;
  /** The operator chose this fund. */
  onPick: (projId: string) => void;
  /** The operator chose this class code of a fund held only under its classes. */
  onPickClass: (ticker: string) => void;
}) {
  const { options, selected, callout, action } = choice;
  const classes = options.find((o) => o.projId === selected)?.classes ?? [];
  if (!callout) return null;
  return (
    <div className="fund-choice">
      {callout ? (
        <StatusCallout title={callout.title} body={callout.body} live>
          {action ? (
            // biome-ignore lint/a11y/useSemanticElements: a <fieldset> brings its own border, padding and min-content width, which break the compact .rec-segment row.
            <div
              className="rec-segment rec-segment--compact"
              role="group"
              aria-label={`Fund for ${ticker}`}
            >
              <button
                type="button"
                aria-pressed={action.done}
                data-active={action.done}
                onClick={() => onPick(action.value)}
              >
                {action.label}
              </button>
            </div>
          ) : null}
          {options.some((o) => o.projId !== selected) ? (
            <SegmentedControl
              className="rec-segment rec-segment--compact"
              label={`Fund for ${ticker}`}
              options={options.map((o) => ({ value: o.projId, label: o.label }))}
              selected={selected}
              onSelect={onPick}
            />
          ) : null}
          {classes.length > 3 ? (
            <select
              className="sheet-input"
              aria-label="Class of the live fund"
              value=""
              onChange={(e) => e.target.value && onPickClass(e.target.value)}
            >
              <option value="">Choose a class</option>
              {classes.map((c) => (
                <option key={c} value={c}>
                  {c}
                </option>
              ))}
            </select>
          ) : classes.length > 0 ? (
            // Choosing a class changes the entry's code, so these act at once: plain
            // buttons, not a second radio group the arrow keys would commit from.
            // biome-ignore lint/a11y/useSemanticElements: a <fieldset> brings its own border, padding and min-content width, which break the compact .rec-segment row.
            <div
              className="rec-segment rec-segment--compact"
              role="group"
              aria-label="Class of the live fund"
            >
              {classes.map((c) => (
                <button key={c} type="button" onClick={() => onPickClass(c)}>
                  {c}
                </button>
              ))}
            </div>
          ) : null}
        </StatusCallout>
      ) : null}
    </div>
  );
}

/**
 * "● 1 entry needs its fund picked · Pick fund ›": one line above a position's
 * entries; the link opens the first entry to settle.
 */
export function FundPickLine({ count, onPick }: { count: number; onPick: () => void }) {
  return (
    <div className="fund-pick-line">
      <span className="status-dot" aria-hidden="true" />
      <span>{fundPickLine(count)}</span>
      <span aria-hidden="true">·</span>
      <button type="button" className="link-btn fund-pick-line__action" onClick={onPick}>
        Pick fund
        <Icon name="chevron-right" size={12} />
      </button>
    </div>
  );
}
