"use client";

// The notice for an entry under a shared code (a closed fund's code taken by a live
// one): which fund it saves to and why, with a compact choice to change it. It stays
// put while the choice changes; only its sentence does. The Record sheet and the Advisor's
// holding card show it; the rule is lib/portfolio/reused-code.ts, the same one the
// server applies when it saves.

import { type KeyboardEvent, useEffect, useMemo, useRef, useState } from "react";
import { StatusCallout } from "@/components/ui/StatusCallout";
import { useResource } from "@/lib/fetchers/swr";
import { tickerKey } from "@/lib/market/sources";
import type { CodeFunds, FundChoice } from "@/lib/portfolio/reused-code";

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

/** A `.rec-segment` radio group: arrow keys move the choice, Tab enters at the chosen. */
function SegmentRadios({
  label,
  options,
  selected,
  onSelect,
}: {
  label: string;
  options: { value: string; label: string }[];
  selected: string | null;
  onSelect: (value: string) => void;
}) {
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  const at = options.findIndex((o) => o.value === selected);
  const move = (e: KeyboardEvent, i: number) => {
    const step =
      e.key === "ArrowRight" || e.key === "ArrowDown"
        ? 1
        : e.key === "ArrowLeft" || e.key === "ArrowUp"
          ? -1
          : 0;
    if (!step) return;
    e.preventDefault();
    const next = (i + step + options.length) % options.length;
    onSelect(options[next].value);
    refs.current[next]?.focus();
  };
  return (
    <div className="rec-segment rec-segment--compact" role="radiogroup" aria-label={label}>
      {options.map((o, i) => (
        // biome-ignore lint/a11y/useSemanticElements: the .rec-segment pill is a styled button; a native radio input can't carry the pill's look and states (the WAI-ARIA radio group pattern).
        <button
          key={o.value}
          ref={(el) => {
            refs.current[i] = el;
          }}
          type="button"
          role="radio"
          aria-checked={o.value === selected}
          data-active={o.value === selected}
          tabIndex={i === (at < 0 ? 0 : at) ? 0 : -1}
          onClick={() => onSelect(o.value)}
          onKeyDown={(e) => move(e, i)}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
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
  const { options, selected, heldLine, callout } = choice;
  const classes = options.find((o) => o.projId === selected)?.classes ?? [];
  if (!callout && !heldLine) return null;
  return (
    <div className="fund-choice">
      {callout ? (
        <StatusCallout title={callout.title} body={callout.body} live>
          {options.some((o) => o.projId !== selected) ? (
            <SegmentRadios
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
      ) : heldLine ? (
        <p className="rec-hint">{heldLine}</p>
      ) : null}
    </div>
  );
}
