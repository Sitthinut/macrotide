// What counts toward the target: the one rule every drift, rebalancing and "put this
// to work" surface reads. Pure and DB-free.
//
// Two things the user has said take money out of the target:
//   • no target — a portfolio or holding they marked "No target"
//   • reserved  — the set-aside part of a cash account (a `reserved` earmark)
// Both stay in net worth, the class and region mix, look-through and fees.
//
// Money is counted once. "No target" wins, so reserved cash inside a no-target portfolio
// is no-target money only, and the parts always add up to the holding's value.

import type { Holding } from "@/lib/static/types";

/** The fields the split reads. */
type Splittable = Pick<Holding, "value" | "noTargetBy" | "reservedValue">;

/** One holding's value (baht), split by how it relates to the target. */
export interface HoldingParts {
  /** Measured against the target, and the only part a hint may suggest trading. */
  counted: number;
  noTarget: number;
  reserved: number;
}

export function holdingParts(h: Splittable): HoldingParts {
  if (h.noTargetBy) return { counted: 0, noTarget: h.value, reserved: 0 };
  const reserved = Math.min(Math.max(h.reservedValue ?? 0, 0), Math.max(h.value, 0));
  return { counted: h.value - reserved, noTarget: 0, reserved };
}

export interface TargetScope {
  /** What drift divides by: everything not marked "No target" and not reserved. */
  countedValue: number;
  noTargetValue: number;
  reservedValue: number;
  /** Shares of the whole scope, in %. */
  noTargetPct: number;
  reservedPct: number;
  /** Everything here is marked "No target" or is reserved cash, so there is nothing to score. */
  nothingCounts: boolean;
}

/** Under one satang: what float subtraction leaves when everything is set aside. */
export const DUST = 0.005;

export function targetScope(holdings: readonly Splittable[], totalValue: number): TargetScope {
  let noTargetValue = 0;
  let reservedValue = 0;
  for (const h of holdings) {
    const p = holdingParts(h);
    noTargetValue += p.noTarget;
    reservedValue += p.reserved;
  }
  // Subtracted rather than summed, so a scope with nothing set aside divides by
  // exactly its total.
  const rest = totalValue - noTargetValue - reservedValue;
  // A no-target holding with no price yet is worth 0 but still marked, so it counts here.
  const allNoTarget = holdings.length > 0 && holdings.every((h) => h.noTargetBy);
  const setAside = allNoTarget || noTargetValue + reservedValue > 0;
  const nothingCounts = setAside && rest < DUST;
  const pct = (v: number) => (totalValue > 0 ? (v / totalValue) * 100 : 0);
  return {
    countedValue: nothingCounts ? 0 : rest,
    noTargetValue,
    reservedValue,
    noTargetPct: pct(noTargetValue),
    reservedPct: pct(reservedValue),
    nothingCounts,
  };
}

/**
 * The template a view is measured against: a portfolio's own, or the plan's for every
 * portfolio together (`null`). A portfolio with no target of its own isn't held to the
 * plan's, since one that does one job would always look far off it.
 */
export function viewTargetId(
  portfolio: { targetModelId: string | null; noTarget?: boolean | null } | null,
  planTargetId: string | null,
): string | null {
  if (!portfolio) return planTargetId;
  return portfolio.noTarget ? null : portfolio.targetModelId || null;
}
