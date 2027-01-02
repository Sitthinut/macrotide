// The read tools the MCP server serves to connected agents (lib/mcp/server.ts):
// portfolio, performance, plan, journal and fund search, each with its input
// schema and a compact text view (./shape). Nothing here writes; the tools that
// change data live in lib/mcp.
//
// All reads resolve through the request's DB context, so they're automatically
// per-user scoped (ownedBy/ownerId) — never bypass it.
import { tool } from "ai";
import { z } from "zod";
import { accountCheckStatuses } from "../db/queries/account-checks";
import { type Bucket, listBuckets } from "../db/queries/buckets";
import { type Earmark, listEarmarks } from "../db/queries/earmarks";
import {
  allInCost,
  byAllInCost,
  COST_SOURCES,
  type CostBook,
  costBook,
  isRankable,
  trackedIndexes,
} from "../db/queries/fund-facts";
import { sharedCodeFunds } from "../db/queries/fund-links";
import {
  type AlternativeBasis,
  type FindFundsFilter,
  type FundOption,
  findFundOptions,
  getCheaperAlternatives,
  resolveFundClass,
  type ShareClassListItem,
} from "../db/queries/funds";
import { listHeldQuoteKeys, listHoldings } from "../db/queries/holdings";
import { JOURNAL_KINDS, type JournalKind, listJournalEntries } from "../db/queries/journal";
import { getModelPortfolio } from "../db/queries/models";
import { getPlan } from "../db/queries/plan";
import { listFundQuotes } from "../db/queries/quotes";
import { getPortfolioSeries } from "../db/queries/series";
import { listTransactionsForBuckets, type Transaction } from "../db/queries/transactions";
import { findUsSecurities } from "../db/queries/us-securities";
import { BENCHMARK_TR_OPTIONS, getBenchmarkReturnPct } from "../market/benchmarks";
import { classNote } from "../market/fund-classify";
import { etfFeePct } from "../market/fund-figures";
import { fxRatesForHoldings } from "../market/fx";
import { RETAIL_TIER_AUDIENCE } from "../market/retail-tier";
import { setTickerOf } from "../market/set-symbols";
import { canonicalIndexName, sameIndex } from "../market/tracked-index";
import { cleanUsSecurityName } from "../market/us-security-name";
import {
  adaptModelPortfolio,
  adaptPortfolios,
  toCashDecomp,
  toSeriesPoints,
} from "../portfolio/adapter";
import { applyCashMode } from "../portfolio/cash-mode";
import { cashAccountKey, reservedAccountKeys } from "../portfolio/earmarks";
import {
  assessConcentration,
  type HealthSignals,
  healthAgainst,
  oncePerFund,
  summarizeHealth,
} from "../portfolio/health";
import { computeLookThrough } from "../portfolio/look-through";
import { parsePlan } from "../portfolio/plan-parser";
import {
  breachText,
  limitsText,
  nowText,
  openText,
  ruleName,
  rulesHeadline,
  toSortText,
} from "../portfolio/rules-text";
import { type TargetScope, viewTargetId } from "../portfolio/target-scope";
import { computeTransactionAnalytics, saleMoneyWaiting } from "../portfolio/transaction-analytics";
import { periodTwr } from "../portfolio/twr";
import type { Holding as AdapterHolding, ModelPortfolio, Portfolio } from "../static/types";
import {
  type BucketSummary,
  type CashAccount,
  type CheaperOutput,
  CLASS_ACCESS_NOTE,
  type FundsOutput,
  hedgingCostNote,
  type PerformanceOutput,
  type PortfolioOutput,
  saleMoneyPlace,
  shapeForModel,
  type UsSecuritiesOutput,
} from "./shape";

const PERF_RANGES = ["1mo", "3mo", "6mo", "1y", "5y", "max"] as const;

export interface AdvisorToolOptions {
  // The signed-in user's id. The query layer reads the owner from the DB
  // context (ownedBy), so it isn't passed down explicitly.
  userId: string | null;
}

function round(n: number, dp = 2): number {
  const f = 10 ** dp;
  return Math.round(n * f) / f;
}

// ─── fund rows (find_funds, find_cheaper_alternatives) ───────────────────────

/**
 * Who a class is for when the data says it isn't the general public, else null. Null
 * is not "open to you": the SEC data leaves many classes' audience unstated.
 */
function availabilityOf(c: ShareClassListItem): string | null {
  if (c.retailTier !== "retail")
    return `not open to the general public: ${RETAIL_TIER_AUDIENCE[c.retailTier]}`;
  switch (c.investorType) {
    case "institutional":
      return "not open to the general public: institutional investors";
    case "insurance":
      return "not open to the general public: sold through an insurance policy";
    case "restricted":
      return "not open to the general public: a specific investor group";
    default:
      return null;
  }
}

/** The facts that differ between the share classes of one fund. */
function classRow(c: ShareClassListItem, book?: CostBook) {
  return {
    /** The share-class code: what a holding is recorded and priced under. */
    abbr: c.ticker,
    // The class's own yearly fee, as a percent. Null means the SEC hasn't published a
    // Total Fee and Expense for it. A feeder's master fund charges its own fee on top:
    // `allInCost` adds it where it is known.
    terPct: c.ter,
    terLabel: c.ter == null ? "TER not published" : `${c.ter.toFixed(2)}% p.a.`,
    allInCost: allInCost(c, book),
    taxIncentiveType: c.taxIncentiveType,
    distributionPolicy: c.distributionPolicy,
    availability: availabilityOf(c),
    classNote: classNote(c.classDetailTh),
  };
}

/** One share class with its fund's own facts, for a tool result. */
export function fundRow(c: ShareClassListItem, book?: CostBook) {
  return {
    projId: c.projId,
    ...classRow(c, book),
    /** The SEC's code for the whole fund; not always a code that can be held. */
    fundAbbr: c.abbrName,
    englishName: c.englishName,
    amc: c.amcName,
    assetClass: c.assetClass,
    managementStyle: c.managementStyle,
    isIndex: c.indexType === "index",
    /** The exact index it tracks; null for an active fund, or when the data doesn't say. */
    tracks: trackedIndexes()[c.projId]?.name ?? null,
    investRegion: c.investRegion,
    // Null for a fund that can't invest abroad: there is no currency risk to hedge.
    fxHedging: c.investRegion === "domestic" ? null : (c.fxHedgingPolicy ?? "unknown"),
    isFeederFund: c.isFeederFund,
    feederMasterFund: c.feederMasterFund,
  };
}

/**
 * One find_funds search. An index is matched exactly, on what each fund tracks: the
 * catalog's own index family also takes in variants, whose names come back separately.
 */
function searchFunds(
  filter: FindFundsFilter,
  index: string | null,
  sortBy: "own_fee" | "all_in_cost",
): { funds: FundOption[]; variants: string[] } {
  const limit = filter.limit ?? 10;
  const query = !!filter.query?.trim();
  // A total or an exact index can only be picked from the whole list. A text search is
  // cut to its best matches first, so a loosely related fund can't win on cost.
  const whole = index !== null || (sortBy === "all_in_cost" && !query);
  let funds = findFundOptions({ ...filter, limit: whole ? Number.MAX_SAFE_INTEGER : limit });
  const variants = new Map<string, number>();
  if (index !== null) {
    const tracked = trackedIndexes();
    funds = funds.filter((f) => {
      const name = tracked[f.projId]?.name;
      if (sameIndex(name, index)) return true;
      if (name?.toLowerCase().startsWith(index.toLowerCase()))
        variants.set(name, (variants.get(name) ?? 0) + 1);
      return false;
    });
  }
  if (sortBy === "all_in_cost") {
    if (query) funds = funds.slice(0, limit);
    const book = costBook();
    funds = funds
      .map((f) => ({ f, cost: allInCost(f, book) }))
      .sort((a, b) => byAllInCost(a.cost, b.cost))
      .map(({ f }) => f);
  }
  return {
    funds: funds.slice(0, limit),
    variants: [...variants].map(([name, n]) => `${name} (${n} fund${n === 1 ? "" : "s"})`),
  };
}

/** Why an alternative is comparable, in words that stand on their own. */
function basisText(
  basis: AlternativeBasis,
  tracks: string | null,
  held: ShareClassListItem,
): string {
  switch (basis) {
    case "same-fund":
      return "another class of the same fund";
    case "same-index":
      return `tracks the same index, ${tracks}`;
    case "same-master":
      return `invests in the same master fund, ${held.feederMasterFund}`;
    case "same-exposure":
      return "same asset class, region and style only; what it holds can differ";
  }
}

/** Both state how they hedge, and not in the same way. */
function hedgingDiffers(a: ShareClassListItem, b: ShareClassListItem): boolean {
  return (
    a.investRegion !== "domestic" &&
    !!a.fxHedgingPolicy &&
    !!b.fxHedgingPolicy &&
    a.fxHedgingPolicy !== b.fxHedgingPolicy
  );
}

// ─── per-portfolio scoping helpers (Wave 1) ─────────────────────────────────
//
// Portfolios are stored as `buckets`. read_portfolio used to flatten every
// bucket into one aggregate, so it could not answer "what about my Tax
// portfolio?" or "review each of my portfolios". These helpers let one readout
// be computed for the WHOLE book (aggregate) OR scoped to a single bucket —
// each scored against THAT bucket's own target model — and a compact per-bucket
// summary for the aggregate's `byBucket` list.

/**
 * Resolve a free-text portfolio reference (what the user said — "Tax", a bucket
 * id, a partial name) to a bucket. Tries id, then case-insensitive exact name,
 * then a contains-match, then the type label. Null when nothing matches.
 */
function resolveBucket(buckets: Bucket[], ref: string): Bucket | null {
  const q = ref.trim().toLowerCase();
  if (!q) return null;
  return (
    buckets.find((b) => b.id.toLowerCase() === q) ??
    buckets.find((b) => b.name.toLowerCase() === q) ??
    buckets.find((b) => b.name.toLowerCase().includes(q)) ??
    buckets.find((b) => (b.typeLabel ?? "").toLowerCase().includes(q)) ??
    null
  );
}

/**
 * A bucket's OWN target model (per-bucket honesty — no fallback to a global). None
 * while the bucket is "No target", whatever target it keeps for later.
 */
function bucketTarget(b: Bucket): ModelPortfolio | null {
  const id = viewTargetId(b, null);
  const m = id ? getModelPortfolio(id) : undefined;
  return m ? adaptModelPortfolio(m) : null;
}

/** The money outside the target as two figures, each left out when there is none. */
function setAside(s: TargetScope) {
  return {
    ...(s.noTargetValue > 0
      ? { withoutTarget: { value: round(s.noTargetValue), pct: round(s.noTargetPct, 1) } }
      : {}),
    ...(s.reservedValue > 0
      ? { reservedCash: { value: round(s.reservedValue), pct: round(s.reservedPct, 1) } }
      : {}),
  };
}

/** What is marked "No target", by name: whole portfolios, then single holdings. */
function noTargetItems(portfolios: Portfolio[]): string[] {
  return [
    ...portfolios.filter((p) => p.noTarget).map((p) => `the "${p.name}" portfolio`),
    ...portfolios.flatMap((p) =>
      p.holdings.filter((h) => h.noTargetBy === "holding").map((h) => `${h.ticker} in "${p.name}"`),
    ),
  ];
}

/** Every cash account in `portfolios`, with its role and label. */
function cashAccounts(portfolios: Portfolio[], earmarks: Earmark[]): CashAccount[] {
  const marks = new Map(
    earmarks.flatMap((e) =>
      e.scope === "account" && e.ticker ? [[cashAccountKey(e.bucketId, e.ticker), e] as const] : [],
    ),
  );
  return portfolios.flatMap((p) =>
    p.holdings
      .filter((h) => h.quoteSource === "cash")
      .map((h) => {
        const mark = marks.get(cashAccountKey(p.id, h.ticker));
        const reserved = mark?.role === "reserved";
        const part = h.reservedValue ?? 0;
        return {
          account: h.ticker,
          portfolio: p.name,
          value: round(h.value),
          role: reserved ? ("reserved" as const) : ("investable" as const),
          label: mark?.purpose || null,
          ...(reserved && h.value - part > 0.005 ? { reservedPart: round(part) } : {}),
        };
      }),
  );
}

/** The blended fee, and how much of the money it speaks for when some fees are unknown. */
function feeFigures(health: HealthSignals) {
  return {
    blendedTer: health.blendedTer == null ? null : round(health.blendedTer, 3),
    ...(health.unknownTerCount > 0
      ? {
          unknownFees: {
            holdings: health.unknownTerCount,
            coveredPct: Math.floor(health.terCoveragePct),
          },
        }
      : {}),
  };
}

/** How a target made of rules works out. Nothing for a list of funds, which has `drift`. */
function targetRulesOutput(
  health: HealthSignals,
): Pick<PortfolioOutput, "targetKind" | "rulesCheck"> {
  if (health.unreadableTarget) return { targetKind: "unreadable" };
  const r = health.rules;
  if (!r) return {};
  const share = (n: number) => round(n, 2);
  return {
    targetKind: "rules",
    rulesCheck: {
      headline: rulesHeadline(r),
      state: r.state,
      base: round(r.base),
      rules: r.rules.map((x) => ({
        id: x.id,
        name: ruleName(x),
        state: x.state,
        now:
          x.kind === "split"
            ? x.groups.map((g) => `${g.name} ${nowText(g)}`).join(", ")
            : nowText(x),
        limits: limitsText(x),
        why: [breachText(x), openText(x)].filter(Boolean).join(" ") || null,
        ...(x.kind === "split"
          ? {
              groups: x.groups.map((g) => ({
                id: g.id,
                name: g.name,
                now: g.now == null ? null : share(g.now),
                target: g.target,
                holdings: r.assigned.flatMap((a) =>
                  a.groupId === g.id
                    ? [{ code: a.code, value: round(a.value), foundByIndex: a.by === "index" }]
                    : [],
                ),
              })),
            }
          : {}),
      })),
      toSort: r.toSort.map((t) => ({
        code: t.code,
        ...(t.ref.bucketId ? { bucketId: t.ref.bucketId } : {}),
        name: t.name,
        value: round(t.value),
        needs: toSortText(t),
        ...(t.suggestion
          ? {
              suggestedGroup: {
                id: t.suggestion.groupId,
                part: t.suggestion.partName,
                group: t.suggestion.groupName,
              },
            }
          : {}),
      })),
      unpriced: r.unpriced.map((u) => u.code),
    },
  };
}

interface ReadoutArgs {
  holdings: AdapterHolding[];
  /** What is marked "No target" in this scope, for the readout's `withoutTarget.items`. */
  noTargetItems?: string[];
  /** Reserved cash accounts, out of the return (`reservedAccountKeys`). */
  reservedAccounts?: ReadonlySet<string>;
  cashAccounts?: CashAccount[];
  target: ModelPortfolio | null;
  txns: Transaction[];
  /** Sale money in this scope that no holding has yet, in THB (`saleMoneyWaiting`). */
  recentSales?: number;
  asOf: string;
  /** Tail of the `message` (e.g. how many buckets); the count prefix is shared. */
  scopeLabel: string;
  /** One portfolio of several, not all of them. */
  oneOfMany?: boolean;
  /** Optional held symbol → also return that one fund's ledger analytics. */
  ticker?: string;
}

/**
 * Compute the full portfolio readout (allocation, drift vs `target`, blended
 * fee, concentration + look-through, lifetime ledger analytics, optional
 * single-fund position) for a given set of holdings + ledger events. Used for
 * the aggregate (all holdings, global target) and for a single scoped bucket
 * (its holdings, its own target). The returned shape is the model-facing
 * PortfolioOutput body minus `byBucket`/`scope`, which the tool adds.
 */
async function buildReadout(
  args: ReadoutArgs,
): Promise<Omit<PortfolioOutput, "byBucket" | "scope"> & { ok: true }> {
  const {
    holdings: allHoldings,
    target,
    txns: allTxns,
    asOf,
    scopeLabel,
    ticker,
    reservedAccounts,
  } = args;
  // What the shares are of. The total given adds the sale money, as the app's balance does.
  const totalValue = allHoldings.reduce((s, h) => s + h.value, 0);
  const sales = recentSalesOutput(args.recentSales);
  const balance = totalValue + (sales.recentSales ?? 0);

  const lookThrough = computeLookThrough(allHoldings);
  const health = healthAgainst(target, allHoldings, totalValue, lookThrough);
  const headline = summarizeHealth(health, target?.name ?? null);
  const concAssessment = assessConcentration(health.concentration);

  const toLedger = (a: Awaited<ReturnType<typeof computeTransactionAnalytics>>) => ({
    invested: round(a.costBasisTotal),
    realized: round(a.realizedTotal),
    income: round(a.incomeTotal),
    irrPct: a.irr == null ? null : round(a.irr * 100, 1),
    irrUnavailable: a.irrUnavailable,
    ...(a.noCostFunds.length > 0 ? { noCostFunds: a.noCostFunds } : {}),
  });

  const ledger =
    allHoldings.length > 0
      ? toLedger(
          await computeTransactionAnalytics(allTxns, { method: "average", asOf, reservedAccounts }),
        )
      : null;

  const customHoldings =
    totalValue > 0
      ? oncePerFund(allHoldings)
          .filter((h) => h.quoteSource === "manual")
          .map((h) => ({
            ticker: h.ticker,
            label: h.name,
            pct: round((h.value / totalValue) * 100, 1),
          }))
      : [];

  let position: PortfolioOutput["position"] = null;
  let tickerNote = "";
  if (ticker) {
    const want = ticker.trim().toUpperCase();
    const under = (code: string) => allTxns.filter((t) => t.ticker.toUpperCase() === code);
    // A SET stock is held under its .BK ticker; its plain code finds it too.
    const plain = under(want);
    const fundTxns = plain.length > 0 ? plain : under(setTickerOf(want));
    if (fundTxns.length > 0) {
      const a = await computeTransactionAnalytics(fundTxns, { method: "average", asOf });
      const units = a.positions.reduce((s, p) => s + (p.units > 0 ? p.units : 0), 0);
      position = {
        // Report the ticker in its STORED (official/typed) case, not upper (#235).
        ticker: fundTxns[0].ticker,
        ...toLedger(a),
        marketValue: a.marketValue == null ? null : round(a.marketValue),
        units: round(units, 4),
      };
    } else {
      tickerNote = ` No ledger events for "${want}" — the user may not hold it.`;
    }
  }

  const sharedCodes = sharedCodeFunds(allHoldings);
  const { withoutTarget, reservedCash } = setAside(health.scope);
  return {
    ok: true as const,
    ...(sharedCodes.length > 0 ? { sharedCodes } : {}),
    hasHoldings: allHoldings.length > 0,
    totalValue: round(balance),
    ...sales,
    baseCurrency: "THB",
    targetModel: target?.name ?? null,
    ...targetRulesOutput(health),
    byClass: health.byClass.map((s) => ({ label: s.label, pct: round(s.pct, 1) })),
    byRegion: health.byRegion.map((s) => ({ label: s.label, pct: round(s.pct, 1) })),
    drift: health.drift.map((d) => ({
      ticker: d.ticker,
      label: d.label,
      current: round(d.current, 1),
      target: round(d.target, 1),
      drift: round(d.drift, 1),
      ...(d.noTarget ? { noTarget: true as const } : {}),
    })),
    trackingGapPp: target ? health.trackingGapPp : null,
    ...(withoutTarget
      ? { withoutTarget: { ...withoutTarget, items: args.noTargetItems ?? [] } }
      : {}),
    ...(reservedCash ? { reservedCash } : {}),
    ...(args.cashAccounts?.length ? { cashAccounts: args.cashAccounts } : {}),
    ...(health.scope.nothingCounts ? { nothingToScore: true as const } : {}),
    ...feeFigures(health),
    targetTer: health.targetTer,
    concentration: {
      top: health.concentration.top
        ? {
            ticker: health.concentration.top.ticker,
            label: health.concentration.top.label,
            pct: round(health.concentration.top.pct, 1),
          }
        : null,
      top3Pct: round(health.concentration.top3Pct, 1),
      hhi: round(health.concentration.hhi, 3),
      holdingCount: health.concentration.holdingCount,
      status: concAssessment.status,
      reason: concAssessment.reason,
      lookThrough: health.concentration.lookThrough
        ? {
            topName: health.concentration.lookThrough.maxName
              ? {
                  label: health.concentration.lookThrough.maxName.label,
                  atLeastPct: round(health.concentration.lookThrough.maxName.pct, 1),
                  fundCount: health.concentration.lookThrough.maxName.fundCount,
                }
              : null,
            redundantPairs: health.concentration.lookThrough.redundantPairs,
            equityCoverage: round(health.concentration.lookThrough.equityCoverage, 2),
          }
        : null,
    },
    cashPct: round(health.cashPct, 1),
    ledger,
    customHoldings,
    position,
    headline: { tone: headline.tone, title: headline.title, body: headline.body },
    message: allHoldings.length
      ? `Read ${oncePerFund(allHoldings).length} holding(s) ${scopeLabel}; total ฿${round(balance).toLocaleString()}${sales.recentSales ? `, including ฿${sales.recentSales.toLocaleString()} from recent sales` : ""}.${tickerNote}`
      : sales.recentSales
        ? `Nothing is held now, but ฿${sales.recentSales.toLocaleString()} came from recent sales. ${saleMoneyPlace(args.oneOfMany ?? false)}`
        : "The user has no holdings yet — suggest adding some before analysis.",
  };
}

/** Sale money as a tool reports it: absent when there is none. */
function recentSalesOutput(thb = 0): { recentSales?: number } {
  const recentSales = round(thb);
  return recentSales > 0 ? { recentSales } : {};
}

/**
 * Compact per-bucket summary for the aggregate readout's `byBucket` list — the
 * few figures a "review all my portfolios" answer turns on, scored against each
 * bucket's OWN target. Lighter than a full readout (no look-through detail) so N
 * buckets stay cheap; the model drills into one with read_portfolio({portfolio}).
 */
async function buildBucketSummary(
  bucket: Bucket,
  holdings: AdapterHolding[],
  txns: Transaction[],
  grandTotal: number,
  saleMoney: number,
  asOf: string,
  reservedAccounts: ReadonlySet<string>,
): Promise<BucketSummary> {
  const sales = recentSalesOutput(saleMoney);
  const totalValue = holdings.reduce((s, h) => s + h.value, 0);
  const target = bucketTarget(bucket);
  const health = healthAgainst(target, holdings, totalValue);
  const a =
    holdings.length > 0
      ? await computeTransactionAnalytics(txns, { method: "average", asOf, reservedAccounts })
      : null;
  return {
    bucketId: bucket.id,
    name: bucket.name,
    typeLabel: bucket.typeLabel ?? null,
    totalValue: round(totalValue + (sales.recentSales ?? 0)),
    ...sales,
    pctOfTotal: grandTotal > 0 ? round((totalValue / grandTotal) * 100, 1) : 0,
    targetModel: target?.name ?? null,
    ...(health.rules
      ? { targetKind: "rules" as const, rules: rulesHeadline(health.rules) }
      : health.unreadableTarget
        ? { targetKind: "unreadable" as const }
        : {}),
    topClass: health.byClass[0]
      ? { label: health.byClass[0].label, pct: round(health.byClass[0].pct, 1) }
      : null,
    trackingGapPp: target ? health.trackingGapPp : null,
    ...feeFigures(health),
    topHolding: health.concentration.top
      ? { ticker: health.concentration.top.ticker, pct: round(health.concentration.top.pct, 1) }
      : null,
    cashPct: round(health.cashPct, 1),
    ...(bucket.noTarget ? { noTarget: true as const } : {}),
    ...setAside(health.scope),
    realized: a ? round(a.realizedTotal) : null,
    irrPct: a?.irr == null ? null : round(a.irr * 100, 1),
    irrUnavailable: a?.irrUnavailable ?? null,
    ...(a?.noCostFunds.length ? { noCostFunds: a.noCostFunds } : {}),
  };
}

export function createAdvisorTools({ userId }: AdvisorToolOptions) {
  void userId; // scoping is enforced by the DB context, not this argument.

  const read_portfolio = tool({
    description:
      "Read the user's REAL portfolio: total value, allocation by asset class " +
      "and region, per-sleeve drift from their target model, blended (value-" +
      "weighted) expense ratio, concentration (largest holding, top-3, HHI), " +
      "and cash drag. ALSO returns lifetime ledger analytics — money invested " +
      "(contributions), realized gains/losses, income (dividends), and the " +
      "money-weighted (annualized) return (without the funds in `noCostFunds`, whose " +
      "cost was never given: say so beside the figure) — plus a flag for any custom, " +
      "self-priced holdings. Use this before answering anything about how " +
      "they're doing, their mix, fees, concentration, realized/unrealized " +
      "gains, or rebalancing. Numbers are computed deterministically from the " +
      "ledger — never invent figures.\n" +
      "`totalValue` includes `recentSales`: money from sales in the last 30 days that is in " +
      "no fund or cash account yet. Every share, weight and drift is of the rest. After 30 " +
      "days it counts as taken out, so if the user still has it, offer to record it in a " +
      "cash account. With `portfolio`, it may already be in another portfolio: read all of " +
      "them before offering.\n" +
      "Two kinds of money sit outside the target, reported as separate figures: " +
      '`withoutTarget` (a portfolio or holding the user marked "No target": they keep ' +
      "it as it is) and `reservedCash` (cash set aside for a purpose). Drift is measured " +
      "on the rest (a target made of rules may still count no-target money in its stocks " +
      "share, and has its own rule for reserved cash), and `cashPct` leaves reserved cash out. `cashAccounts` lists each " +
      "cash account's role (investable or reserved) and label. Never suggest buying or " +
      "selling what is marked No target, or investing reserved cash.\n" +
      "`accountChecks` says when each portfolio, and each holding and cash account in it, last " +
      "matched the broker or bank, or that it never has: the record may be missing something there.\n" +
      "The user keeps SEPARATE portfolios (e.g. 'Tax', 'Retirement'). By default " +
      "this returns the WHOLE-BOOK aggregate PLUS a per-portfolio breakdown " +
      "(`byBucket`: each portfolio's value, mix, drift, fee, and money-weighted " +
      "return) — call it with NO arguments to review ALL portfolios at once. " +
      "To focus ONE portfolio (e.g. 'how is my Tax portfolio doing?'), pass " +
      "`portfolio` with its name or id; the readout is then scoped to just that " +
      "portfolio and scored against ITS OWN target model.",
    inputSchema: z.object({
      portfolio: z
        .string()
        .trim()
        .min(1)
        .optional()
        .describe(
          "Optional: focus a SINGLE portfolio by its name (what the user calls " +
            "it, e.g. 'Tax', 'Retirement') or its bucket id. A partial name " +
            "matches. Omit to get the aggregate + the per-portfolio breakdown.",
        ),
      ticker: z
        .string()
        .trim()
        .min(1)
        .optional()
        .describe(
          "Optional: a held fund/ETF/stock symbol (exactly as it appears in the " +
            "portfolio) to ALSO return that one fund's realized P/L, income, " +
            "invested, and money-weighted return.",
        ),
    }),
    // Model sees a compact text view (#60); the UI still gets the full object.
    toModelOutput: ({ output }) => ({
      type: "text" as const,
      value: shapeForModel.portfolio(output as PortfolioOutput),
    }),
    execute: async ({ portfolio, ticker }) => {
      const buckets = listBuckets();
      const holdings = listHoldings();
      const quotes = listFundQuotes(listHeldQuoteKeys());
      // Foreign holdings (cash included) value in baht at today's rate.
      const portfolios = adaptPortfolios(
        buckets,
        holdings,
        quotes,
        undefined,
        await fxRatesForHoldings(holdings),
      );

      // Lifetime ledger analytics mirror the History/Position screens' KPI cards
      // so a spoken answer matches what the user sees (computeTransactionAnalytics
      // is the same orchestrator /api/transactions/analytics uses).
      const asOf = new Date().toISOString().slice(0, 10);
      const bucketIds = buckets.map((b) => b.id);
      const allTxns = bucketIds.length > 0 ? listTransactionsForBuckets(bucketIds) : [];
      const earmarks = listEarmarks();
      const reservedAccounts = reservedAccountKeys(earmarks);
      const saleMoney = saleMoneyWaiting(allTxns, asOf);

      // ── Single-portfolio scope ──────────────────────────────────────────
      if (portfolio) {
        const bucket = resolveBucket(buckets, portfolio);
        if (!bucket) {
          const known = buckets.map((b) => b.name).join(", ") || "none yet";
          const empty = await buildReadout({
            holdings: [],
            target: null,
            txns: [],
            asOf,
            scopeLabel: "",
          });
          return {
            ...empty,
            message: `No portfolio matching "${portfolio}". The user's portfolios are: ${known}.`,
          };
        }
        const scoped = portfolios.find((p) => p.id === bucket.id);
        const scopedHoldings = scoped?.holdings ?? [];
        const scopedTxns = allTxns.filter((t) => t.bucketId === bucket.id);
        const readout = await buildReadout({
          holdings: scopedHoldings,
          noTargetItems: scoped ? noTargetItems([scoped]) : [],
          cashAccounts: scoped ? cashAccounts([scoped], earmarks) : [],
          reservedAccounts,
          target: bucketTarget(bucket),
          txns: scopedTxns,
          recentSales: saleMoney.byBucket.get(bucket.id),
          oneOfMany: buckets.length > 1,
          asOf,
          ticker,
          scopeLabel: `in the "${bucket.name}" portfolio`,
        });
        return {
          ...readout,
          accountChecks: accountCheckStatuses([bucket], asOf),
          scope: { bucketId: bucket.id, name: bucket.name, typeLabel: bucket.typeLabel ?? null },
        };
      }

      // ── Aggregate + per-portfolio breakdown ─────────────────────────────
      const allHoldings = portfolios.flatMap((p) => p.holdings);
      const grandTotal = allHoldings.reduce((s, h) => s + h.value, 0);

      const plan = getPlan();
      const model = plan?.selectedModelId ? getModelPortfolio(plan.selectedModelId) : undefined;
      const target = model ? adaptModelPortfolio(model) : null;

      const readout = await buildReadout({
        holdings: allHoldings,
        noTargetItems: noTargetItems(portfolios),
        cashAccounts: cashAccounts(portfolios, earmarks),
        reservedAccounts,
        target,
        txns: allTxns,
        recentSales: saleMoney.total,
        asOf,
        ticker,
        scopeLabel: `across ${buckets.length} portfolio(s)`,
      });

      // Per-portfolio breakdown — only when there's more than one portfolio (a
      // single-portfolio user's aggregate already IS that portfolio).
      const byBucket =
        buckets.length > 1
          ? await Promise.all(
              portfolios.map((p) => {
                const b = buckets.find((x) => x.id === p.id) as Bucket;
                const txns = allTxns.filter((t) => t.bucketId === p.id);
                return buildBucketSummary(
                  b,
                  p.holdings,
                  txns,
                  grandTotal,
                  saleMoney.byBucket.get(p.id) ?? 0,
                  asOf,
                  reservedAccounts,
                );
              }),
            )
          : undefined;

      return { ...readout, accountChecks: accountCheckStatuses(buckets, asOf), byBucket };
    },
  });

  const read_performance = tool({
    description:
      "Read how the user's portfolio has PERFORMED over a period: its " +
      "time-weighted return %, its value at the start and end of the range, the " +
      "money added or taken out in between, AND the same-period " +
      "return of reference indices (SET, S&P 500) — so you can answer 'am I " +
      "matching / beating my index?' with real numbers. Call this for any " +
      "question about returns, performance, or keeping up with an index. " +
      "Computed from the user's real NAV history; never invent performance " +
      "figures. Benchmark returns are best-effort — if an index is temporarily " +
      "unavailable its return comes back null; say so rather than guessing.\n" +
      "Defaults to the WHOLE book. To check ONE portfolio's return (e.g. 'is my " +
      "Tax portfolio lagging?'), pass `portfolio` with its name or id — the " +
      "period return is then scoped to just that portfolio, still compared to " +
      "the same indices.\n" +
      "The return is the one the app's chart shows: money added or taken out doesn't count " +
      "as gain or loss, a fund added as a balance counts from its value that day, and cash " +
      "the user reserved is left out. Never work a return out from " +
      "startValue and endValue, which include both. read_portfolio's is another figure: " +
      "money-weighted, a year, since the start.",
    inputSchema: z.object({
      range: z.enum(PERF_RANGES).optional().describe("Look-back window; default 6mo."),
      portfolio: z
        .string()
        .trim()
        .min(1)
        .optional()
        .describe(
          "Optional: scope the return to a SINGLE portfolio by name (e.g. 'Tax') " +
            "or bucket id. A partial name matches. Omit for the whole-book return.",
        ),
    }),
    // Model sees a compact text view (#60); the UI still gets the full object.
    toModelOutput: ({ output }) => ({
      type: "text" as const,
      value: shapeForModel.performance(output as PerformanceOutput),
    }),
    execute: async ({ range, portfolio }) => {
      const r = range ?? "6mo";
      const {
        aggregate,
        perBucket,
        netInvestedForReturn,
        netInvestedForReturnByBucket,
        asOf,
        cashDecomp,
        cashDecompByBucket,
        noCostValue,
        noCostValueByBucket,
        costCoverage,
        costCoverageByBucket,
      } = await getPortfolioSeries(r, {
        reservedAccounts: reservedAccountKeys(listEarmarks()),
      });

      // Resolve scope: a named portfolio uses its own per-bucket series; absent,
      // the whole-book aggregate.
      let series = aggregate;
      let moneyIn = netInvestedForReturn;
      let decomp: typeof cashDecomp | undefined = cashDecomp;
      let noCost = { value: noCostValue, funds: costCoverage.noCostFunds };
      let scope: { bucketId: string; name: string } | null = null;
      if (portfolio) {
        const bucket = resolveBucket(listBuckets(), portfolio);
        if (!bucket) {
          return {
            ok: true as const,
            hasData: false,
            range: r,
            message: `No portfolio matching "${portfolio}".`,
          };
        }
        series = perBucket[bucket.id] ?? [];
        moneyIn = netInvestedForReturnByBucket[bucket.id] ?? [];
        decomp = cashDecompByBucket[bucket.id];
        noCost = {
          value: noCostValueByBucket[bucket.id] ?? [],
          funds: costCoverageByBucket[bucket.id]?.noCostFunds ?? [],
        };
        scope = { bucketId: bucket.id, name: bucket.name };
      }

      if (series.length < 2) {
        return {
          ok: true as const,
          hasData: false,
          range: r,
          scope,
          message: scope
            ? `Not enough NAV history for the "${scope.name}" portfolio over ${r} yet — needs at least two priced dates.`
            : "Not enough NAV history to compute a return yet — needs at least two priced dates.",
        };
      }
      const first = series[0];
      const last = series[series.length - 1];
      // The app's own return: each day's gain on the money held that day, without reserved
      // cash. The plain change in value would read every deposit as a gain.
      const view = applyCashMode(
        "incl",
        toSeriesPoints(series),
        toSeriesPoints(moneyIn),
        toCashDecomp(decomp),
      );
      const twr = periodTwr(view.series, view.netInvested);
      const periodReturnPct = twr == null ? null : round(twr);
      const moneyAdded = round(
        (view.netInvested.at(-1)?.v ?? 0) - (view.netInvested.at(0)?.v ?? 0),
      );

      // Compare against the Thai market and US, total-return and ฿-converted,
      // over the SAME window (aligned to the portfolio's first date) — a
      // like-for-like comparison with the ฿ portfolio line.
      const benchmarks = await Promise.all(
        (["thai_tr", "us_tr"] as const).map(async (key) => {
          const ret = await getBenchmarkReturnPct(key, r, first.date);
          const opt = BENCHMARK_TR_OPTIONS.find((b) => b.key === key);
          return {
            key,
            label: opt?.label ?? key,
            returnPct: ret == null ? null : round(ret),
            beating: ret == null || periodReturnPct == null ? null : periodReturnPct >= ret,
          };
        }),
      );

      const reserved = decomp?.reservedCashValue ?? [];
      const reservedCashLeftOut = reserved.some((p) => p.value > 0)
        ? {
            startValue: round(reserved[0].value),
            endValue: round(reserved[reserved.length - 1].value),
          }
        : null;

      const fmt = (n: number | null) => (n == null ? "n/a" : `${n >= 0 ? "+" : ""}${n}%`);
      const sharedCodes = sharedCodeFunds(
        listHoldings().filter((h) => !scope || h.bucketId === scope.bucketId),
      );
      return {
        ok: true as const,
        ...(sharedCodes.length > 0 ? { sharedCodes } : {}),
        hasData: true,
        range: r,
        startDate: first.date,
        endDate: last.date,
        startValue: round(first.value),
        endValue: round(last.value),
        moneyAdded,
        periodReturnPct,
        asOf,
        benchmarks,
        scope,
        ...(reservedCashLeftOut ? { reservedCashLeftOut } : {}),
        ...(noCost.funds.length > 0 && noCost.value.some((p) => p.value > 0)
          ? { noCostFunds: noCost.funds }
          : {}),
        message:
          `${scope ? `"${scope.name}" portfolio` : "Portfolio"} ${fmt(periodReturnPct)} over ${r} ` +
          `(${first.date}→${last.date}). ` +
          `Benchmarks: ${benchmarks.map((b) => `${b.label} ${fmt(b.returnPct)}`).join(", ")}.`,
      };
    },
  });

  const read_plan = tool({
    description:
      "Read the user's written investing plan (markdown) plus its parsed spine " +
      "sections (target, principles, risk, commitments) and any extra sections. " +
      "Use this before referencing or proposing changes to their plan, so you " +
      "don't duplicate something already there.",
    inputSchema: z.object({}),
    execute: async () => {
      const plan = getPlan();
      const markdown = plan?.markdown ?? "";
      const parsed = parsePlan(markdown);
      return {
        ok: true as const,
        hasPlan: markdown.trim().length > 0,
        markdown,
        spine: parsed.spine,
        extras: parsed.extras,
        selectedModelId: plan?.selectedModelId ?? null,
        message: markdown.trim()
          ? "Loaded the user's plan."
          : "The user hasn't written a plan yet — offer to help them start one.",
      };
    },
  });

  const read_journal = tool({
    description:
      "Read the user's investing journal entries. Optionally filter by kind " +
      "(note/decision/question/reading), a tag, and a since-date. Use this to " +
      "recall past decisions, open questions, or reading before answering.",
    inputSchema: z.object({
      kind: z.enum(JOURNAL_KINDS).optional().describe("Restrict to one entry kind."),
      tag: z.string().min(1).optional().describe("Only entries carrying this tag."),
      since: z
        .string()
        .optional()
        .describe("ISO date (e.g. '2026-01-01'); only entries created on/after it."),
      limit: z.number().int().positive().max(50).optional().describe("Max entries (default 20)."),
    }),
    execute: async ({ kind, tag, since, limit }) => {
      const rows = listJournalEntries({
        kind: kind as JournalKind | undefined,
        since,
        limit: tag ? undefined : (limit ?? 20),
      });
      const filtered = tag ? rows.filter((r) => (r.tags ?? []).includes(tag)) : rows;
      const sliced = tag ? filtered.slice(0, limit ?? 20) : filtered;
      return {
        ok: true as const,
        count: sliced.length,
        entries: sliced.map((r) => ({
          id: r.id,
          kind: r.kind,
          title: r.title,
          body: r.body,
          url: r.url ?? null,
          tags: r.tags ?? [],
          createdAt: r.createdAt,
          writtenBy:
            r.source === "connected_app"
              ? "a connected app, not the user"
              : r.source === "advisor_tool"
                ? "the AI chat Macrotide used to have, not the user"
                : "the user",
        })),
        message:
          sliced.length === 0
            ? "No matching journal entries."
            : `Found ${sliced.length} journal entr${sliced.length === 1 ? "y" : "ies"}.`,
      };
    },
  });

  // ─── fee-aware fund finder ─────────────────────────────────────────────────
  //
  // STANCE: Macrotide is an index-investing companion, not a stock picker. These
  // tools help the advisor answer "which low-fee fund gives me exposure X?" —
  // always proposing funds over individual stocks, always leading with fee as the
  // controllable edge. See docs/explanation/product-direction.md "How Macrotide
  // sees investing" for the full rationale. The descriptions below are deliberately
  // written to steer the model toward fee-first, index-first framing.

  const find_funds = tool({
    description:
      "Search the SEC-registered Thai mutual fund catalog and return the SHARE CLASSES " +
      "that match a TARGET EXPOSURE, sorted CHEAPEST FIRST by each class's own yearly fee " +
      "(TER). A feeder fund's master fund charges its own fee on top: each row adds it up " +
      "(all-in cost) where the master's fee is known and says so where it isn't. Pass " +
      "sortBy='all_in_cost' to rank on that total; never call a fund cheap on its own fee " +
      "alone when its master's fee isn't known. Each row is one fund under its best-matching " +
      "class, with its other classes below; every code is one a user can hold, with that class's own fee, tax wrapper " +
      "and dividend policy. Classes of a fund can charge very different fees, often " +
      "because one is sold only through a certain channel: the Thai class label says so " +
      "where the SEC data does, and the fund company's page settles who can buy it, so " +
      "never tell the user a class is open to them. Use this tool whenever the user asks 'which fund gives me [exposure]', " +
      "'what's the lowest-fee S&P 500 / global / bond fund', 'cheapest index fund', " +
      "'cheapest SSF equity fund', or needs a concrete fund recommendation. " +
      "The fee is THE controllable edge for an index investor — this tool names the " +
      "best-value option for any exposure. " +
      "Use indexOnly=true to restrict to passive/index-tracking funds (management " +
      "style PN or PM) — always prefer these when the user wants market-cap exposure. " +
      "For 'cheapest fund tracking X' questions, prefer trackingIndex over a free-text " +
      "query: it matches the exact index (catching feeder funds whose own name never " +
      "mentions it, and leaving out variants such as an equal-weight or momentum version), " +
      "restricts to index-style funds, and returns cheapest-first. " +
      "Use taxIncentive to find funds in a tax wrapper. RMF and Thai ESG purchases can " +
      "deduct from taxable income; SSF purchases no longer do. " +
      "Use regionFocus (e.g. 'us', 'china', 'emerging') or sectorFocus (e.g. 'gold', " +
      "'technology') to target a PRECISE exposure — preferred over a free-text query " +
      "when you know the region/theme. " +
      "Each fund that can invest abroad carries its stated currency-hedging policy: name it " +
      "when comparing funds on the same index, since a hedged and an unhedged one return " +
      "differently, and say it isn't known where it is 'unknown'; never infer it from the " +
      "fund's name. " +
      "IMPORTANT: Macrotide is an index-investing companion. When the user asks about " +
      "an individual stock or hot theme (e.g. 'should I buy NVIDIA'), do NOT use this " +
      "tool to find that stock — instead call find_funds for the closest low-fee " +
      "index or thematic fund that captures the same exposure, then explain why a " +
      "diversified fund beats picking a single name.",
    inputSchema: z.object({
      assetClass: z
        .enum(["equity", "bond", "alternative", "cash"])
        .optional()
        .describe(
          "Asset class filter. Use 'equity' for stock index funds, 'bond' for fixed-income, " +
            "'alternative' for REITs / gold / commodity funds, 'cash' for money-market.",
        ),
      indexOnly: z
        .boolean()
        .optional()
        .describe(
          "When true, restrict results to index / passive funds (management style PN or PM). " +
            "Always prefer this for market-cap exposure questions — index funds have lower fees " +
            "and no active management risk.",
        ),
      taxIncentive: z
        .enum(["SSF", "ThaiESG", "RMF"])
        .optional()
        .describe(
          "Filter by Thai tax wrapper. SSF = Super Savings Fund: new purchases NO LONGER deduct " +
            "(the deduction covered 2020–2024 purchases), so use it to look up funds a user holds, " +
            "never to pitch a deduction. ThaiESG = Thai ESG Fund (deducts up to 30% of income; " +
            "฿300,000 for 2024–2026 purchases). RMF = Retirement Mutual Fund (deducts up to 30% of " +
            "income within the ฿500,000 retirement cap). Mention the wrapper and its holding rules " +
            "when naming these funds.",
        ),
      region: z
        .enum(["foreign", "domestic", "mixed"])
        .optional()
        .describe(
          "What the fund's mandate allows, from the SEC: 'foreign' = focuses outside Thailand " +
            "(feeder funds, global index funds), 'domestic' = no foreign investment, 'mixed' = may " +
            "invest in both. Many 'mixed' funds hold mostly Thai assets, so for the widest Thai " +
            "list also check 'mixed'; the result says when some were left out.",
        ),
      trackingIndex: z
        .string()
        .optional()
        .describe(
          "The index the fund must TRACK (index-style funds only — actively managed funds " +
            "merely benchmarked against it are excluded). Use the canonical name: 'S&P 500', " +
            "'NASDAQ-100', 'SET50', 'SET50FF' (weighted by free float), 'SET100', 'MSCI World', " +
            "'MSCI ACWI', 'MSCI EM', 'Nikkei 225', 'CSI 300', 'Hang Seng China Enterprises', " +
            "'STOXX Europe 600'. A variant is its own index ('S&P 500 Momentum'); the result " +
            "names the variants it left out. Prefer this over query for 'cheapest fund " +
            "tracking X' — results come back cheapest-first.",
        ),
      regionFocus: z
        .string()
        .optional()
        .describe(
          "Specific geographic focus, FINER than `region` — match a precise exposure. Common " +
            "values: 'us', 'global', 'emerging', 'asia', 'japan', 'china', 'india', 'europe', " +
            "'vietnam', 'korea', 'asean', 'thailand'. Use this for 'cheapest US fund', 'a China " +
            "fund', etc. (preferred over a free-text query when you know the region).",
        ),
      sectorFocus: z
        .string()
        .optional()
        .describe(
          "Specific sector/theme focus. Common values: 'technology', 'healthcare', 'financials', " +
            "'energy', 'property' (REIT), 'gold', 'commodities'. Use for 'a tech fund', 'a gold " +
            "fund', etc.",
        ),
      query: z
        .string()
        .optional()
        .describe(
          "Free-text search against fund and share-class codes, fund names and " +
            "investment-policy text. Good for looking up a code, for finding funds by theme " +
            "(e.g. 'gold', 'REIT') or when no normalized index family fits. " +
            "NOTE: with a query, results are ranked by match relevance, not fee — use " +
            "trackingIndex for cheapest-index questions, and regionFocus/sectorFocus when you " +
            "know the region/theme. Combine with assetClass for best results.",
        ),
      sortBy: z
        .enum(["own_fee", "all_in_cost"])
        .optional()
        .describe(
          "'own_fee' (default): by the class's own fee. 'all_in_cost': by own fee plus the " +
            "master fund's fee; funds whose total isn't fully known, or rests on an old " +
            "figure, are listed after the rest and are not ranked against them. With a query " +
            "it reorders the best matches.",
        ),
      limit: z
        .number()
        .int()
        .positive()
        .max(30)
        .optional()
        .describe(
          "Max funds to return, each with its share classes (default 10). Keep this small — " +
            "present the top options.",
        ),
    }),
    // Model sees a compact one-line-per-fund view (#60); the UI gets the full list.
    toModelOutput: ({ output }) => ({
      type: "text" as const,
      value: shapeForModel.funds(output as FundsOutput),
    }),
    execute: async ({
      assetClass,
      indexOnly,
      taxIncentive,
      region,
      trackingIndex,
      regionFocus,
      sectorFocus,
      query,
      sortBy,
      limit,
    }) => {
      const filter: FindFundsFilter = {
        assetClass,
        indexOnly: indexOnly || !!trackingIndex?.trim(),
        taxIncentive,
        region,
        regionFocus: regionFocus?.trim().toLowerCase(),
        sectorFocus: sectorFocus?.trim().toLowerCase(),
        query,
        activeOnly: true,
        excludeFixedTerm: true,
        limit: limit ?? 10,
      };
      const index = trackingIndex?.trim() ? canonicalIndexName(trackingIndex) : null;
      const { funds, variants } = searchFunds(filter, index, sortBy ?? "own_fee");
      // A one-sided region leaves out the funds allowed to invest in both; say so.
      const mixedCount =
        region === "domestic" || region === "foreign"
          ? searchFunds(
              { ...filter, region: "mixed", limit: Number.MAX_SAFE_INTEGER },
              index,
              "own_fee",
            ).funds.length
          : 0;
      // A text query also matches loosely related funds, so its count would mislead.
      const leftOut = query?.trim()
        ? "funds"
        : `${mixedCount} fund${mixedCount === 1 ? "" : "s"} matching the other filters`;
      const regionNote =
        mixedCount > 0
          ? `Not in this list: ${leftOut} that may invest both in Thailand and abroad ` +
            "(region='mixed')."
          : null;
      const variantNote =
        variants.length > 0
          ? `Not in this list, as each tracks a different index: ${variants.join(", ")}.`
          : null;

      if (funds.length === 0) {
        return {
          ok: true as const,
          count: 0,
          funds: [],
          regionNote,
          variantNote,
          message:
            "No funds found for that filter. Try a broader query, drop the asset-class filter, " +
            "or relax the indexOnly / taxIncentive / region constraints." +
            (regionNote ? ` ${regionNote}` : "") +
            (variantNote ? ` ${variantNote}` : ""),
        };
      }

      const book = costBook(funds.map((f) => f.projId));
      const items = funds.map((f) => ({
        ...fundRow(f, book),
        // Only what differs between classes; the rest is the fund's, given above.
        otherClasses: f.otherClasses.map((c) => classRow(c, book)),
      }));

      // With a text query results arrive in RELEVANCE order, so items[0] is the
      // best match, not the cheapest — name the true lowest-TER class explicitly,
      // among those not flagged as closed to the public. Null when no fee is known.
      const cheapest = items
        .flatMap((i) => [i, ...i.otherClasses])
        .filter((c) => c.terPct != null && c.availability == null)
        .reduce<ReturnType<typeof classRow> | null>(
          (best, c) => (best?.terPct == null || (c.terPct as number) < best.terPct ? c : best),
          null,
        );
      const indexCount = items.filter((i) => i.isIndex).length;

      const contextNote =
        indexOnly && indexCount > 0
          ? `All ${indexCount} result${indexCount === 1 ? "" : "s"} are index/passive funds. `
          : indexCount > 0
            ? `${indexCount} of ${items.length} are index/passive funds (marked isIndex=true). `
            : "";

      const byTotal = sortBy === "all_in_cost";
      const ranked = items.filter((i) => isRankable(i.allInCost)).length;
      const unranked = items.length - ranked;
      const orderNote = byTotal
        ? unranked === 0
          ? "sorted by all-in cost, lowest first"
          : ranked === 0
            ? "NOT ranked by all-in cost, which isn't fully known for any of them; by own fee"
            : `the first ${ranked} sorted by all-in cost, lowest first; the last ${unranked} not ` +
              "ranked, as their total isn't fully known or is out of date"
        : query?.trim()
          ? "sorted by match relevance (NOT by fee)"
          : "sorted cheapest first by own fee";
      // The lowest total anyone can stand behind: every part known, current, and public.
      const cheapestTotal =
        items
          .flatMap((i) => [i, ...i.otherClasses])
          .filter((c) => isRankable(c.allInCost) && c.availability == null)
          .sort((a, b) => byAllInCost(a.allInCost, b.allInCost))[0] ?? null;
      const costNote =
        unranked > 0
          ? `All-in cost isn't fully known, or is out of date, for ${unranked} of ` +
            `${items.length}: don't call those cheap on their own fee alone.`
          : null;
      const hedgingNote = hedgingCostNote(items.map((i) => i.fxHedging));

      return {
        ok: true as const,
        count: funds.length,
        funds: items,
        cheapestAbbr: cheapest?.abbr ?? null,
        cheapestAllInAbbr: cheapestTotal?.abbr ?? null,
        ordering: orderNote,
        costNote,
        hedgingNote,
        costSources: COST_SOURCES,
        regionNote,
        variantNote,
        message:
          `Found ${funds.length} fund${funds.length === 1 ? "" : "s"} — ${orderNote}. ` +
          contextNote +
          (cheapest
            ? `Lowest own fee: ${cheapest.terLabel} (${cheapest.abbr}). ` +
              (cheapestTotal
                ? `Lowest all-in cost known: ${cheapestTotal.allInCost.totalPct}% p.a. ` +
                  `(${cheapestTotal.abbr}). `
                : "") +
              "Fee is the single most controllable factor in long-run return — " +
              "lead with the cheapest option that matches the target exposure. "
            : "No TER data available for these funds — suggest the user verify fees " +
              "on the fund factsheet before committing. ") +
          (costNote ? `${costNote} ` : "") +
          (hedgingNote ? `${hedgingNote} ` : "") +
          (regionNote ? `${regionNote} ` : "") +
          (variantNote ? `${variantNote} ` : "") +
          CLASS_ACCESS_NOTE,
      };
    },
  });

  const find_cheaper_alternatives = tool({
    description:
      "Given a fund the user already holds (by the share-class code in their portfolio, the " +
      "fund's own code or its SEC project id), find cheaper share classes with comparable " +
      "exposure IN THE SAME TAX WRAPPER — strictly lower TER than the held class, those known " +
      "to cost less in total first, then by fee, including a cheaper class of the same fund. Use this to surface the " +
      "'fee-creep' opportunity: 'you hold X at Y% TER; here are cheaper funds with the same " +
      "exposure.' When the held fund's index is known, only funds tracking that exact index " +
      "are offered. Each result says on what basis it is comparable: tell the user, above " +
      "all when it is only the same asset class and region, since what they hold can differ. " +
      "Each also says whether its whole yearly cost is known to be lower or only its own " +
      "fee, before the master fund's. Call read_portfolio first to see the user's holdings and " +
      "identify candidates. " +
      "Always present the fee delta prominently — it compounds against the user every year. " +
      "A class can be cheap because only some buyers or channels can get it: say the fund " +
      "company's page settles that, and never tell the user a class is open to them.",
    inputSchema: z.object({
      fundAbbr: z
        .string()
        .optional()
        .describe(
          "The fund code as held (e.g. 'K-USA-A(A)'). Pass the exact share-class code: " +
            "classes of one fund charge different fees. Provide this OR projId — not both.",
        ),
      projId: z
        .string()
        .optional()
        .describe("The SEC project id (e.g. 'M0017_2538'). Provide this OR fundAbbr — not both."),
      limit: z
        .number()
        .int()
        .positive()
        .max(10)
        .optional()
        .describe("Max alternatives to return (default 5)."),
    }),
    // Model sees a compact one-line-per-fund view (#60); the UI gets the full list.
    toModelOutput: ({ output }) => ({
      type: "text" as const,
      value: shapeForModel.cheaper(output as CheaperOutput),
    }),
    execute: async ({ fundAbbr, projId, limit }) => {
      const id = projId?.trim();
      const code = fundAbbr?.trim();
      if (!id && !code) {
        return {
          ok: false as const,
          count: 0,
          alternatives: [],
          message: "Provide either fundAbbr or projId.",
        };
      }

      const held = resolveFundClass(id ? { projId: id } : { ticker: code as string });
      if (!held) {
        return {
          ok: true as const,
          count: 0,
          alternatives: [],
          message:
            `Could not find a fund with ${id ? "project id" : "code"} "${id || code}" in the ` +
            "catalog. The daily SEC refresh may not have run yet, or the code may differ from " +
            "what's in the catalog. Look it up with find_funds and a query.",
        };
      }

      const ref = classRow(held.item);
      const reference = {
        referenceAbbr: ref.abbr,
        referenceTerPct: ref.terPct,
        referenceTerLabel: ref.terLabel,
        referenceNote: held.assumed
          ? `${id || code} has several share classes with their own fees; compared as ${ref.abbr}. ` +
            "Pass the exact class code held for an exact comparison."
          : null,
      };
      const noteTail = reference.referenceNote ? ` ${reference.referenceNote}` : "";

      if (ref.terPct == null) {
        return {
          ok: true as const,
          count: 0,
          alternatives: [],
          ...reference,
          message:
            `The fee of ${ref.abbr} is not published in the SEC data, so there is nothing to ` +
            `compare. Its fund company's factsheet has the figure.${noteTail}`,
        };
      }

      const tracks = trackedIndexes()[held.item.projId]?.name ?? null;
      const peers = getCheaperAlternatives(held.item, limit ?? 5);
      if (peers.length === 0) {
        return {
          ok: true as const,
          count: 0,
          alternatives: [],
          ...reference,
          message:
            `No cheaper alternatives found for ${ref.abbr} (${ref.terLabel}): nothing with a ` +
            `published fee ${tracks ? `tracks the ${tracks} index` : "has comparable exposure"} ` +
            `in the same tax wrapper for less.${noteTail}`,
        };
      }

      const book = costBook(peers.map((f) => f.projId));
      const items = peers.map((f) => ({
        ...fundRow(f, book),
        sameFund: f.projId === held.item.projId,
        basis: f.basis,
        comparableBecause: basisText(f.basis, tracks, held.item),
        cheaperInTotal: f.cheaperInTotal,
        /** A stated hedging policy that isn't the held fund's: the returns will differ. */
        hedgingDiffers: hedgingDiffers(held.item, f),
      }));
      const unsure = items.filter((i) => !i.cheaperInTotal).length;
      const hedgingNote = hedgingCostNote([
        held.item.investRegion === "domestic" ? null : held.item.fxHedgingPolicy,
        ...items.map((i) => i.fxHedging),
      ]);
      return {
        ok: true as const,
        count: items.length,
        alternatives: items,
        ...reference,
        referenceTracks: tracks,
        cheapestAlternativeAbbr: items[0].abbr,
        hedgingNote,
        message:
          `Found ${items.length} cheaper alternative${items.length === 1 ? "" : "s"} for ` +
          `${ref.abbr} (${ref.terLabel}) — all with a lower own fee. ` +
          `First: ${items[0].abbr} at ${items[0].terLabel} (${items[0].comparableBecause}). ` +
          (unsure > 0
            ? `For ${unsure} of them only the own fee is known to be lower: a master fund's fee ` +
              "is missing or the published fee is out of date, so the total may not be. "
            : "") +
          "Even a 0.5% TER difference compounds materially over a 10-year horizon — " +
          "present this as the fee-creep opportunity and offer to propose a switch. " +
          (hedgingNote ? `${hedgingNote} ` : "") +
          `${CLASS_ACCESS_NOTE}${noteTail}`,
      };
    },
  });

  const find_us_securities = tool({
    description:
      "Search the catalog of US-listed stocks & ETFs (the official Nasdaq directory) " +
      "by symbol or name, optionally filtered to ETFs or single stocks. Use this to " +
      "RESOLVE or DESCRIBE a US ticker the user mentions ('what is VOO', 'is QQQ a " +
      "stock or an ETF', 'find the Vanguard S&P 500 ETF', 'list US tech ETFs'), to " +
      "confirm a symbol before proposing a holding, or to browse US ETFs for a target " +
      "exposure. Returns symbol, name, type (stock/etf), listing exchange and, for an ETF " +
      "where its prospectus figure is on file, the expense ratio. " +
      "IMPORTANT: Macrotide is an index-investing companion. Prefer a broad, low-cost " +
      "ETF over a single stock — when the user asks about an individual US stock, you " +
      "can identify it here, but steer toward a diversified ETF that captures the same " +
      "exposure and explain why concentration in one name carries idiosyncratic risk. " +
      "For Thai mutual funds use find_funds instead; this tool is US-listed only and " +
      "does not carry tax wrappers or NAV.",
    inputSchema: z.object({
      query: z
        .string()
        .optional()
        .describe(
          "Free-text search over symbol (prefix) and name (contains). E.g. 'VOO', " +
            "'Vanguard', 'semiconductor'. Exact symbol matches rank first.",
        ),
      type: z
        .enum(["stock", "etf"])
        .optional()
        .describe("Restrict to 'etf' (preferred for diversified exposure) or 'stock'."),
      sort: z
        .enum(["symbol", "name"])
        .optional()
        .describe("Sort order — 'symbol' (default) or 'name'."),
      limit: z
        .number()
        .int()
        .positive()
        .max(30)
        .optional()
        .describe("Max securities to return (default 10). Keep small — present the top matches."),
    }),
    toModelOutput: ({ output }) => ({
      type: "text" as const,
      value: shapeForModel.usSecurities(output as UsSecuritiesOutput),
    }),
    execute: async ({ query, type, sort, limit }) => {
      const { items, total } = findUsSecurities({
        query,
        securityType: type,
        sort: sort ?? "symbol",
        limit: limit ?? 10,
      });

      if (items.length === 0) {
        return {
          ok: true as const,
          count: 0,
          securities: [],
          message:
            "No US securities found for that search. Check the symbol spelling, or drop the " +
            "stock/ETF type filter. Thai mutual funds aren't in this catalog — use find_funds.",
        };
      }

      const securities = items.map((s) => ({
        symbol: s.symbol,
        name: cleanUsSecurityName(s.name),
        type: s.securityType,
        exchange: s.exchange ?? null,
        currency: s.currency,
        /** % a year, from the ETF's US SEC prospectus; null for a stock or when not on file. */
        expenseRatioPct: s.securityType === "etf" ? etfFeePct(s.ter) : null,
        expenseRatioCheckedOn:
          s.securityType === "etf" && etfFeePct(s.ter) != null
            ? (s.terCheckedAt?.slice(0, 10) ?? null)
            : null,
      }));
      const etfCount = securities.filter((s) => s.type === "etf").length;

      return {
        ok: true as const,
        count: total,
        securities,
        message:
          `Found ${total} US-listed match${total === 1 ? "" : "es"}` +
          (total > securities.length ? ` (showing the first ${securities.length})` : "") +
          `. ${etfCount} of ${securities.length} are ETFs. ` +
          "Prefer a diversified ETF over a single stock for the same exposure; these are " +
          "US-listed, priced in USD, and shown in THB when held.",
      };
    },
  });

  return {
    read_portfolio,
    read_performance,
    read_plan,
    read_journal,
    find_funds,
    find_cheaper_alternatives,
    find_us_securities,
  };
}

export type AdvisorTools = ReturnType<typeof createAdvisorTools>;
