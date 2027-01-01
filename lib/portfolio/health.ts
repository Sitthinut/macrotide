// Portfolio health signals — pure, deterministic computations over REAL
// holdings + a target model mix. No mock data, no AI judgment. These are the
// objective metrics that genuinely matter to an index investor:
//   • drift from target allocation (per-sleeve + a single "tracking gap" pp)
//   • blended fee (weighted TER) vs the target model's fee
//   • concentration (largest holding, top-3, HHI)
//   • cash drag (% of the money meant to be invested that sits in cash)
//   • allocation by asset class + by region (fund-level, not look-through)
//
// Subjective 0–100 "quality" scores (diversification/risk-fit) are deliberately
// NOT computed here — those need AI tool-calls.

import { positionRef, tickerKey } from "@/lib/market/sources";
import type { AssetClass, Holding, MixSlice, ModelPortfolio } from "@/lib/static/types";
import { evaluateRules, type RulesResult } from "./evaluate-rules";
import { rulesDetail, rulesHeadline } from "./rules-text";
import { UNREADABLE_TARGET } from "./target-rules";
import { DUST, holdingParts, type TargetScope, targetScope } from "./target-scope";

export interface SleeveDrift {
  ticker: string;
  label: string;
  color: string;
  /** Current weight as a % of what counts toward the target (see target-scope.ts). */
  current: number;
  /** Target weight as a % from the model mix. */
  target: number;
  /** current − target, in percentage points (positive = overweight). */
  drift: number;
  /**
   * Held only as a no-target holding, so the rest has none of it. The gap is real, but
   * buying it is not a suggestion to make: the user set its amount.
   */
  noTarget?: true;
}

export interface AllocationSlice {
  key: string;
  label: string;
  value: number;
  pct: number;
  color: string;
}

/**
 * Look-through into what the user's funds hold *underneath*, aggregated across
 * funds. Computed server-side from the regenerable market.db (feeder
 * look-through + top-5 holdings) and injected as a precomputed argument so the
 * pure health/score layer stays DB- and network-free. `null` when no underlying
 * data is available for any holding.
 *
 * The design rule is asymmetric — look-through may ESCALATE concern but never
 * GRANT comfort: every figure here is a lower bound (most funds publish only
 * their top-5), so absence of a finding never certifies diversification. Full
 * rationale: docs/explanation/portfolio-health.md.
 */
export interface LookThrough {
  /**
   * Largest single underlying company as a % of the WHOLE book, summed across
   * every fund that holds it. A LOWER BOUND (top-5 captures a minority of NAV) —
   * present it as "at least". `null` when no underlying names resolved.
   */
  maxName: { label: string; pct: number; fundCount: number } | null;
  /**
   * Pairs of the user's funds whose published top holdings largely coincide —
   * effectively the same exposure bought twice. High-confidence even on thin
   * data, so it is not coverage-gated.
   */
  redundantPairs: { a: string; b: string }[];
  /** 0..1 — share of EQUITY book value with usable underlying-holdings data. */
  equityCoverage: number;
  /**
   * Equity region weight (pp) in excess of what the target plan implies, when
   * honestly derivable; `null` otherwise (region then surfaces as disclosure,
   * never a deduction). Coarse per-fund region data keeps this `null` today.
   */
  regionDivergencePp: number | null;
}

/** Every figure counts a fund held in several portfolios once (see {@link oncePerFund}). */
export interface ConcentrationSignal {
  top: { ticker: string; label: string; pct: number } | null;
  top3Pct: number;
  /** Herfindahl–Hirschman index over holding weights, 0..1 (1 = single fund). */
  hhi: number;
  holdingCount: number;
  /**
   * Largest single ALTERNATIVE holding as a % of the whole book (or `null`).
   * A large alternative position (one stock, one crypto, one REIT) is genuine
   * concentration; a large broad-index *equity* fund is not, so fund-level size
   * flags only this class. Underlying equity concentration comes from
   * `lookThrough`. See docs/explanation/portfolio-health.md § Diversification.
   */
  singleBet: { ticker: string; label: string; pct: number } | null;
  /** Underlying-exposure look-through, injected by the server; `null` if absent. */
  lookThrough: LookThrough | null;
}

export interface HealthSignals {
  totalValue: number;
  byClass: AllocationSlice[];
  byRegion: AllocationSlice[];
  drift: SleeveDrift[];
  /**
   * Sum of overweights = half the total absolute deviation. "How far off target."
   * Null when everything in scope is no-target money or reserved cash, so nothing can be
   * scored, and for a target that isn't a list of funds (`rules`, `unreadableTarget`).
   */
  trackingGapPp: number | null;
  /** How the scope splits into counted, no-target and reserved money. */
  scope: TargetScope;
  /** Over the holdings with a published fee; null when none has one. */
  blendedTer: number | null;
  /** Holdings that charge a fee nobody published. The blended rate leaves them out. */
  unknownTerCount: number;
  /** How much of the fee-charging money `blendedTer` covers, in % of its value. */
  terCoveragePct: number;
  targetTer: number | null;
  concentration: ConcentrationSignal;
  /**
   * The largest holding a hint may suggest trimming, by its counted value as a % of
   * the whole book. Same as `concentration.top` unless money is out of the target.
   */
  topCounted: { ticker: string; label: string; pct: number } | null;
  /** Some cash is reserved or in a no-target portfolio, so `cashPct` is less than all the cash held. */
  cashSetAside: boolean;
  /** Investable cash as a % of everything not reserved (see {@link cashWeight}). */
  cashPct: number;
  /** How a target made of rules works out. There is then no drift and no tracking gap. */
  rules?: RulesResult;
  /** The target's rules can't be read by this version of the app, so nothing is measured. */
  unreadableTarget?: true;
}

// Distinct, high-contrast donut/legend colors (the same readable palette family as
// the region chart) — one clearly separable hue per class. Mixed uses the region
// palette's rose so it stands apart from equity-green and bond-orange.
const ASSET_CLASS_META: Record<AssetClass, { label: string; color: string }> = {
  equity: { label: "Equity", color: "var(--accent)" },
  bond: { label: "Bonds", color: "#F4A434" },
  mixed: { label: "Mixed", color: "#C76A8F" },
  alternative: { label: "Alternatives", color: "#7C7CFF" },
  cash: { label: "Cash", color: "#9E9EA8" },
  unknown: { label: "Unclassified", color: "#A38A55" },
};

// Reserved cash (#149) — set-aside cash shown as its OWN slice, a darker shade of the
// cash grey so it reads as "cash, but earmarked".
const RESERVED_META = { label: "Reserved", color: "#6E6E7A" };

const REGION_COLORS = [
  "var(--accent)",
  "#F4A434",
  "#7C7CFF",
  "#C76A8F",
  "#5BA7B5",
  "#A38A55",
  "#9E9EA8",
];

function safePct(part: number, whole: number): number {
  return whole > 0 ? (part / whole) * 100 : 0;
}

/**
 * Allocation by asset class as ordered slices (only non-zero sleeves). The reserved
 * part of a cash account is pulled out of the Cash sleeve into its own "Reserved"
 * slice, so set-aside cash doesn't read as investable allocation. A role, not a target
 * question: a reserve inside a no-target portfolio still shows as Reserved here.
 */
export function allocationByClass(holdings: Holding[], totalValue: number): AllocationSlice[] {
  const groups = new Map<string, number>();
  const add = (key: string, value: number) => groups.set(key, (groups.get(key) ?? 0) + value);
  for (const h of holdings) {
    const { reserved } = holdingParts({ ...h, noTargetBy: null });
    if (reserved > 0) add("reserved", reserved);
    if (h.value - reserved > 0) add(h.class, h.value - reserved);
  }
  const order = ["equity", "bond", "mixed", "alternative", "cash", "reserved", "unknown"] as const;
  return order
    .map((key) => {
      const value = groups.get(key) ?? 0;
      const meta = key === "reserved" ? RESERVED_META : ASSET_CLASS_META[key];
      return { key, label: meta.label, value, pct: safePct(value, totalValue), color: meta.color };
    })
    .filter((s) => s.value > 0);
}

/** Allocation by region (fund-level — not fund look-through). */
export function allocationByRegion(holdings: Holding[], totalValue: number): AllocationSlice[] {
  const groups = new Map<string, number>();
  for (const h of holdings) {
    const region = h.region?.trim() || "Other";
    groups.set(region, (groups.get(region) ?? 0) + h.value);
  }
  return [...groups.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([label, value], i) => ({
      key: label,
      label,
      value,
      pct: safePct(value, totalValue),
      color: REGION_COLORS[i % REGION_COLORS.length],
    }));
}

/**
 * Per-sleeve drift between the actual portfolio (by ticker) and the target mix.
 * Mix slices that share a ticker (e.g. a bond fund split across maturities) are
 * summed. Tickers present in only one side are still surfaced (target 0 or
 * current 0). Sorted by magnitude of drift, largest first.
 *
 * No-target holdings and reserved cash are out of both the rows and the denominator, so
 * the rest is measured as if it were the whole portfolio. Empty when nothing counts.
 */
export function computeDrift(
  holdings: Holding[],
  totalValue: number,
  targetMix: MixSlice[],
): SleeveDrift[] {
  const { countedValue, nothingCounts } = targetScope(holdings, totalValue);
  if (nothingCounts) return [];
  // Matched case-insensitively; a row shows the holding's spelling when there is one.
  const current = new Map<string, { value: number; ticker: string }>();
  for (const h of holdings) {
    const { counted, reserved } = holdingParts(h);
    // By the mark, not the value: a no-target holding with no price yet is still marked.
    if (h.noTargetBy || (counted <= 0 && reserved > 0)) continue;
    const key = tickerKey(h.ticker);
    const prev = current.get(key);
    current.set(key, { value: (prev?.value ?? 0) + counted, ticker: prev?.ticker ?? h.ticker });
  }

  const target = new Map<string, { pct: number; label: string; color: string; ticker: string }>();
  for (const m of targetMix) {
    const name = m.ticker ?? m.label;
    const key = tickerKey(name);
    const prev = target.get(key);
    target.set(key, {
      pct: (prev?.pct ?? 0) + m.pct,
      label: prev?.label ?? m.label,
      color: prev?.color ?? m.color,
      ticker: prev?.ticker ?? name,
    });
  }

  const noTargetKeys = new Set(
    holdings.filter((h) => h.noTargetBy === "holding").map((h) => tickerKey(h.ticker)),
  );
  const keys = new Set<string>([...current.keys(), ...target.keys()]);
  const rows: SleeveDrift[] = [];
  for (const key of keys) {
    const c = current.get(key);
    const t = target.get(key);
    const ticker = c?.ticker ?? t?.ticker ?? key;
    const currentPct = safePct(c?.value ?? 0, countedValue);
    const targetPct = t?.pct ?? 0;
    rows.push({
      ticker,
      label: t?.label ?? ticker,
      color: t?.color ?? "var(--muted)",
      current: currentPct,
      target: targetPct,
      drift: currentPct - targetPct,
      ...(!c && noTargetKeys.has(key) ? { noTarget: true as const } : {}),
    });
  }
  return rows.sort((a, b) => Math.abs(b.drift) - Math.abs(a.drift));
}

/** Single-number "how far off target": sum of overweights = ½·Σ|drift|. */
export function trackingGap(drift: SleeveDrift[]): number {
  const overweight = drift.reduce((s, d) => s + Math.max(0, d.drift), 0);
  return Math.round(overweight * 10) / 10;
}

/**
 * Value-weighted total expense ratio (in %), computed over holdings with a
 * KNOWN ter only. Holdings with `ter == null` are excluded from both the
 * numerator and the denominator, so missing fee data neither inflates nor
 * deflates the blended rate (vs. the old `ter ?? 0`, which scored unknowns as
 * free). Null when no holding has a known ter.
 */
export function blendedTer(holdings: Holding[], _totalValue: number): number | null {
  const known = holdings.filter((h) => h.ter != null);
  const knownValue = known.reduce((s, h) => s + h.value, 0);
  if (knownValue <= 0) return null;
  const weighted = known.reduce((s, h) => s + h.value * (h.ter as number), 0);
  return weighted / knownValue;
}

/** A cash account or a single stock has no expense ratio, so none is missing. */
const chargesFee = (h: Holding) => h.quoteSource !== "cash" && h.instrumentType !== "stock";

/** Count of holdings whose TER is unknown (null) — excluded from fee scoring. */
export function unknownTerCount(holdings: Holding[]): number {
  return holdings.filter((h) => h.ter == null && chargesFee(h)).length;
}

/** Share (%) of the fee-charging value whose fee is known; 100 when nothing charges one. */
export function terCoveragePct(holdings: Holding[]): number {
  const value = (hs: Holding[]) => hs.reduce((s, h) => s + h.value, 0);
  const known = value(holdings.filter((h) => h.ter != null));
  const unknown = value(holdings.filter((h) => h.ter == null && chargesFee(h)));
  return known + unknown > 0 ? (known / (known + unknown)) * 100 : 100;
}

/**
 * The holdings with a fund held in several portfolios joined into one, under its largest
 * part's name: how much rides on one fund doesn't depend on how it is split up. A cash
 * account stays its own (two portfolios can each have a "Savings"), and so do two funds
 * under one code. Within one portfolio each position is already one holding.
 */
export function oncePerFund(holdings: Holding[]): Holding[] {
  if (new Set(holdings.map((h) => h.bucketId)).size < 2) return holdings;
  const groups = new Map<string, Holding[]>();
  for (const h of holdings) {
    const account = h.quoteSource === "cash" ? h.bucketId : "";
    const key = [h.quoteSource, account, tickerKey(positionRef(h))].join("\n");
    const group = groups.get(key);
    if (group) group.push(h);
    else groups.set(key, [h]);
  }
  return [...groups.values()].map((parts) => {
    if (parts.length === 1) return parts[0];
    const largest = parts.reduce((a, b) => (b.value > a.value ? b : a));
    return {
      ...largest,
      value: parts.reduce((s, h) => s + h.value, 0),
      // A custom asset's class is set per portfolio, so one part may not have it.
      class:
        largest.class === "unknown"
          ? (parts.find((h) => h.class !== "unknown")?.class ?? "unknown")
          : largest.class,
    };
  });
}

export function concentration(
  holdings: Holding[],
  totalValue: number,
  lookThrough: LookThrough | null = null,
): ConcentrationSignal {
  const sorted = oncePerFund(holdings)
    .filter((h) => h.value > 0)
    .sort((a, b) => b.value - a.value);
  const top = sorted[0]
    ? {
        ticker: sorted[0].ticker,
        label: sorted[0].name || sorted[0].ticker,
        pct: safePct(sorted[0].value, totalValue),
      }
    : null;
  const top3Pct = sorted.slice(0, 3).reduce((s, h) => s + safePct(h.value, totalValue), 0);
  const hhi = sorted.reduce((s, h) => {
    const w = totalValue > 0 ? h.value / totalValue : 0;
    return s + w * w;
  }, 0);
  // Fund-level size only flags single ALTERNATIVE bets — a large broad-index
  // equity fund is not concentration risk (the underlying is diversified), so it
  // is excluded here and judged by look-through instead.
  const topAlt = sorted.find((h) => h.class === "alternative");
  const singleBet = topAlt
    ? {
        ticker: topAlt.ticker,
        label: topAlt.name || topAlt.ticker,
        pct: safePct(topAlt.value, totalValue),
      }
    : null;
  return { top, top3Pct, hhi, holdingCount: sorted.length, singleBet, lookThrough };
}

// ─── Concentration assessment ────────────────────────────────────────────────
// Coverage gates: look-through may ESCALATE concern but never GRANT comfort, and
// the louder a finding the more coverage it needs. See portfolio-health.md.
const COVERAGE_TRUSTED = 0.6; // ≥ this → a confirmed finding may reach "act"
const COVERAGE_PARTIAL = 0.4; // ≥ this (but < trusted) → "watch" at most, caveated
const NAME_ACT_PCT = 10; // book-level single-name weight that warrants "act"
const NAME_WATCH_PCT = 5; // …that warrants "watch"
const SINGLE_BET_ACT_PCT = 35; // a single alternative holding this large is concentration
const REGION_DIVERGENCE_WATCH_PP = 20; // equity region weight this far past plan → watch

export interface ConcentrationAssessment {
  status: HealthTone;
  /** One-line, plain-English reason for the status (the named-check detail). */
  reason: string;
  /** Concentration sub-score as a 0..1 fraction (score.ts scales it to points). */
  fraction: number;
}

const TONE_RANK: Record<HealthTone, number> = { good: 0, watch: 1, action: 2 };

/** Round a 0..1 coverage to a friendly "~NN%" phrase. */
function coveragePhrase(cov: number): string {
  return `~${Math.round(cov * 20) * 5}%`;
}

/**
 * Interpret the concentration signal into a single named-check status + reason,
 * worst-status-wins across the fund-level single-bet check and the coverage-gated
 * look-through checks. Pure — the look-through input is precomputed server-side.
 *
 * The fund-level value the UI shows (top fund %, top 3 %) is the certain fact;
 * this reason carries the look-through story, always hedged ("at least", "the
 * ~X% we can see") because underlying data is a lower bound.
 */
export function assessConcentration(
  c: ConcentrationSignal,
  label: (ticker: string) => string = (t) => t,
): ConcentrationAssessment {
  let status: HealthTone = "good";
  let reason = "";
  const promote = (s: HealthTone, r: string) => {
    if (TONE_RANK[s] > TONE_RANK[status] || (TONE_RANK[s] === TONE_RANK[status] && !reason)) {
      status = s;
      reason = r;
    }
  };

  // B2 — a single large ALTERNATIVE position (one stock, crypto, REIT…).
  const bet = c.singleBet;
  if (bet && bet.pct >= SINGLE_BET_ACT_PCT) {
    promote(
      "action",
      `${label(bet.ticker)} is ${bet.pct.toFixed(0)}% of your book in a single alternative position — that concentrates risk in one bet.`,
    );
  }

  // B1 — look-through (coverage-gated). A finding may only fire where we can see.
  const lt = c.lookThrough;
  if (lt?.maxName) {
    const { label, pct, fundCount } = lt.maxName;
    const cov = lt.equityCoverage;
    const across = fundCount > 1 ? `, held across ${fundCount} funds` : "";
    if (cov >= COVERAGE_TRUSTED) {
      if (pct >= NAME_ACT_PCT) {
        promote(
          "action",
          `At least ${pct.toFixed(0)}% of your portfolio is ${label}${across} — more concentrated underneath than your fund list suggests.`,
        );
      } else if (pct >= NAME_WATCH_PCT) {
        promote(
          "watch",
          `At least ${pct.toFixed(0)}% of your portfolio is ${label}${across} — worth knowing your funds overlap here.`,
        );
      }
    } else if (cov >= COVERAGE_PARTIAL && pct >= NAME_WATCH_PCT) {
      // Partial sight: may reach "watch", never "act", and the copy says so.
      promote(
        "watch",
        `Based on the ${coveragePhrase(cov)} of your stocks we can see, at least ${pct.toFixed(0)}% is ${label}. Worth understanding.`,
      );
    }
    // cov < COVERAGE_PARTIAL → disclosure only; the pill stays on the fund-level fact.
  }

  // Redundant funds — high-confidence even on thin data, so not coverage-gated.
  if (lt && lt.redundantPairs.length > 0) {
    const p = lt.redundantPairs[0];
    const extra =
      lt.redundantPairs.length > 1 ? ` (and ${lt.redundantPairs.length - 1} more such pair)` : "";
    promote(
      "watch",
      `${p.a} and ${p.b} hold much the same thing${extra} — together they add less diversification than separate funds suggest.`,
    );
  }

  // Region — target-relative, capped at "watch". Dormant until region data deepens.
  if (lt && lt.regionDivergencePp != null && lt.regionDivergencePp > REGION_DIVERGENCE_WATCH_PP) {
    promote(
      "watch",
      `Your equity leans ${lt.regionDivergencePp.toFixed(0)}pp further into one region than your plan implies.`,
    );
  }

  if (status === "good") {
    reason = goodConcentrationReason(c);
  }

  const fraction = status === "good" ? 1 : status === "watch" ? 0.5 : 0.15;
  return { status, reason, fraction };
}

/** The calm, honest "nothing dominates" copy, scoped to what we could see. */
function goodConcentrationReason(c: ConcentrationSignal): string {
  const n = c.holdingCount;
  if (n === 0) return "No holdings yet.";
  const lt = c.lookThrough;
  const spread = n === 1 ? "Your book is a single fund" : `Spread across ${n} funds`;
  if (lt && lt.equityCoverage >= COVERAGE_TRUSTED && lt.maxName) {
    return `${spread}. Looking through the ${coveragePhrase(lt.equityCoverage)} we can see, no single company dominates.`;
  }
  if (lt?.maxName) {
    return `${spread}; the funds we can see into don't lean on any one company.`;
  }
  return `${spread}. Based on your fund mix — the funds underneath don't all publish their holdings.`;
}

/**
 * Cash drag: the cash that could be put to work, as a % of everything not reserved.
 *
 * The numerator is counted cash only: a reserve is set aside on purpose, and cash in a
 * no-target portfolio isn't to be deployed. The denominator leaves out reserved cash, which
 * is outside the return boundary, but keeps no-target money, which is invested: over the
 * drift base instead, a small balance beside a large no-target portfolio would read as
 * "100% cash".
 */
export function cashWeight(holdings: Holding[], totalValue: number): number {
  const cash = holdings
    .filter((h) => h.class === "cash")
    .reduce((s, h) => s + holdingParts(h).counted, 0);
  const { reservedValue } = targetScope(holdings, totalValue);
  const base = totalValue - reservedValue;
  // All of it reserved: only float residue is left, not a balance to measure.
  return reservedValue > 0 && base < DUST ? 0 : safePct(cash, base);
}

/** The largest holding by counted value, as a % of the whole book. */
function topCounted(holdings: Holding[], totalValue: number): HealthSignals["topCounted"] {
  const counted = holdings.map((h) => ({ ...h, value: holdingParts(h).counted }));
  let top: Holding | null = null;
  for (const h of oncePerFund(counted)) if (h.value > (top?.value ?? 0)) top = h;
  return top
    ? { ticker: top.ticker, label: top.name || top.ticker, pct: safePct(top.value, totalValue) }
    : null;
}

export type HealthTone = "good" | "watch" | "action";

/** Tracking gap (pp) from which a small rebalance is worth suggesting. */
const DRIFT_WATCH_PP = 5;
/** Tracking gap (pp) from which the gap is significant. */
const DRIFT_ACTION_PP = 10;

/**
 * The one set of drift bands: under 5pp good, 5 to under 10pp watch, 10pp and up
 * action. Shared so the headline and the drift check can't disagree.
 */
export function driftTone(gapPp: number): HealthTone {
  if (gapPp >= DRIFT_ACTION_PP) return "action";
  return gapPp >= DRIFT_WATCH_PP ? "watch" : "good";
}

export interface HealthHeadline {
  tone: HealthTone;
  title: string;
  body: string;
}

export interface RebalanceHint {
  /** Most overweight sleeve to trim, if any meaningfully exceeds target. */
  trim: SleeveDrift | null;
  /** Most underweight sleeve to add, if any meaningfully trails target. */
  add: SleeveDrift | null;
}

/** Largest overweight + underweight sleeve, ignoring drift within tolerance. */
export function rebalanceHint(drift: SleeveDrift[], tolerancePp = 1.5): RebalanceHint {
  const bySign = drift.filter((d) => !d.noTarget).sort((a, b) => b.drift - a.drift);
  const top = bySign[0];
  const bottom = bySign[bySign.length - 1];
  return {
    trim: top && top.drift > tolerancePp ? top : null,
    add: bottom && bottom.drift < -tolerancePp ? bottom : null,
  };
}

/**
 * Pick the single most important thing to surface, from objective signals only.
 * Priority: large drift → concentration → cash drag → fees → on-track.
 * `label` writes a symbol for the screen; without it the stored ticker is used.
 */
export function summarizeHealth(
  health: HealthSignals,
  targetName: string | null,
  label: (ticker: string) => string = (t) => t,
): HealthHeadline {
  const { trackingGapPp, topCounted: top, concentration: c, cashPct, drift, rules } = health;
  const ter = health.blendedTer;

  if (targetName && health.unreadableTarget) {
    return {
      tone: "watch",
      title: `Your ${targetName} target can't be checked`,
      body: UNREADABLE_TARGET,
    };
  }
  // The user's own limits come first. A rule that can't be worked out yet is said too, so
  // silence never reads as being on plan.
  if (targetName && rules && rules.state !== "inside") {
    return {
      tone: "watch",
      title: `${targetName}: ${rulesHeadline(rules)}`,
      body: rulesDetail(rules, label),
    };
  }

  const driftLevel = trackingGapPp == null ? "good" : driftTone(trackingGapPp);
  if (targetName && trackingGapPp != null && driftLevel !== "good") {
    const gap = `${trackingGapPp.toFixed(1)}pp`;
    const { trim, add } = rebalanceHint(drift);
    const moves: string[] = [];
    if (trim) moves.push(`trim ${label(trim.ticker)} (+${trim.drift.toFixed(1)}pp)`);
    if (add) moves.push(`add to ${label(add.ticker)} (${Math.abs(add.drift).toFixed(1)}pp under)`);
    const title = `Your mix is ${gap} off your ${targetName} target`;
    if (driftLevel === "action") {
      // Drift matches exact fund codes, so a near-identical fund can inflate the
      // gap: ask for a review rather than presenting it as trades to place.
      const biggest = moves.length ? `Biggest gaps: ${moves.join(", ")}. ` : "";
      return {
        tone: driftLevel,
        title,
        body: `${biggest}This is a significant gap. Review the gaps before trading: a similar fund with a different code counts as off target.`,
      };
    }
    return {
      tone: driftLevel,
      title,
      body: moves.length
        ? `Biggest gaps: ${moves.join(", ")}. A small rebalance brings you back in line.`
        : "A small rebalance would bring you back in line with your target weights.",
    };
  }

  // Only money that counts toward the target: this headline asks about trimming it. Not when
  // the target has its own limit for one holding, which is kept.
  const ownLimit = targetName && rules?.rules.some((r) => r.kind === "holding");
  if (top && top.pct >= 35 && !ownLimit) {
    return {
      tone: "action",
      title: `${label(top.ticker)} is ${top.pct.toFixed(0)}% of your book`,
      body: `A single fund driving this much of your portfolio concentrates risk. Your top 3 holdings are ${c.top3Pct.toFixed(0)}% combined.`,
    };
  }

  if (cashPct >= 10) {
    const reserved = health.scope.reservedValue > 0;
    // The share is over everything not reserved, so with a reserve say so.
    const share = `${cashPct.toFixed(0)}% of ${reserved ? "your money outside reserves" : "your portfolio"}`;
    return {
      tone: "watch",
      title: `${share} is in cash`,
      body: reserved
        ? "Cash is a drag on long-term returns. Your reserved cash is already left out; putting the rest to work compounds over time."
        : "Cash is a drag on long-term returns. If this isn't an earmarked reserve, putting it to work compounds over time.",
    };
  }

  if (ter != null && ter > 0) {
    const good = ter <= 0.75;
    const missing = health.unknownTerCount;
    const partial =
      missing > 0
        ? ` This leaves out ${missing} holding${missing === 1 ? "" : "s"} with no published fee.`
        : "";
    return {
      tone: good ? "good" : "watch",
      title: `Blended fee of ${ter.toFixed(2)}% per year`,
      body:
        (good
          ? "Your index-heavy mix keeps costs low — fees compound against you, so this is a real edge."
          : "On the higher side for an index investor. Cheaper index funds covering the same exposure could lift net returns.") +
        partial,
    };
  }

  return {
    tone: "good",
    title:
      targetName && rules
        ? `On plan with your ${targetName} target`
        : targetName && trackingGapPp != null
          ? `Closely tracking your ${targetName} target`
          : "Your allocation looks balanced",
    body: "Nothing needs attention right now. Keep contributing and revisit on your rebalance cadence.",
  };
}

/** Roll all signals up in one pass. `targetMix`/`targetTer` may be absent. */
export function computeHealth(
  holdings: Holding[],
  totalValue: number,
  targetMix: MixSlice[] | null,
  targetTer: number | null = null,
  lookThrough: LookThrough | null = null,
): HealthSignals {
  const scope = targetScope(holdings, totalValue);
  const drift = targetMix ? computeDrift(holdings, totalValue, targetMix) : [];
  return {
    totalValue,
    byClass: allocationByClass(holdings, totalValue),
    byRegion: allocationByRegion(holdings, totalValue),
    drift,
    trackingGapPp: scope.nothingCounts ? null : trackingGap(drift),
    scope,
    blendedTer: blendedTer(holdings, totalValue),
    unknownTerCount: unknownTerCount(holdings),
    terCoveragePct: terCoveragePct(holdings),
    // A template with no known fee carries 0.
    targetTer: targetTer || null,
    concentration: concentration(holdings, totalValue, lookThrough),
    topCounted: topCounted(holdings, totalValue),
    cashSetAside: holdings.some((h) => h.class === "cash" && holdingParts(h).counted < h.value),
    cashPct: cashWeight(holdings, totalValue),
  };
}

/**
 * {@link computeHealth} against a target of any kind, or none. Use this wherever the target is
 * the user's: a target made of rules has an empty mix, which the other would read as every
 * holding being off target.
 */
export function healthAgainst(
  target: Pick<ModelPortfolio, "mix" | "ter" | "rules" | "unreadable"> | null,
  holdings: Holding[],
  totalValue: number,
  lookThrough: LookThrough | null = null,
): HealthSignals {
  if (!target?.rules && !target?.unreadable) {
    const { mix = null, ter = null } = target ?? {};
    return computeHealth(holdings, totalValue, mix, ter, lookThrough);
  }
  return {
    ...computeHealth(holdings, totalValue, null, null, lookThrough),
    trackingGapPp: null,
    ...(target.rules
      ? { rules: evaluateRules(target.rules, holdings) }
      : { unreadableTarget: true }),
  };
}
