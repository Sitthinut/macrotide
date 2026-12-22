// The whole of a scope as one list that adds up: what counts toward the target, then each
// thing left out of it, by name. Pure and DB-free; `holdingParts` decides what is what.

import type { Holding } from "@/lib/static/types";
import { holdingParts, targetScope } from "./target-scope";

type SplitHolding = Pick<
  Holding,
  "ticker" | "name" | "value" | "quoteSource" | "bucketId" | "noTargetBy" | "reservedValue"
>;

export interface SplitLine {
  key: string;
  name: string;
  /** Whole baht; the lines add up to the total exactly. */
  value: number;
  /** Tenths of a percent; the lines add up to 100 exactly. */
  pct: number;
}

export interface TargetSplit {
  counted: SplitLine;
  /** Largest first: a no-target portfolio is one line, whatever it holds. */
  noTarget: SplitLine[];
  reserved: SplitLine[];
  total: number;
}

/**
 * Round `values` to whole units that still add up to their rounded sum, giving the
 * leftover units to the largest remainders. Rounding each alone would leave a list
 * that is off by one from its own total.
 */
function roundToSum(values: readonly number[]): number[] {
  const out = values.map(Math.floor);
  let left = Math.round(values.reduce((s, v) => s + v, 0)) - out.reduce((s, v) => s + v, 0);
  const order = values
    .map((v, i) => [v - Math.floor(v), i] as const)
    .sort((a, b) => b[0] - a[0] || a[1] - b[1]);
  for (const [, i] of order) {
    if (left <= 0) break;
    out[i] += 1;
    left -= 1;
  }
  return out;
}

/**
 * Split `totalValue` for the drift card, or null when nothing is left out (the card then
 * has nothing to explain). Lines that name the same thing are one line: a holding
 * marked in two portfolios, or two accounts reserved under one label.
 */
export function targetSplit(
  holdings: readonly SplitHolding[],
  totalValue: number,
  names: {
    portfolio: (bucketId: string | undefined) => string;
    /** The label of a reserved account, or null to name the account itself. */
    reserved: (h: SplitHolding) => string | null | undefined;
  },
): TargetSplit | null {
  const noTarget = new Map<string, { name: string; value: number }>();
  const reserved = new Map<string, { name: string; value: number }>();
  const add = (to: typeof noTarget, key: string, name: string, value: number) => {
    const line = to.get(key);
    if (line) line.value += value;
    else to.set(key, { name, value });
  };
  for (const h of holdings) {
    const parts = holdingParts(h);
    const own = h.quoteSource === "cash" ? h.name || h.ticker : h.ticker;
    if (h.noTargetBy === "portfolio")
      add(noTarget, `portfolio:${h.bucketId}`, names.portfolio(h.bucketId), parts.noTarget);
    else if (h.noTargetBy) add(noTarget, `holding:${own.toUpperCase()}`, own, parts.noTarget);
    else if (parts.reserved > 0) {
      const name = names.reserved(h)?.trim() || own;
      add(reserved, name.toUpperCase(), name, parts.reserved);
    }
  }
  if (noTarget.size + reserved.size === 0) return null;

  const largestFirst = (m: typeof noTarget) =>
    [...m].map(([key, l]) => ({ key, ...l })).sort((a, b) => b.value - a.value);
  const lines = [
    {
      key: "counted",
      name: "Counts toward target",
      value: targetScope(holdings, totalValue).countedValue,
    },
    ...largestFirst(noTarget),
    ...largestFirst(reserved),
  ];
  const baht = roundToSum(lines.map((l) => l.value));
  const tenths = roundToSum(lines.map((l) => (totalValue > 0 ? (l.value / totalValue) * 1000 : 0)));
  const rounded = lines.map((l, i) => ({ ...l, value: baht[i], pct: tenths[i] / 10 }));
  return {
    counted: rounded[0],
    noTarget: rounded.slice(1, 1 + noTarget.size),
    reserved: rounded.slice(1 + noTarget.size),
    total: baht.reduce((s, v) => s + v, 0),
  };
}

/** Show this many lines of a kind before folding the rest into one. */
export const SPLIT_LINES = 3;

/** The lines to show, and the rest as one sum. Never folds a single line. */
export function foldLines(lines: readonly SplitLine[]): {
  shown: readonly SplitLine[];
  rest: { count: number; value: number; pct: number } | null;
} {
  if (lines.length <= SPLIT_LINES + 1) return { shown: lines, rest: null };
  const more = lines.slice(SPLIT_LINES);
  return {
    shown: lines.slice(0, SPLIT_LINES),
    rest: {
      count: more.length,
      value: more.reduce((s, l) => s + l.value, 0),
      pct: Math.round(more.reduce((s, l) => s + l.pct, 0) * 10) / 10,
    },
  };
}
