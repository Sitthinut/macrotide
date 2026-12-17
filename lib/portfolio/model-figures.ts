// A template's expected return, volatility and blended fee, estimated from its
// mix. Pure: the caller resolves each sleeve's asset class and fee (from the
// fund catalog, or what the sleeve itself states) and passes them in.
//
//   weight      wᵢ = pctᵢ / Σpct
//   return      Σ wᵢ · μ(classᵢ)
//   volatility  √(wᵀ Σ w), weights summed per asset class, Σ = σσᵀ ∘ ρ
//   fee (TER)   Σ wᵢ · TERᵢ / Σ wᵢ, over the sleeves whose fee is known
//
// Summing weights per class treats two sleeves of one class as perfectly
// correlated, so the volatility errs high. A sleeve of unknown class counts as
// mixed and is reported in `unclassifiedPct`.
import type { AssetClass } from "@/lib/static/types";

type EstimatedClass = Exclude<AssetClass, "unknown">;

/** Long-run nominal assumptions per asset class, in % a year (baht investor). */
export const MODEL_ASSUMPTIONS: Readonly<
  Record<EstimatedClass, { expectedReturn: number; volatility: number }>
> = {
  equity: { expectedReturn: 7.0, volatility: 16 },
  bond: { expectedReturn: 3.0, volatility: 5 },
  mixed: { expectedReturn: 5.0, volatility: 10 },
  alternative: { expectedReturn: 4.5, volatility: 15 },
  cash: { expectedReturn: 1.5, volatility: 0.5 },
};

const ESTIMATED_CLASSES: readonly EstimatedClass[] = [
  "equity",
  "bond",
  "mixed",
  "alternative",
  "cash",
];

/** Correlation between asset classes; cash is uncorrelated with everything. */
const CORRELATION: Readonly<Record<string, number>> = {
  "equity:bond": 0.1,
  "equity:mixed": 0.85,
  "equity:alternative": 0.3,
  "bond:mixed": 0.5,
  "bond:alternative": 0.2,
  "mixed:alternative": 0.3,
};

export function classCorrelation(a: EstimatedClass, b: EstimatedClass): number {
  if (a === b) return 1;
  return CORRELATION[`${a}:${b}`] ?? CORRELATION[`${b}:${a}`] ?? 0;
}

/** A mix must add up to 100%, within this many percentage points. */
export const MIX_TOTAL_TOLERANCE = 0.1;

export function mixTotal(mix: readonly { pct: number }[]): number {
  return mix.reduce((s, m) => s + m.pct, 0);
}

export function isMixComplete(mix: readonly { pct: number }[]): boolean {
  return Math.abs(mixTotal(mix) - 100) <= MIX_TOTAL_TOLERANCE;
}

/** What the caller knows about one sleeve. */
export interface SleeveFacts {
  /** Null or "unknown" when neither the catalog nor the sleeve says. */
  assetClass: AssetClass | null;
  /** Annual fee in %; null when unknown. */
  ter: number | null;
}

export interface ModelFigures {
  expectedReturn: number;
  expectedVolatility: number;
  /** Blended TER over the sleeves with a known fee; null when none is known. */
  ter: number | null;
  /** Share of the mix (0–100) whose fee is known. */
  terCoverage: number;
  /** Share of the mix (0–100) of unknown class, estimated as mixed. */
  unclassifiedPct: number;
}

export function isAssetClass(v: unknown): v is AssetClass {
  return (
    v === "equity" ||
    v === "bond" ||
    v === "mixed" ||
    v === "alternative" ||
    v === "cash" ||
    v === "unknown"
  );
}

const round = (n: number, dp: number) => Math.round(n * 10 ** dp) / 10 ** dp;

/** Estimate a mix's figures. `facts[i]` describes `mix[i]`. */
export function computeModelFigures(
  mix: readonly { pct: number }[],
  facts: readonly SleeveFacts[],
): ModelFigures {
  const total = mix.reduce((s, m) => s + Math.max(0, m.pct), 0);
  if (total <= 0) {
    return {
      expectedReturn: 0,
      expectedVolatility: 0,
      ter: null,
      terCoverage: 0,
      unclassifiedPct: 0,
    };
  }
  const byClass = new Map<EstimatedClass, number>();
  let unclassified = 0;
  let terWeight = 0;
  let terSum = 0;
  mix.forEach((m, i) => {
    const w = Math.max(0, m.pct) / total;
    if (w === 0) return;
    const f = facts[i];
    const cls = f?.assetClass && f.assetClass !== "unknown" ? f.assetClass : null;
    if (!cls) unclassified += w;
    const key = cls ?? "mixed";
    byClass.set(key, (byClass.get(key) ?? 0) + w);
    if (f?.ter != null && Number.isFinite(f.ter)) {
      terWeight += w;
      terSum += w * f.ter;
    }
  });

  let expectedReturn = 0;
  let variance = 0;
  for (const a of ESTIMATED_CLASSES) {
    const wa = byClass.get(a) ?? 0;
    if (wa === 0) continue;
    expectedReturn += wa * MODEL_ASSUMPTIONS[a].expectedReturn;
    for (const b of ESTIMATED_CLASSES) {
      const wb = byClass.get(b) ?? 0;
      if (wb === 0) continue;
      variance +=
        wa *
        wb *
        MODEL_ASSUMPTIONS[a].volatility *
        MODEL_ASSUMPTIONS[b].volatility *
        classCorrelation(a, b);
    }
  }
  return {
    expectedReturn: round(expectedReturn, 1),
    expectedVolatility: round(Math.sqrt(Math.max(0, variance)), 1),
    ter: terWeight > 0 ? round(terSum / terWeight, 2) : null,
    terCoverage: round(terWeight * 100, 0),
    unclassifiedPct: round(unclassified * 100, 0),
  };
}

/** Colors given to sleeves that don't name one, in order. */
export const SLEEVE_PALETTE = [
  "var(--accent)",
  "#7C7CFF",
  "#F4A434",
  "#C76A8F",
  "#5BA7B5",
  "#D4AE5C",
  "#A38A55",
  "#9E9EA8",
] as const;

/** Give each sleeve without a color the next palette color not already used. */
export function fillSleeveColors<T extends { color?: string | null }>(
  mix: readonly T[],
): (T & { color: string })[] {
  const used = new Set(mix.map((m) => m.color).filter((c): c is string => !!c));
  let filled = 0;
  return mix.map((m) => {
    if (m.color) return m as T & { color: string };
    // Once every palette color is taken, cycle through it again.
    const color =
      SLEEVE_PALETTE.find((c) => !used.has(c)) ?? SLEEVE_PALETTE[filled % SLEEVE_PALETTE.length];
    filled += 1;
    used.add(color);
    return { ...m, color };
  });
}
