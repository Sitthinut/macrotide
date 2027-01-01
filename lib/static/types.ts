// Shared types for the mock data layer

import type { EstimatedPrice } from "@/lib/portfolio/estimated-price";
import type { FundClosure } from "@/lib/portfolio/fund-closure";
import type { CostCoverage } from "@/lib/portfolio/lots";
import type { TargetRules } from "@/lib/portfolio/target-rules";

export type AssetClass = "equity" | "bond" | "mixed" | "alternative" | "cash" | "unknown";

export interface Holding {
  /** DB primary key — present on adapted holdings from /api/holdings. */
  id?: number;
  /** Which bucket the holding belongs to — present on adapted holdings. */
  bucketId?: string;
  ticker: string;
  thai?: string;
  name: string;
  category: string;
  class: AssetClass;
  region: string;
  value: number;
  /**
   * "No target": what marks this holding, its whole portfolio or the
   * holding itself. Null when it counts toward the target. Read it
   * through `holdingParts` (lib/portfolio/target-scope.ts).
   */
  noTargetBy?: "portfolio" | "holding" | null;
  /** The reserved part of a cash account's value, in baht (set aside by an earmark). */
  reservedValue?: number;
  /** How much of it is reserved, 0 to 1. Only with `valueMissing`, when `reservedValue` can't say. */
  reservedShare?: number;
  cost: number;
  /**
   * Whether the cost basis is known. False when the position is held but its
   * avg cost is unknown (an uncosted opening/snapshot — ADR 0004): `cost` is
   * then 0 and gain-based figures must degrade gracefully, never show a bogus
   * gain. Optional/defaults true for the many places that build a Holding from
   * fully-costed mock data.
   */
  costKnown?: boolean;
  units: number;
  nav: number;
  d1: number;
  ytd: number;
  y1: number;
  /** Total expense ratio in %. `null` when the fund's fee is not published. */
  ter: number | null;
  source: string;
  /** Data-routing key. Present on adapted holdings from /api/holdings. */
  quoteSource?: string;
  /** The parent fund (SEC proj_id) a Thai holding is anchored to, when known. */
  catalogProjId?: string | null;
  /** Set only when a different fund took this holding's code (see `fundLookupId`). */
  navTicker?: string;
  /** The code the ledger holds this under, set only when `ticker` shows another
   * (a renamed fund's current code): activity for this holding is recorded under it. */
  ledgerTicker?: string;
  /** The fund's position key (ADR 0007): its code, or an anchor-scoped ticker for a
   * fund whose code another fund took. Opens the position apart (`positionRef`). */
  positionKey?: string | null;
  /** Rows of this position that need a pick of fund, or whose pick the data
   * contradicts: how many, and the first, which History opens. */
  fundCheck?: { count: number; firstRowId: number };
  /**
   * Instrument type for a US (`market`) holding — "etf" | "stock", overlaid from
   * the us_securities catalog. Absent for Thai funds (identified by quoteSource ===
   * "thai_mutual_fund"), cash, and unresolved/custom holdings. With quoteSource,
   * drives the "Fund"/"ETF"/"Stock" chip on the holdings-list row.
   */
  instrumentType?: "etf" | "stock" | null;
  /**
   * Derived exposure region ("US" | "Intl" | "EM" | "Global") for a US ETF,
   * overlaid from us_securities (N-PORT country look-through). Absent for stocks,
   * Thai funds, cash, and ETFs not yet fetched. Drives the holdings-list line-2
   * geography for ETFs beyond the curated starter map.
   */
  exposureRegion?: string | null;
  /**
   * SEC risk-spectrum code (RS1…RS8, RS81), overlaid from the catalog. Drives
   * the holding swatch color via the risk palette; absent for non-catalog
   * holdings (color then falls back to asset class).
   */
  riskSpectrum?: string | null;
  /**
   * Broker name when this position was imported from a connected broker (e.g.
   * "Finnomena"), else null/absent. Reliable — set only for holdings with
   * broker-imported ledger rows, never from a hand-typed source. Drives the
   * "synced" icon in the holdings list.
   */
  syncedBroker?: string | null;
  /** Set when the held fund has closed; its value stays at the last NAV. */
  fundClosure?: FundClosure | null;
  /**
   * Set when the value comes from a stand-in price (a class whose code a different
   * fund took, before its own NAV is cached): what the price was taken from.
   */
  priceEstimate?: EstimatedPrice["basis"] | null;
  /**
   * Set when `value` is only what the holding cost, because it has no price or its currency no
   * exchange rate. Fine for a rough total, never for saying a limit is kept.
   */
  valueMissing?: "price" | "fx";
  /** What the catalog says about the index this fund follows. */
  indexFacts?: IndexFacts;
}

/** The index evidence a holding carries, strongest first. */
export interface IndexFacts {
  /**
   * The exact index the fund tracks, proven: a passive fund whose master or whole benchmark
   * is that index, or an ETF named after it. Enough to sort a holding without asking.
   */
  tracks: string | null;
  /**
   * The looser `fund_catalog.index_family`: an active fund that only compares itself with an
   * index has one too. Good for a suggestion, never as proof.
   */
  family: string | null;
  /** The region focus (`fund_catalog.region_focus`). Also only a suggestion. */
  region: string | null;
}

export interface PerfPct {
  d7: number;
  d30: number;
  ytd: number;
  y1: number;
}

export interface SeriesPoint {
  d: string;
  v: number;
}

export type PortfolioType = "free" | "tax-locked" | "experiment";

/**
 * Cash slices for the contribution-mode pill (#149): the value + cumulative
 * contribution of all cash vs reserved-only cash, on the same dates as `series`.
 * Lets the screen recompute the "Funds only" / "Incl. cash" return with no
 * refetch. Absent in static placeholder data.
 */
export interface CashDecomp {
  cashValue: SeriesPoint[];
  /** Held cash accounts only (excl. in-transit settlement float) — the "Funds only" slice. */
  heldCashValue: SeriesPoint[];
  reservedCashValue: SeriesPoint[];
  cashContrib: SeriesPoint[];
  reservedCashContrib: SeriesPoint[];
}

export interface Portfolio {
  id: string;
  name: string;
  icon: string;
  type: PortfolioType;
  typeLabel: string;
  color: string;
  notes: string;
  targetModelId: string | null;
  /** The whole portfolio is "No target"; `targetModelId` is then ignored. */
  noTarget?: boolean;
  initialInvestment: number;
  totalValue: number;
  asOf: string;
  brokerage: string;
  perfPct: PerfPct;
  series: SeriesPoint[];
  /** Cumulative external money in (the chart's contribution line), same dates as `series`. Absent in static placeholder data. */
  netInvested?: SeriesPoint[];
  /** Flow line for the time-weighted return, every move at market value. Absent in static placeholder data. */
  netInvestedForReturn?: SeriesPoint[];
  /** Value of the funds in `series` whose cost is unknown, same dates. Absent in static placeholder data. */
  noCostValue?: SeriesPoint[];
  /** Which funds a return on cost covers. Absent until the value series loads. */
  costCoverage?: CostCoverage;
  /** Cash decomposition for the return-mode pill (#149). Absent in static placeholder data. */
  cashDecomp?: CashDecomp;
  holdings: Holding[];
}

export interface AggregatePortfolio {
  totalValue: number;
  baseCurrency: string;
  initialInvestment: number;
  perfPct: PerfPct;
  asOf: string;
  brokerage: string;
  holdings: Holding[];
  series: SeriesPoint[];
  /** Cumulative external money in (the chart's contribution line), same dates as `series`. Absent in static placeholder data. */
  netInvested?: SeriesPoint[];
  /** Flow line for the time-weighted return, every move at market value. Absent in static placeholder data. */
  netInvestedForReturn?: SeriesPoint[];
  /** Value of the funds in `series` whose cost is unknown, same dates. Absent in static placeholder data. */
  noCostValue?: SeriesPoint[];
  /** Which funds a return on cost covers. Absent until the value series loads. */
  costCoverage?: CostCoverage;
  /** Cash decomposition for the return-mode pill (#149). Absent in static placeholder data. */
  cashDecomp?: CashDecomp;
  target: { equity: number; bond: number; alternative: number; cash: number };
}

export type InsightSeverity = "good" | "low" | "medium" | "high";

export interface Insight {
  type: string;
  severity: InsightSeverity;
  title: string;
  body: string;
}

export interface RebalanceMove {
  ticker: string;
  from: number;
  to: number;
  dir: "buy" | "sell";
  amount: number;
}

export interface Analysis {
  scores: {
    diversification: number;
    risk: number;
    fees: number;
    alignment: number;
  };
  riskTarget: number;
  insights: Insight[];
  rebalance: RebalanceMove[];
}

export interface MixSlice {
  label: string;
  pct: number;
  ticker?: string;
  color: string;
  assetClass?: string;
}

export type RiskBand = "conservative" | "balanced" | "growth";

export interface ModelPortfolio {
  id: string;
  name: string;
  tagline: string;
  blurb: string;
  mix: MixSlice[];
  expectedReturn: number;
  expectedVol: number;
  ter: number;
  horizon: string;
  risk: RiskBand;
  pros: string[];
  cons: string[];
  source?: string;
  isCustom?: boolean;
  /** Set on a user's own template: its figures are estimated from the mix. */
  estimate?: { terCoverage: number; unclassifiedPct: number };
  /** Set on a target made of rules. `mix` is then empty and the figures mean nothing. */
  rules?: TargetRules;
  /** Its rules came from a newer version of the app, so nothing may measure against it. */
  unreadable?: true;
}

export interface Breakdown {
  label: string;
  pct: number;
  color: string;
}

export interface Note {
  id: string;
  title: string;
  body: string;
  source: string;
  date: string;
  tags: string[];
  /** The web page it is about, when there is one. */
  url: string | null;
}

export interface Commitment {
  text: string;
  status: "in_progress" | "ongoing" | "done";
  date: string;
}

export interface JournalPlan {
  target: string;
  monthlyContribution: number;
  nextRebalanceDate: string;
  commitments: Commitment[];
}

export interface UserJournal {
  notes: Note[];
  plan: JournalPlan;
  savedModels: string[];
}

export interface UserPlan {
  markdown: string;
  lastUpdated: string;
  versions: { date: string; change: string }[];
}

export interface UserGoals {
  horizon: number;
  risk: RiskBand;
  monthlyContribution: number;
  targetReturn: number;
  selectedModelId: string;
}
