// Named health checks — the user-facing model that leads the Portfolio screen.
//
// Pure presentation layer over the health signals: each check is a label + the
// certain VALUE (a fact we're sure of) + a STATUS pill + a one-line REASON. This
// replaces the single 0-100 grade — a chase-able number harms passive investors;
// independent, individually-actionable checks do not. See portfolio-health.md.
//
// Pure and DB-free. The diversification check reuses assessConcentration so the
// pill matches the look-through story exactly.

import { assessConcentration, driftTone, type HealthSignals, type HealthTone } from "./health";
import { rulesDetail, rulesHeadline } from "./rules-text";
import { UNREADABLE_TARGET } from "./target-rules";

/** "none" = not applicable yet (e.g. drift with no target) → rendered as a CTA. */
export type CheckStatus = HealthTone | "none";

export interface NamedCheck {
  key: "drift" | "fees" | "diversification" | "cash";
  label: string;
  /** The certain headline fact (no coverage caveat — look-through lives in `reason`). */
  value: string;
  status: CheckStatus;
  reason: string;
  /** Show no status pill: there is nothing to grade and nothing to set up. */
  unrated?: true;
}

function driftCheck(
  health: HealthSignals,
  targetName: string | null,
  label?: (ticker: string) => string,
): NamedCheck {
  const gap = health.trackingGapPp;
  const { rules } = health;
  if (targetName && (rules || health.unreadableTarget)) {
    const state = rules?.state ?? "unknown";
    return {
      key: "drift",
      label: "Target",
      value: rules ? rulesHeadline(rules) : "Can't be checked",
      status: state === "inside" ? "good" : state === "outside" ? "watch" : "none",
      reason: rules
        ? state === "inside"
          ? `Every rule in your ${targetName} target is inside its limits.`
          : rulesDetail(rules, label)
        : UNREADABLE_TARGET,
      // Nothing to grade, but a target is set, so the "set one" prompt doesn't apply.
      ...(state === "unknown" ? { unrated: true as const } : {}),
    };
  }
  if (gap == null) {
    return {
      key: "drift",
      label: "Drift",
      value: "Nothing to score",
      status: "none",
      unrated: true,
      reason:
        "Everything here is marked No target or is reserved cash, so there is no drift to measure.",
    };
  }
  if (!targetName) {
    return {
      key: "drift",
      label: "Drift",
      value: "Target not set yet",
      status: "none",
      reason: "Set a target model to track how closely you follow your plan.",
    };
  }
  const status = driftTone(gap);
  const reason =
    gap < 1
      ? `Within 1pp of your ${targetName} target — excellent tracking.`
      : status === "good"
        ? `${gap.toFixed(1)}pp off your ${targetName} target — review at your next rebalance.`
        : status === "watch"
          ? `${gap.toFixed(1)}pp off your ${targetName} target — a small rebalance brings you back in line.`
          : `${gap.toFixed(1)}pp off your ${targetName} target — a significant gap; review the gaps before trading.`;
  return { key: "drift", label: "Drift", value: `${gap.toFixed(1)}pp off target`, status, reason };
}

function feesCheck(health: HealthSignals): NamedCheck {
  const { blendedTer: ter, unknownTerCount } = health;
  if (ter == null) {
    // Unknown fee data must not read as "0% — index-grade". Say it's unknown.
    return {
      key: "fees",
      label: "Fees",
      value: "Not published",
      status: "none",
      reason: "None of your holdings publish a fee, so a blended rate can't be shown.",
    };
  }
  const status: HealthTone = ter <= 0.75 ? "good" : ter <= 1.5 ? "watch" : "action";
  const note =
    unknownTerCount > 0
      ? ` Fee data is missing for ${unknownTerCount} holding${unknownTerCount !== 1 ? "s" : ""}.`
      : "";
  const base =
    ter <= 0.2
      ? "Index-grade efficiency — fees compound against you, so this is a real edge."
      : ter <= 0.75
        ? "Reasonable for an index investor."
        : ter <= 1.5
          ? "On the higher side; cheaper index exposure could lift net returns."
          : "A high cost drag on long-term returns — cheaper exposure is likely available.";
  return {
    key: "fees",
    label: "Fees",
    value: `${ter.toFixed(2)}% blended`,
    status,
    reason: base + note,
  };
}

function diversificationCheck(
  health: HealthSignals,
  label?: (ticker: string) => string,
): NamedCheck {
  const c = health.concentration;
  const { status, reason } = assessConcentration(c, label);
  // Lead each clause with its percentage (like the other rows) so no two numbers
  // sit adjacent — "26% in top fund · 55% in top 3", not "top 3 55%". The top-3
  // clause only adds information once there are more than three holdings.
  const value = !c.top
    ? "—"
    : c.holdingCount >= 4
      ? `${c.top.pct.toFixed(0)}% in top fund · ${c.top3Pct.toFixed(0)}% in top 3`
      : `${c.top.pct.toFixed(0)}% in top fund`;
  return { key: "diversification", label: "Diversification", value, status, reason };
}

function cashCheck(health: HealthSignals): NamedCheck {
  const cash = health.cashPct;
  const { reservedValue } = health.scope;
  const status: HealthTone = cash <= 2 ? "good" : cash <= 10 ? "watch" : "action";
  // With cash set aside, name what is measured: the cash left to invest.
  const what = health.cashSetAside ? "investable cash" : "cash";
  const reason =
    cash <= 2
      ? `${cash.toFixed(1)}% in ${what} — minimal drag.`
      : cash <= 10
        ? `${cash.toFixed(1)}% in ${what} — a small drag on returns.`
        : `${cash.toFixed(1)}% in ${what} — a notable drag; if it isn't earmarked, putting it to work compounds.`;
  const note =
    reservedValue > 0
      ? " Your reserved cash is left out."
      : health.cashSetAside
        ? " Cash inside a no-target portfolio is left out."
        : "";
  // One decimal under 10% so the value matches its reason ("3.6% cash", not "4%").
  const value = `${cash.toFixed(cash < 10 ? 1 : 0)}% cash`;
  return { key: "cash", label: "Cash", value, status, reason: reason + note };
}

/**
 * The four named checks in display order. Drift leads (the plan), then fees,
 * diversification, cash. Each is independently actionable; the worst-status one
 * is what the screen's headline already surfaces via summarizeHealth. `label` writes a
 * symbol for the screen.
 */
export function buildNamedChecks(
  health: HealthSignals,
  targetName: string | null,
  label?: (ticker: string) => string,
): NamedCheck[] {
  return [
    driftCheck(health, targetName, label),
    feesCheck(health),
    diversificationCheck(health, label),
    cashCheck(health),
  ];
}
