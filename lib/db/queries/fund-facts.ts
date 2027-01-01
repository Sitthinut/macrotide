// What a fund class costs and does, for someone choosing one: the all-in cost with the
// master fund's fee, buy and sell fees, hedging, returns, risk, size, minimums, and where
// its fee sits among similar classes. Read side only, over tables the nightly refresh
// fills; the rules for telling a real figure from a placeholder are in
// lib/market/fund-figures.ts.
//
// Every figure keeps its date. What isn't known is null with a reason, never a guess.

import "server-only";
import { and, eq, isNull, sql } from "drizzle-orm";
import {
  dateOnly,
  etfFeePct,
  FUND_UNITS_MATERIAL_PCT,
  fundUnitsPct,
  hedgeRatio,
  isStale,
  maxDrawdown,
  periodReturn,
  trackingError,
  transactionFee,
  yearsBetween,
} from "../../market/fund-figures";
import { ETF_BY_OTHER_NAME, fundNameKey, isUsCountry } from "../../market/fund-names";
import { quoteCacheKey } from "../../market/sources";
import { sameIndex, type TrackedIndex, trackedIndexOf } from "../../market/tracked-index";
import { getMarketDb } from "../context";
import { marketMemo } from "../market-memo";
import {
  feederMasterMap,
  fundAssetAllocation,
  fundBenchmarks,
  fundCatalog,
  fundFees,
  fundPerformance,
  fundSpecifications,
  fundStatistics,
  fundSubscriptionMinimums,
  fundTopHoldings,
  navHistory,
  usSecurities,
} from "../schema";
import type { ShareClassListItem } from "./funds";

const today = () => new Date().toISOString().slice(0, 10);

/** `proj_id IN (…)` with the ids as one bound value, so no list is too long for SQLite. */
const idsIn = (column: unknown, ids: readonly string[]) =>
  sql`${column} IN (SELECT value FROM json_each(${JSON.stringify([...new Set(ids)])}))`;

function groupBy<T>(rows: readonly T[], key: (row: T) => string): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const r of rows) {
    const list = out.get(key(r));
    if (list) list.push(r);
    else out.set(key(r), [r]);
  }
  return out;
}

// ─── what a fund tracks ──────────────────────────────────────────────────────

/** The exact index each active passive fund tracks, by proj_id; absent = not known. */
export function trackedIndexes(): Readonly<Record<string, TrackedIndex>> {
  return marketMemo("tracked indexes", () => {
    const db = getMarketDb();
    const passive = and(
      eq(fundCatalog.status, "active"),
      sql`${fundCatalog.managementStyle} IN ('PN', 'PM')`,
    );
    const benchmarks = groupBy(
      db
        .select({ projId: fundBenchmarks.projId, benchmark: fundBenchmarks.benchmark })
        .from(fundCatalog)
        .innerJoin(fundBenchmarks, eq(fundBenchmarks.projId, fundCatalog.projId))
        .where(passive)
        .orderBy(fundBenchmarks.projId, fundBenchmarks.groupSeq)
        .all(),
      (r) => r.projId,
    );
    const out: Record<string, TrackedIndex> = {};
    for (const f of db
      .select({
        projId: fundCatalog.projId,
        managementStyle: fundCatalog.managementStyle,
        indexFamily: fundCatalog.indexFamily,
        isFeederFund: fundCatalog.isFeederFund,
        feederMasterFund: fundCatalog.feederMasterFund,
      })
      .from(fundCatalog)
      .where(passive)
      .all()) {
      const index = trackedIndexOf({
        ...f,
        benchmarks: (benchmarks.get(f.projId) ?? []).map((b) => b.benchmark),
      });
      if (index) out[f.projId] = index;
    }
    return out;
  });
}

// ─── all-in cost ─────────────────────────────────────────────────────────────

/** The fee of the US ETF a feeder invests in. */
export interface MasterFee {
  symbol: string;
  /** Expense ratio, % a year. */
  feePct: number;
  /** The filing date of the prospectus the fee comes from. */
  filedOn: string | null;
  /** When Macrotide last read this ETF's prospectus filings. */
  checkedOn: string | null;
}

type MasterEtf = Omit<MasterFee, "feePct"> & { feePct: number | null };

/**
 * The US ETF each active feeder invests in, by proj_id, where it is certain: the master is
 * registered in the United States and its name is that of exactly one listed US ETF, or one
 * SEC's filings gave that ETF. A fund of the same name registered elsewhere is another fund
 * with another fee.
 */
function masterEtfs(): Readonly<Record<string, MasterEtf>> {
  return marketMemo("master ETFs", () => {
    const db = getMarketDb();
    const byName = new Map<string, MasterEtf | null>();
    const bySymbol = new Map<string, MasterEtf>();
    for (const e of db
      .select({
        symbol: usSecurities.symbol,
        name: usSecurities.name,
        ter: usSecurities.ter,
        filed: usSecurities.terFiledOn,
        checked: usSecurities.terCheckedAt,
      })
      .from(usSecurities)
      .where(and(eq(usSecurities.securityType, "etf"), eq(usSecurities.status, "active")))
      .all()) {
      const etf = {
        symbol: e.symbol,
        feePct: etfFeePct(e.ter),
        filedOn: dateOnly(e.filed),
        checkedOn: dateOnly(e.checked),
      };
      const key = fundNameKey(e.name);
      // Two securities under one name: neither can be told from the other.
      byName.set(key, byName.has(key) ? null : etf);
      bySymbol.set(e.symbol, etf);
    }
    const named = (name: string | null) => {
      const key = fundNameKey(name);
      return byName.has(key) ? byName.get(key) : bySymbol.get(ETF_BY_OTHER_NAME[key]);
    };
    const out: Record<string, MasterEtf> = {};
    for (const f of db
      .select({
        projId: fundCatalog.projId,
        master: fundCatalog.feederMasterFund,
        country: fundCatalog.feederFundCountry,
        mapped: feederMasterMap.masterName,
      })
      .from(fundCatalog)
      .leftJoin(feederMasterMap, eq(feederMasterMap.projId, fundCatalog.projId))
      .where(and(eq(fundCatalog.status, "active"), eq(fundCatalog.isFeederFund, true)))
      .all()) {
      if (!isUsCountry(f.country)) continue;
      const etf = named(f.master) ?? named(f.mapped);
      if (etf) out[f.projId] = etf;
    }
    return out;
  });
}

/** The US ETFs active feeder funds invest in, whether or not their fee is on file. */
export const feederMasterSymbols = (): string[] => [
  ...new Set(Object.values(masterEtfs()).map((e) => e.symbol)),
];

/** The master fund's fee for each active feeder it is known for, by proj_id. */
export function masterFees(): Readonly<Record<string, MasterFee>> {
  return marketMemo("master fees", () => {
    const out: Record<string, MasterFee> = {};
    for (const [projId, etf] of Object.entries(masterEtfs()))
      if (etf.feePct != null) out[projId] = { ...etf, feePct: etf.feePct };
    return out;
  });
}

/**
 * Active funds that aren't feeders but hold other funds, which charge fees of their own
 * that no source here adds up: by proj_id. A fund with no published asset breakdown is
 * among them, since nothing shows that it holds its securities itself.
 */
function fundsOfFunds(): Readonly<Record<string, true>> {
  return marketMemo("funds of funds", () => {
    const db = getMarketDb();
    const direct = and(eq(fundCatalog.status, "active"), eq(fundCatalog.isFeederFund, false));
    const out: Record<string, true> = {};
    for (const r of db
      .select({ projId: fundCatalog.projId })
      .from(fundCatalog)
      .innerJoin(fundSpecifications, eq(fundSpecifications.projId, fundCatalog.projId))
      .where(and(direct, eq(fundSpecifications.specCode, "FF")))
      .all())
      out[r.projId] = true;
    const breakdowns = groupBy(
      db
        .select({
          projId: fundCatalog.projId,
          assetName: fundAssetAllocation.assetName,
          assetRatio: fundAssetAllocation.assetRatio,
        })
        .from(fundCatalog)
        .leftJoin(fundAssetAllocation, eq(fundAssetAllocation.projId, fundCatalog.projId))
        .where(direct)
        .all(),
      (r) => r.projId,
    );
    for (const [projId, rows] of breakdowns)
      if (rows.every((r) => r.assetName == null) || fundUnitsPct(rows) >= FUND_UNITS_MATERIAL_PCT)
        out[projId] = true;
    return out;
  });
}

interface FeeRow {
  className: string;
  pct: number | null;
  asOf: string;
}

type TotalFees = Readonly<Record<string, readonly FeeRow[]>>;

/** The charged total fee of each class of these active funds and the date it applies from. */
function readTotalFees(projIds?: readonly string[]): TotalFees {
  const out: Record<string, FeeRow[]> = {};
  for (const r of getMarketDb()
    .select({
      projId: fundFees.projId,
      className: fundFees.fundClassName,
      pct: fundFees.actualRatePct,
      asOf: fundFees.periodStart,
    })
    .from(fundCatalog)
    .innerJoin(
      fundFees,
      and(
        eq(fundFees.projId, fundCatalog.projId),
        eq(fundFees.feeType, "total_expense"),
        isNull(fundFees.periodEnd),
      ),
    )
    .where(
      and(
        eq(fundCatalog.status, "active"),
        projIds ? idsIn(fundCatalog.projId, projIds) : undefined,
      ),
    )
    .all()) {
    const list = out[r.projId] ?? [];
    out[r.projId] = list;
    list.push(r);
  }
  return out;
}

/** {@link readTotalFees} for the whole catalog, by proj_id. */
const currentTotalFees = (): TotalFees => marketMemo("current total fees", () => readTotalFees());

/**
 * The date a class's fee applies from. Taken only from an open row of the class that
 * states the same fee, so it never gets another filing's or another class's date; null
 * when there is none. A single-class fund ("main") owns every row of its fund.
 */
function feeDate(c: ShareClassListItem, fees: ReturnType<typeof currentTotalFees>): string | null {
  if (c.ter == null) return null;
  const rows = (fees[c.projId] ?? []).filter((r) => r.pct === c.ter);
  const own = rows.filter((r) => r.className === c.className);
  const mine = own.length === 0 && c.className === "main" ? rows : own;
  const dates = mine.map((r) => r.asOf).sort();
  return dateOnly(dates.at(-1));
}

export type CostStatus =
  /** Every fee inside it is known. */
  | "complete"
  /** The class has no published fee. */
  | "own-fee-unknown"
  /** A feeder whose master fund's fee isn't on file. */
  | "master-fee-unknown"
  /** It holds other funds, or may, and their fees aren't on file. */
  | "held-funds-fees-unknown";

/** What holding a class costs a year, in its parts. */
export interface AllInCost {
  /** Own fee plus the master's, % a year; null unless every part is known. */
  totalPct: number | null;
  status: CostStatus;
  ownFeePct: number | null;
  /** The date the own fee applies from (the factsheet's). */
  ownFeeAsOf: string | null;
  masterFund: string | null;
  masterFee: MasterFee | null;
  /** The own fee is over half a year old, or its date isn't known. */
  stale: boolean;
}

/** Where the parts of an {@link AllInCost} come from. */
export const COST_SOURCES = {
  ownFee:
    "Thai SEC factsheet feed: the total fee and expenses actually charged, VAT included. It doesn't include a master fund's own fee.",
  masterFee:
    "The master ETF's US SEC prospectus: total annual operating expenses, before any fee waiver.",
} as const;

/** The reads a cost is built from. Take it once to cost many classes. */
export interface CostBook {
  masterFees: ReturnType<typeof masterFees>;
  fundsOfFunds: ReturnType<typeof fundsOfFunds>;
  totalFees: TotalFees;
  today: string;
}

/** Pass the few funds to be costed when they are known: the whole fee table is far larger. */
export function costBook(projIds?: readonly string[]): CostBook {
  return {
    masterFees: masterFees(),
    fundsOfFunds: fundsOfFunds(),
    totalFees: projIds ? readTotalFees(projIds) : currentTotalFees(),
    today: today(),
  };
}

export function allInCost(c: ShareClassListItem, book: CostBook = costBook([c.projId])): AllInCost {
  const own = c.ter;
  const ownFeeAsOf = feeDate(c, book.totalFees);
  const masterFee = c.isFeederFund ? (book.masterFees[c.projId] ?? null) : null;
  // A passive or active FEEDER style without the feeder flag still invests through a fund.
  const throughFunds =
    !c.isFeederFund &&
    (c.managementStyle === "PN" || c.managementStyle === "AN" || !!book.fundsOfFunds[c.projId]);
  const status: CostStatus =
    own == null
      ? "own-fee-unknown"
      : c.isFeederFund && !masterFee
        ? "master-fee-unknown"
        : throughFunds
          ? "held-funds-fees-unknown"
          : "complete";
  return {
    totalPct:
      status === "complete" && own != null
        ? Math.round((own + (masterFee?.feePct ?? 0)) * 1e4) / 1e4
        : null,
    status,
    ownFeePct: own,
    ownFeeAsOf,
    masterFund: c.isFeederFund ? c.feederMasterFund : null,
    masterFee,
    // Not the master's: an ETF prospectus is yearly, and its fee is kept until it changes.
    stale: own != null && isStale(ownFeeAsOf, book.today),
  };
}

/** A total that can be ranked against others: every part known, and none of it old. */
export const isRankable = (
  cost: AllInCost,
): cost is AllInCost & { totalPct: number; ownFeePct: number } =>
  cost.totalPct != null && !cost.stale;

/** Known, current totals cheapest first; then the rest by own fee, which says less. */
export function byAllInCost(a: AllInCost, b: AllInCost): number {
  const ra = isRankable(a);
  const rb = isRankable(b);
  if (ra !== rb) return ra ? -1 : 1;
  if (ra && rb) return a.totalPct - b.totalPct;
  return (a.ownFeePct ?? Number.POSITIVE_INFINITY) - (b.ownFeePct ?? Number.POSITIVE_INFINITY);
}

// ─── fee rank among similar classes ──────────────────────────────────────────

/** Fewer than this many fees, or funds, is too few to say where one sits. */
export const MIN_RANK_CLASSES = 5;
export const MIN_RANK_FUNDS = 3;

export type FeeRank =
  | {
      /** 1 = the lowest fee in the group. Classes on the same fee share a position. */
      position: number;
      /** Classes in the group with a current published fee, this one included. */
      of: number;
      funds: number;
      /** Others in the group on exactly this fee. */
      tied: number;
      /** Classes left out because their fee is unpublished or old. */
      withoutFee: number;
      /** Who is in the group, in words. */
      group: string;
      medianPct: number;
    }
  | { position: null; group: string | null; reason: string };

/**
 * How a fund says it is run. Null = the SEC data doesn't say: "other" and a missing style
 * are not "actively managed", though the screener's facet files them together.
 */
export function statedStyle(
  managementStyle: string | null,
): "index" | "active" | "enhanced index" | null {
  switch (managementStyle) {
    case "PN":
    case "PM":
      return "index";
    case "AM":
    case "AN":
      return "active";
    case "SM":
      return "enhanced index";
    default:
      return null;
  }
}

/** The group a class is compared with: same exposure, same tax wrapper. */
export function similarGroup(
  c: ShareClassListItem,
  indexes: ReturnType<typeof trackedIndexes> = trackedIndexes(),
): { key: string; label: string } | null {
  if (c.isFixedTerm) return null;
  const wrapper = c.taxIncentiveType ? `${c.taxIncentiveType} classes` : "classes";
  const tail = `|${c.taxIncentiveType ?? ""}`;
  const outside = c.taxIncentiveType ? "" : ", outside any tax wrapper";
  if (c.indexType === "index") {
    const index = indexes[c.projId];
    if (index)
      return {
        key: `index:${index.name.toLowerCase()}${tail}`,
        label: `${wrapper} tracking the ${index.name} index${outside}`,
      };
    // A passive feeder tracks whatever its master does, named here or not.
    const master = c.isFeederFund ? fundNameKey(c.feederMasterFund) : "";
    return master
      ? {
          key: `master:${master}${tail}`,
          label: `${wrapper} that invest in the same master fund${outside}`,
        }
      : null;
  }
  // Leveraged, inverse, buy-and-hold and "other" funds can hold anything, so sharing a
  // region says little about them.
  const style = statedStyle(c.managementStyle);
  if (!style) return null;
  if (!c.assetClass || !c.investRegion) return null;
  // Gold and oil are the same everywhere; anything else needs a region to be comparable.
  const placeless = c.sectorFocus === "gold" || c.sectorFocus === "commodities";
  if (!c.regionFocus && !placeless) return null;
  if (c.assetClass === "alternative" && !c.sectorFocus) return null;
  const words = [
    c.regionFocus ? `${c.regionFocus} region` : null,
    c.sectorFocus ? `${c.sectorFocus} focus` : null,
    c.investRegion === "mixed" ? "may invest in Thailand and abroad" : null,
  ].filter(Boolean);
  return {
    key: [style, c.assetClass, c.investRegion, c.regionFocus, c.sectorFocus].join("|") + tail,
    label: `${style === "active" ? "actively managed" : style} ${c.assetClass} ${wrapper} (${words.join(", ")})${outside}`,
  };
}

const isPublic = (c: ShareClassListItem) =>
  c.retailTier === "retail" && (c.investorType == null || c.investorType === "retail");

/**
 * Where a class's own fee sits among classes of the same exposure and tax wrapper that
 * are sold to the public. `peersOf` gives the classes a class could be similar to, with a
 * published fee or not (`similarCandidates` in funds.ts).
 */
export function feeRanks(
  items: readonly ShareClassListItem[],
  peersOf: (c: ShareClassListItem) => readonly ShareClassListItem[],
): Map<string, FeeRank> {
  const now = today();
  const indexes = trackedIndexes();
  const fees = currentTotalFees();
  const isCurrent = (c: ShareClassListItem) => c.ter != null && !isStale(feeDate(c, fees), now);
  const out = new Map<string, FeeRank>();
  for (const c of items) {
    const group = similarGroup(c, indexes);
    const reason = !group
      ? "what it holds isn't clear enough in the SEC data to say what is similar"
      : c.ter == null
        ? "its own fee isn't published"
        : !isCurrent(c)
          ? "its published fee is over half a year old"
          : !isPublic(c)
            ? "it isn't sold to the general public"
            : null;
    if (!group || reason) {
      out.set(c.ticker, { position: null, group: group?.label ?? null, reason: reason ?? "" });
      continue;
    }
    const members = peersOf(c).filter(
      (p) => isPublic(p) && similarGroup(p, indexes)?.key === group.key,
    );
    const priced = members.filter(isCurrent);
    const funds = new Set(priced.map((m) => m.projId)).size;
    if (priced.length < MIN_RANK_CLASSES || funds < MIN_RANK_FUNDS) {
      out.set(c.ticker, {
        position: null,
        group: group.label,
        reason:
          `too few similar classes have a current fee (${priced.length}, from ` +
          `${funds} fund${funds === 1 ? "" : "s"})`,
      });
      continue;
    }
    const sorted = priced.map((m) => m.ter as number).sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    const median = sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
    out.set(c.ticker, {
      position: 1 + sorted.filter((f) => f < (c.ter as number)).length,
      of: sorted.length,
      funds,
      tied: sorted.filter((f) => f === c.ter).length - 1,
      withoutFee: members.length - priced.length,
      group: group.label,
      medianPct: Math.round(median * 1e4) / 1e4,
    });
  }
  return out;
}

// ─── the facts of one class ──────────────────────────────────────────────────

/** A figure and the factsheet date it belongs to. */
export interface Dated<T> {
  value: T;
  asOf: string | null;
  /** Over half a year old. */
  stale?: true;
}

export interface FundFacts {
  /** Set when the fund no longer exists: its figures are its last ones. */
  closed: { on: string | null } | null;
  cost: AllInCost;
  tradingFees: {
    /** % of the money put in / taken out; 0 = not charged, null = not known. */
    buyPct: number | null;
    sellPct: number | null;
    /** The most the prospectus allows. */
    buyMaxPct: number | null;
    sellMaxPct: number | null;
    asOf: string | null;
    stale?: true;
  } | null;
  hedging: {
    /** The fund's stated rule; null when it can't invest abroad. */
    policy: string | null;
    /** Share of the foreign currency hedged on the factsheet date, %. */
    ratioPct: Dated<number> | null;
  };
  returns: {
    asOf: string | null;
    stale?: true;
    /** % over 1 year; % a year over 3 and 5. */
    fund: { y1: number | null; y3: number | null; y5: number | null };
    benchmark: { y1: number | null; y3: number | null; y5: number | null };
  } | null;
  /** % a year; the feed doesn't state the period it covers. */
  trackingErrorPct: Dated<number> | null;
  /** Largest fall over the last 5 years, or since the start of a younger fund, %. */
  maxDrawdownPct: Dated<number> | null;
  /** The declared benchmark, as written. */
  benchmarks: string[];
  benchmarkAsOf: string | null;
  tracks: TrackedIndex | null;
  /** The day the fund was registered, as its factsheet has it; a class can be newer. */
  startedOn: string | null;
  ageYears: number | null;
  /** Net assets of this class, baht. */
  classSizeThb: Dated<number> | null;
  /** All of the fund's classes together; null when a class's size is missing. */
  fundSizeThb: Dated<number> | null;
  /** Smallest first and next purchase; 0 = the factsheet sets none, null = not reported. */
  minimums: {
    first: number | null;
    next: number | null;
    currency: string | null;
    asOf: string | null;
    stale?: true;
  } | null;
  topHoldings: { name: string; pct: number | null }[];
  topHoldingsAsOf: string | null;
}

const PERF_FUND = "ผลตอบแทนกองทุนรวม";
const PERF_BENCHMARK = "ผลตอบแทนตัวชี้วัด";
const PERF_YEARS = [
  ["y1", "1 year", 1],
  ["y3", "3 years", 3],
  ["y5", "5 years", 5],
] as const;

const staleMark = (asOf: string | null, now: string) =>
  isStale(asOf, now) ? { stale: true as const } : {};

function dated<T>(value: T | null, asOf: string | null, now: string): Dated<T> | null {
  return value == null ? null : { value, asOf, ...staleMark(asOf, now) };
}

/** Latest net assets per class of these funds, from the NAV history. */
function classSizes(classes: readonly { projId: string; ticker: string }[]) {
  const keys = classes.map((c) => quoteCacheKey("thai_mutual_fund", c.ticker));
  // The partial AUM index answers each code in one seek; a GROUP BY would scan them all.
  const rows = getMarketDb().all(
    sql`SELECT k.value AS key, nh.net_asset AS size, nh.date AS date
        FROM json_each(${JSON.stringify(keys)}) k
        JOIN ${navHistory} nh ON nh.ticker = k.value AND nh.date = (
          SELECT x.date FROM ${navHistory} x
          WHERE x.ticker = k.value AND x.net_asset IS NOT NULL
          ORDER BY x.date DESC LIMIT 1)`,
  ) as { key: string; size: number; date: string }[];
  return new Map(rows.filter((r) => r.size > 0).map((r) => [r.key, r]));
}

/**
 * Everything stored about these classes, by class code. A figure is taken only from a row
 * of the class itself: another class of the fund can hedge, charge and return
 * differently. `siblings` lists each fund's live classes, for the fund's total size.
 */
export function getFundFacts(
  items: readonly ShareClassListItem[],
  siblings: ReadonlyMap<string, readonly { ticker: string }[]>,
): Map<string, FundFacts> {
  const out = new Map<string, FundFacts>();
  if (items.length === 0) return out;
  const db = getMarketDb();
  const now = today();
  const ids = items.map((c) => c.projId);
  const classKey = (projId: string, className: string) => `${projId} ${className}`;

  const book = costBook(ids);
  const indexes = trackedIndexes();
  const lives = new Map(
    db
      .select({
        projId: fundCatalog.projId,
        initDate: fundCatalog.initDate,
        regisDate: fundCatalog.regisDate,
        cancelDate: fundCatalog.cancelDate,
        status: fundCatalog.status,
      })
      .from(fundCatalog)
      .where(idsIn(fundCatalog.projId, ids))
      .all()
      .map((r) => [r.projId, r]),
  );
  const fees = groupBy(
    db
      .select()
      .from(fundFees)
      .where(
        and(
          idsIn(fundFees.projId, ids),
          sql`${fundFees.feeType} IN ('front_end', 'back_end')`,
          isNull(fundFees.periodEnd),
        ),
      )
      .all(),
    (r) => classKey(r.projId, r.fundClassName),
  );
  const stats = new Map(
    db
      .select()
      .from(fundStatistics)
      .where(idsIn(fundStatistics.projId, ids))
      .all()
      .map((r) => [classKey(r.projId, r.fundClassName), r]),
  );
  const perf = groupBy(
    db
      .select()
      .from(fundPerformance)
      .where(
        and(
          idsIn(fundPerformance.projId, ids),
          sql`${fundPerformance.performanceTypeDesc} IN (${PERF_FUND}, ${PERF_BENCHMARK})`,
        ),
      )
      .all(),
    (r) => classKey(r.projId, r.fundClassName),
  );
  const minimums = new Map(
    db
      .select()
      .from(fundSubscriptionMinimums)
      .where(idsIn(fundSubscriptionMinimums.projId, ids))
      .all()
      .map((r) => [classKey(r.projId, r.fundClassName), r]),
  );
  const benchmarks = groupBy(
    db
      .select()
      .from(fundBenchmarks)
      .where(idsIn(fundBenchmarks.projId, ids))
      .orderBy(fundBenchmarks.groupSeq)
      .all(),
    (r) => r.projId,
  );
  const holdings = groupBy(
    db
      .select()
      .from(fundTopHoldings)
      .where(idsIn(fundTopHoldings.projId, ids))
      .orderBy(sql`${fundTopHoldings.assetRatio} DESC`)
      .all(),
    (r) => r.projId,
  );
  const family = (c: ShareClassListItem) => siblings.get(c.projId) ?? [c];
  const sizes = classSizes(
    items.flatMap((c) => family(c).map((s) => ({ projId: c.projId, ticker: s.ticker }))),
  );
  const sizeOf = (ticker: string) => sizes.get(quoteCacheKey("thai_mutual_fund", ticker));

  for (const c of items) {
    const key = classKey(c.projId, c.className);
    const latest = (type: string) =>
      (fees.get(key) ?? [])
        .filter((f) => f.feeType === type)
        .sort((a, b) => b.periodStart.localeCompare(a.periodStart))[0];
    const front = latest("front_end");
    const back = latest("back_end");
    const feesAsOf = dateOnly((front ?? back)?.periodStart);
    const published = c.ter != null;

    const stat = stats.get(key);
    const statAsOf = dateOnly(stat?.startDate);

    const perfRows = perf.get(key) ?? [];
    const perfAsOf = dateOnly(perfRows[0]?.startDate);
    const life = lives.get(c.projId);
    // Factsheets give the registration date as the fund's start; `init_date` comes before it.
    const start = dateOnly(life?.regisDate);
    const readReturns = (type: string) => {
      const r = { y1: null, y3: null, y5: null } as {
        y1: number | null;
        y3: number | null;
        y5: number | null;
      };
      for (const [field, period, years] of PERF_YEARS) {
        const row = perfRows.find(
          (p) => p.performanceTypeDesc === type && p.referencePeriod === period,
        );
        r[field] = periodReturn(row?.performanceValue, years, row?.startDate, life?.initDate);
      }
      return r;
    };
    const fundReturns = readReturns(PERF_FUND);
    const hasReturns = Object.values(fundReturns).some((v) => v != null);

    const min = minimums.get(key);
    const minAsOf = dateOnly(min?.startDate);

    const own = sizeOf(c.ticker);
    const all = family(c).map((s) => sizeOf(s.ticker));
    const known = all.flatMap((s) => (s ? [s] : []));
    const oldest = known.map((s) => s.date).sort()[0] ?? null;

    const marks = benchmarks.get(c.projId) ?? [];
    const top = holdings.get(c.projId) ?? [];
    out.set(c.ticker, {
      closed: life?.status === "active" ? null : { on: dateOnly(life?.cancelDate) },
      cost: allInCost(c, book),
      tradingFees:
        front || back
          ? {
              buyPct: transactionFee(front?.actualRatePct, published),
              sellPct: transactionFee(back?.actualRatePct, published),
              buyMaxPct: transactionFee(front?.rateCeilingPct, true),
              sellMaxPct: transactionFee(back?.rateCeilingPct, true),
              asOf: feesAsOf,
              ...staleMark(feesAsOf, now),
            }
          : null,
      hedging: {
        policy: c.investRegion === "domestic" ? null : (c.fxHedgingPolicy ?? "unknown"),
        ratioPct:
          c.investRegion === "domestic"
            ? null
            : dated(hedgeRatio(stat?.fxHedgingRatio, c.fxHedgingPolicy), statAsOf, now),
      },
      returns: hasReturns
        ? {
            asOf: perfAsOf,
            ...staleMark(perfAsOf, now),
            fund: fundReturns,
            benchmark: readReturns(PERF_BENCHMARK),
          }
        : null,
      trackingErrorPct: dated(trackingError(stat?.trackingError), statAsOf, now),
      maxDrawdownPct: dated(maxDrawdown(stat?.maximumDrawdown), statAsOf, now),
      benchmarks: [...new Set(marks.map((b) => b.benchmark))],
      benchmarkAsOf: dateOnly(marks[0]?.startDate),
      tracks: indexes[c.projId] ?? null,
      startedOn: start,
      ageYears: yearsBetween(start, now),
      classSizeThb: own ? dated(own.size, dateOnly(own.date), now) : null,
      fundSizeThb:
        known.length === all.length && known.length > 0
          ? dated(
              known.reduce((sum, s) => sum + s.size, 0),
              dateOnly(oldest),
              now,
            )
          : null,
      minimums:
        min && (min.minimumSubIpo != null || min.minimumSub != null)
          ? {
              // Sent as 0 where the factsheet says there is no minimum.
              first: min.minimumSubIpo,
              next: min.minimumSub,
              currency: min.minimumSubCur?.trim() || min.minimumSubIpoCur?.trim() || null,
              asOf: minAsOf,
              ...staleMark(minAsOf, now),
            }
          : null,
      topHoldings: top
        .filter((h) => h.assetName)
        .slice(0, 5)
        .map((h) => ({ name: (h.assetName as string).trim(), pct: h.assetRatio })),
      topHoldingsAsOf: dateOnly(top[0]?.startDate),
    });
  }
  return out;
}

/** Two funds known to follow the same thing, and how that is known. */
export function sameTracking(
  a: ShareClassListItem,
  b: ShareClassListItem,
  indexes: ReturnType<typeof trackedIndexes> = trackedIndexes(),
): "same-index" | "same-master" | null {
  if (sameIndex(indexes[a.projId]?.name, indexes[b.projId]?.name)) return "same-index";
  const master = (c: ShareClassListItem) => (c.isFeederFund ? fundNameKey(c.feederMasterFund) : "");
  return master(a) && master(a) === master(b) ? "same-master" : null;
}
