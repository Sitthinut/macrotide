// Fund-catalog queries — the shared contract over `fund_catalog` + `fund_fees`.
//
// Write side (ingestion): the daily SEC refresh job upserts funds and their fee
// time-series. Read side (consumers): the advisor / MCP fund tools, the fee check and
// the Select UI list/filter share classes and compare current fees.
//
// "Current fee" = the most recent record for a fee type: prefer the open period
// (`periodEnd IS NULL`), else the latest `periodStart`. We resolve this in JS
// after a per-fund fetch rather than in SQL — catalog scale is a few thousand
// funds on a single-VM SQLite, so clarity beats a window-function query here.

import "server-only";
import {
  and,
  desc,
  eq,
  getTableColumns,
  inArray,
  isNotNull,
  isNull,
  not,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import {
  classifyInvestorType,
  indexTypeFromManagementStyle,
  taxWrapperOf,
} from "../../market/fund-classify";
import { TER_FEE_TYPE } from "../../market/fund-fees";
import {
  type AccessTier,
  browseTiers,
  isTierBuyable,
  type RetailTier,
  retailTier,
} from "../../market/retail-tier";
import {
  compareClassesForList,
  ownFee,
  pickDefaultClass,
  publishedFee,
} from "../../market/share-class-select";
import {
  type QuoteSource,
  quoteCacheKey,
  retiredClassTicker,
  tickerKey,
} from "../../market/sources";
import { type DatedFund, fundWindows } from "../../portfolio/fund-windows";
import { searchFundIds, searchFundIdsScored } from "../../search/fund-index";
import { getMarketDb } from "../context";
import { marketMemo } from "../market-memo";
import {
  fundCatalog,
  fundCodeClaims,
  fundFees,
  fundQuotes,
  fundShareClasses,
  navHistory,
  usSecurities,
} from "../schema";
import { allInCost, costBook, sameTracking, trackedIndexes } from "./fund-facts";
import {
  type LiveShareClass,
  listShareClassesByProj,
  listShareClassesByProjs,
} from "./share-classes";

export type Fund = typeof fundCatalog.$inferSelect;
export type FundInsert = typeof fundCatalog.$inferInsert;
export type FundFee = typeof fundFees.$inferSelect;
export type FundFeeInsert = typeof fundFees.$inferInsert;

// ─── write side (refresh job) ───────────────────────────────────────────────

/** Insert or update one fund. Touches `updatedAt` on conflict. */
export function upsertFund(input: FundInsert): Fund {
  return getMarketDb()
    .insert(fundCatalog)
    .values(input)
    .onConflictDoUpdate({
      target: fundCatalog.projId,
      set: {
        abbrName: input.abbrName,
        thaiName: input.thaiName,
        englishName: input.englishName,
        amcName: input.amcName,
        fundType: input.fundType,
        policyDesc: input.policyDesc,
        assetClass: input.assetClass,
        riskSpectrum: input.riskSpectrum,
        policyDescTh: input.policyDescTh,
        managementStyle: input.managementStyle,
        taxIncentiveType: input.taxIncentiveType,
        distributionPolicy: input.distributionPolicy,
        investRegion: input.investRegion,
        isFeederFund: input.isFeederFund ?? false,
        feederMasterFund: input.feederMasterFund,
        feederFundCountry: input.feederFundCountry,
        investmentPolicyDesc: input.investmentPolicyDesc,
        fxHedgingPolicy: input.fxHedgingPolicy,
        isFixedTerm: input.isFixedTerm ?? false,
        termYears: input.termYears,
        termMonths: input.termMonths,
        termDays: input.termDays,
        initDate: input.initDate,
        regisDate: input.regisDate,
        cancelDate: input.cancelDate,
        isinCode: input.isinCode,
        aum: input.aum,
        aumDate: input.aumDate,
        secStatus: input.secStatus,
        status: input.status ?? "active",
        projRetailType: input.projRetailType,
        updatedAt: sql`(CURRENT_TIMESTAMP)`,
      },
    })
    .returning()
    .get();
}

/** Derived facet columns (see lib/market/fund-facets.ts), updated by the transform. */
export interface FundFacetsUpdate {
  regionFocus: string | null;
  regionFocusSource: string | null;
  sectorFocus: string | null;
  indexFamily: string | null;
  /** Raw AIMC peer-group code from the frozen snapshot (null = unclassified). */
  aimcCategory: string | null;
}

/**
 * Batch-update the derived facet columns. Separate from upsertFund because the
 * facets depend on MORE than the profile (benchmarks + names + policy text), so
 * the transform computes them after the benchmark table is derived. One
 * transaction for the whole catalog (~9k updates, milliseconds on SQLite).
 */
export function updateFundFacets(updates: Array<{ projId: string } & FundFacetsUpdate>): void {
  if (updates.length === 0) return;
  const db = getMarketDb();
  db.transaction((tx) => {
    for (const u of updates) {
      tx.update(fundCatalog)
        .set({
          regionFocus: u.regionFocus,
          regionFocusSource: u.regionFocusSource,
          sectorFocus: u.sectorFocus,
          indexFamily: u.indexFamily,
          aimcCategory: u.aimcCategory,
        })
        .where(eq(fundCatalog.projId, u.projId))
        .run();
    }
  });
}

/**
 * Upsert a batch of fee rows in a single transaction. The composite PK
 * (projId, fundClassName, feeTypeRaw, periodStart) makes this idempotent, so a
 * re-run of the same day's data is a no-op rather than a duplicate.
 */
export function upsertFundFees(rows: FundFeeInsert[]): void {
  if (rows.length === 0) return;
  const db = getMarketDb();
  db.transaction((tx) => {
    for (const row of rows) {
      tx.insert(fundFees)
        .values(row)
        .onConflictDoUpdate({
          target: [
            fundFees.projId,
            fundFees.fundClassName,
            fundFees.feeTypeRaw,
            fundFees.periodStart,
          ],
          set: {
            feeType: row.feeType,
            rateCeilingPct: row.rateCeilingPct,
            actualRatePct: row.actualRatePct,
            periodEnd: row.periodEnd,
            prospectusType: row.prospectusType,
            lastUpdDate: row.lastUpdDate,
          },
        })
        .run();
    }
  });

  // Keep the derived fund_catalog.current_ter cache in sync with the fees just
  // written, so findFunds can sort/annotate by TER without touching the full
  // fee history. Picks the current total_expense row (open period first, then
  // newest start) for exactly the funds in `rows`.
  //
  // A multi-class fund publishes one total_expense row PER class in the same
  // open period, so the period sort alone leaves a tie that SQLite breaks
  // arbitrarily — and a single fee-waived special class (e.g. a `-X` at 0.011%
  // beside a `-A` retail class at 1.964%) could win, dragging the whole family
  // to the top of the cheapest-TER-first screener under a fee no retail buyer
  // pays. So pick the class the screener actually leads with: join the share
  // classes, drop the ones individuals can't buy (institutional / insurance),
  // and break the period tie by the same audience tier compareClassesForList
  // uses (retail → unknown → restricted), then a deterministic class name.
  //
  // Only the rate actually charged counts. The SEC sends 0 for a class with no figure
  // yet (a new fund, or the `main` placeholder beside the real classes), so NULLIF
  // makes that "no published fee". The prospectus maximum never stands in for it: it
  // is the legal cap, often several times the charge, not a fee anyone pays.
  const projIds = [...new Set(rows.map((r) => r.projId))];
  db.run(sql`
    UPDATE ${fundCatalog} SET current_ter = (
      SELECT NULLIF(${fundFees.actualRatePct}, 0)
      FROM ${fundFees}
      LEFT JOIN ${fundShareClasses}
        ON ${fundShareClasses.projId} = ${fundFees.projId}
       AND ${fundShareClasses.className} = ${fundFees.fundClassName}
      WHERE ${fundFees.projId} = ${fundCatalog.projId}
        AND ${fundFees.feeType} = ${TER_FEE_TYPE}
        AND (${fundShareClasses.investorType} IS NULL
             OR ${fundShareClasses.investorType} NOT IN ('institutional', 'insurance'))
      ORDER BY
        (${fundFees.periodEnd} IS NULL) DESC,
        ${fundFees.periodStart} DESC,
        CASE
          WHEN ${fundShareClasses.investorType} = 'retail' THEN 0
          WHEN ${fundShareClasses.investorType} IS NULL THEN 1
          ELSE 2
        END,
        ${fundFees.fundClassName}
      LIMIT 1
    )
    WHERE ${fundCatalog.projId} IN (${sql.join(
      projIds.map((p) => sql`${p}`),
      sql`, `,
    )})
  `);
}

// ─── read side (fund tools, fee check, Select UI) ─────────────────────────────────

// The screener/finder never reads the fund's long-form policy text, so its
// catalog query omits `investment_policy_desc` (a ~5KB HTML blob per row). For
// the ~2k-row browse expansion that single column dominated the scan — dropping
// it cuts the catalog read ~10× (queries flow through `CATALOG_LIST_COLUMNS`).
const { investmentPolicyDesc: _omitPolicyDesc, ...CATALOG_LIST_COLUMNS } =
  getTableColumns(fundCatalog);

export type FundWithTer = Omit<Fund, "investmentPolicyDesc"> & { ter: number | null };

export type FindFundsFilter = {
  /** Normalized allocation class: 'equity' | 'bond' | 'alternative' | 'cash'. */
  assetClass?: string;
  /**
   * @deprecated fundType is always null in the catalog now (dead column).
   * Drop this filter from new callers; it is a no-op when fundType is null.
   */
  fundType?: string;
  /** Substring match against abbr / Thai / English name and policy text. */
  query?: string;
  /** Only funds the SEC still lists as offered. Defaults to true. */
  activeOnly?: boolean;
  /** Cap result size. Defaults to 50. */
  limit?: number;
  /**
   * Index/active facet: 'index' = pure passive (managementStyle PN/PM);
   * 'active' = everything else INCLUDING funds with no published style.
   * Omit for both.
   */
  indexType?: "index" | "active";
  /**
   * @deprecated Back-compat alias: `true` ≡ `indexType: 'index'` (the advisor
   * tool schema and old API URLs still send it). `indexType` wins when both
   * are present. New callers use `indexType`.
   */
  indexOnly?: boolean;
  /** Restrict to a specific tax-advantaged wrapper. */
  taxIncentive?: "SSF" | "ThaiESG" | "RMF";
  /** Restrict to a geographic mandate. */
  region?: "foreign" | "domestic" | "mixed";
  /**
   * Restrict to a derived geographic FOCUS (finer than `region`): 'thailand',
   * 'us', 'japan', 'global', … — see fund_catalog.region_focus. Funds with an
   * unknown focus (NULL) are excluded when this is set.
   */
  regionFocus?: string;
  /** Restrict to a derived sector/theme focus ('technology', 'gold', …). */
  sectorFocus?: string;
  /**
   * Restrict to funds that TRACK a normalized index family ("S&P 500", "SET50",
   * "NASDAQ-100", … — fund_catalog.index_family): the family must match AND the
   * fund must be index-style (managementStyle PN/PM). Active funds merely
   * BENCHMARKED against the index keep the family on their catalog row but are
   * excluded here — "tracks" is family + style, by design.
   */
  trackingIndex?: string;
  /**
   * Exclude fixed-term funds — they stop accepting new subscriptions once
   * closed and aren't suitable for ongoing investing. Defaults to true.
   */
  excludeFixedTerm?: boolean;
};

/**
 * Find funds matching an exposure filter, each annotated with its current TER.
 *
 * Ordering depends on whether there is a text query:
 *   • No text query → cheapest-TER-first (the fee finder's "which funds give me
 *     this exposure for the lowest fee?" ranking; funds with no published TER
 *     sort last). Unchanged from before.
 *   • Text query → RELEVANCE first. Candidates come from the in-memory
 *     MiniSearch index (which matches abbr/name/policy AND the feeder master
 *     name, with fuzzy + prefix + alias expansion), already ranked by match
 *     quality. We preserve that order so a great name match isn't buried by a
 *     marginally cheaper unrelated fund. TER still annotates every row and only
 *     breaks ties between funds of equal relevance rank.
 *
 * Structured filters (activeOnly / assetClass / taxIncentive / region /
 * indexType / excludeFixedTerm) and the batched cheapest-first TER fetch are
 * applied identically in both paths, and the `FundWithTer[]` shape is unchanged.
 */
export function findFunds(filter: FindFundsFilter = {}): FundWithTer[] {
  const {
    assetClass,
    query,
    activeOnly = true,
    limit = 50,
    indexType,
    indexOnly,
    taxIncentive,
    region,
    regionFocus,
    sectorFocus,
    trackingIndex,
    excludeFixedTerm = true,
  } = filter;
  const conds = [];
  if (activeOnly) conds.push(eq(fundCatalog.status, "active"));
  if (assetClass) conds.push(eq(fundCatalog.assetClass, assetClass));
  if (taxIncentive) conds.push(eq(fundCatalog.taxIncentiveType, taxIncentive));
  if (region) conds.push(eq(fundCatalog.investRegion, region));
  if (regionFocus) conds.push(eq(fundCatalog.regionFocus, regionFocus));
  if (sectorFocus) conds.push(eq(fundCatalog.sectorFocus, sectorFocus));
  if (excludeFixedTerm) conds.push(eq(fundCatalog.isFixedTerm, false));

  // Index/active facet in SQL (uses idx_fund_catalog_mgmt_style). The 'active'
  // bucket must include NULL styles explicitly — in SQL, `x NOT IN (…)` is
  // NULL (falsy) when x is NULL, so a bare NOT IN would silently drop the
  // ~thousands of funds with no published style.
  const resolvedIndexType = indexType ?? (indexOnly ? "index" : undefined);
  const INDEX_STYLES = ["PN", "PM"];
  if (resolvedIndexType === "index") {
    conds.push(inArray(fundCatalog.managementStyle, INDEX_STYLES));
  } else if (resolvedIndexType === "active") {
    const activeCond = or(
      not(inArray(fundCatalog.managementStyle, INDEX_STYLES)),
      isNull(fundCatalog.managementStyle),
    );
    if (activeCond) conds.push(activeCond);
  }

  // "Tracks X" = family + index style (see the filter doc). Composes with the
  // facet above: combined with indexType 'active' it correctly yields nothing.
  if (trackingIndex) {
    conds.push(eq(fundCatalog.indexFamily, trackingIndex));
    conds.push(inArray(fundCatalog.managementStyle, INDEX_STYLES));
  }

  // Relevance rank by projId when a text query is present (0 = best match).
  // Absent → all funds share rank 0 and we fall back to TER ordering below.
  const queryStr = query?.trim();
  let relevanceRank: Map<string, number> | null = null;
  if (queryStr) {
    const ranked = searchFundIds(queryStr);
    if (ranked.length === 0) return []; // no text match → no results
    relevanceRank = new Map(ranked.map((id, i) => [id, i]));
    // Constrain the SQL fetch to the matched candidate set; the structured
    // filters above still apply on top, so e.g. activeOnly is honored.
    conds.push(inArray(fundCatalog.projId, ranked));
  }

  const funds = getMarketDb()
    .select(CATALOG_LIST_COLUMNS)
    .from(fundCatalog)
    .where(conds.length ? and(...conds) : undefined)
    .all();

  // TER rides along with the catalog row (fund_catalog.current_ter — a derived
  // cache maintained by upsertFundFees), so no fee query is needed here at all.
  const withTer: FundWithTer[] = funds.map((f) => ({
    ...f,
    ter: f.currentTer ?? null,
  }));

  // A zero TER sorts last like a null, not as the cheapest, so a fund with no
  // published fee can't top the cheapest-first default.
  const byTer = (a: FundWithTer, b: FundWithTer) => {
    const ta = publishedFee(a.ter);
    const tb = publishedFee(b.ter);
    if (ta == null) return tb == null ? 0 : 1; // null/zero last
    if (tb == null) return -1;
    return ta - tb;
  };

  if (relevanceRank) {
    // Relevance first; TER (then nulls-last) only breaks ties at equal rank.
    withTer.sort((a, b) => {
      const ra = relevanceRank.get(a.projId) ?? Number.MAX_SAFE_INTEGER;
      const rb = relevanceRank.get(b.projId) ?? Number.MAX_SAFE_INTEGER;
      return ra !== rb ? ra - rb : byTer(a, b);
    });
  } else {
    withTer.sort(byTer);
  }

  return withTer.slice(0, limit);
}

/** One entry of the live "Tracks" facet menu. */
export interface TrackedIndexFamily {
  /** Canonical fund_catalog.index_family value ("S&P 500", "SET50", …). */
  indexFamily: string;
  /** Buyable share classes tracking it — matches the screener's result count. */
  trackers: number;
}

/**
 * Every index family with at least one tracker, most-tracked first. Backs the
 * Explore "Tracks" dropdown — derived live so the menu follows the nightly refresh
 * and can never offer an empty result.
 *
 * `trackers` counts the priceable SHARE CLASSES the screener returns for that
 * family (not parent funds), applying the same gates findShareClasses does —
 * active PN/PM, non-fixed-term, retail-or-unknown fund, non-institutional/insurance
 * class — so the badge equals the "Showing N classes" the user lands on.
 */
export function listTrackedIndexFamilies(): TrackedIndexFamily[] {
  return getMarketDb()
    .select({
      indexFamily: fundCatalog.indexFamily,
      trackers: sql<number>`count(*)`,
    })
    .from(fundShareClasses)
    .innerJoin(fundCatalog, eq(fundCatalog.projId, fundShareClasses.projId))
    .where(
      and(
        isNotNull(fundCatalog.indexFamily),
        eq(fundCatalog.status, "active"),
        inArray(fundCatalog.managementStyle, ["PN", "PM"]),
        eq(fundCatalog.isFixedTerm, false),
        or(isNull(fundCatalog.projRetailType), eq(fundCatalog.projRetailType, "R")),
        or(
          isNull(fundShareClasses.investorType),
          not(inArray(fundShareClasses.investorType, ["institutional", "insurance"])),
        ),
      ),
    )
    .groupBy(fundCatalog.indexFamily)
    .orderBy(sql`count(*) DESC`, fundCatalog.indexFamily)
    .all() as TrackedIndexFamily[];
}

/** A priceable share class for the Explore screener — class facts + parent metadata + NAV. */
export interface ShareClassListItem {
  /** Priceable ticker (the class code, or the abbr for single-class funds). */
  ticker: string;
  className: string;
  projId: string;
  abbrName: string | null;
  thaiName: string | null;
  englishName: string | null;
  amcName: string | null;
  assetClass: string | null;
  managementStyle: string | null;
  /** 'index' = pure passive (PN/PM); 'active' = everything else, incl. unknown style. */
  indexType: "index" | "active";
  investRegion: string | null;
  /** The fund's currency-hedging policy (`fund_catalog.fx_hedging_policy`); null = not stated. */
  fxHedgingPolicy: string | null;
  isFeederFund: boolean;
  /** Master fund name when this is a feeder fund; null otherwise. */
  feederMasterFund: string | null;
  /** 'accumulating' | 'dividend' | null. */
  distributionPolicy: string | null;
  /** 'retail' | 'restricted' | 'institutional' | 'insurance' | null. */
  investorType: string | null;
  /** Raw Thai class detail: the sales channel or audience, where the SEC states one. */
  classDetailTh: string | null;
  /** 'SSF' | 'SSFX' | 'RMF' | 'ThaiESG' | 'ThaiESGX' | null (per class, see {@link taxWrapperOf}). */
  taxIncentiveType: string | null;
  /** The class's own published fee; null = not published (see {@link ownFee}). */
  ter: number | null;
  /**
   * Investor-eligibility tier (from the parent's SEC `proj_retail_type`):
   * 'retail' | 'accredited' | 'ultra' | 'provident' | 'institutional'. Drives
   * the row badge and the buy-list vs search gating.
   */
  retailTier: RetailTier;
  /** True when the parent fund is fixed-term (deprioritized in search). */
  isFixedTerm: boolean;
  /** The parent's derived geographic / sector focus (null = unknown / diversified). */
  regionFocus: string | null;
  sectorFocus: string | null;
  /** Latest cached NAV for this class, if any. */
  nav: number | null;
  navAsOf: string | null;
  /** Trailing 1-year return %, if cached. */
  y1Pct: number | null;
  /** Latest cached fund size (AUM, THB), if any — drives popularity ordering. */
  aum: number | null;
}

/**
 * A demoted search hit (non-buyable tier, fixed-term, or institutional class)
 * survives only if its relevance score clears this fraction of the top hit's
 * score — i.e. it's a near-exact match, not generic-query noise. Tuned so an
 * exact code/name finds the fund while a broad query ("gold") doesn't surface
 * funds the user can't buy. Exact ticker/abbr matches bypass it entirely.
 */
const SEARCH_STRONG_FRACTION = 0.5;

/** The class fields a list row is built from; a live `fund_share_classes` row has them all. */
type ClassFacts = Pick<
  LiveShareClass,
  | "ticker"
  | "className"
  | "classDetailTh"
  | "distributionPolicy"
  | "investorType"
  | "taxIncentiveType"
  | "currentTer"
>;

/** One share class as a list row: class facts + parent metadata, quotes not attached. */
function toListItem(p: FundWithTer, c: ClassFacts, ter: number | null): ShareClassListItem {
  return {
    ticker: c.ticker,
    className: c.className,
    projId: p.projId,
    abbrName: p.abbrName,
    thaiName: p.thaiName,
    englishName: p.englishName,
    amcName: p.amcName,
    assetClass: p.assetClass,
    managementStyle: p.managementStyle,
    indexType: indexTypeFromManagementStyle(p.managementStyle),
    investRegion: p.investRegion,
    fxHedgingPolicy: p.fxHedgingPolicy,
    isFeederFund: p.isFeederFund,
    feederMasterFund: p.feederMasterFund,
    distributionPolicy: c.distributionPolicy,
    // The stored audience is NULL where the classifier didn't know the label when
    // the row was written; the raw label is kept, so read it with today's rules.
    investorType:
      c.investorType ?? (c.classDetailTh ? classifyInvestorType(c.classDetailTh) : null),
    classDetailTh: c.classDetailTh,
    taxIncentiveType: taxWrapperOf(c.classDetailTh, c.taxIncentiveType, p.thaiName),
    ter,
    retailTier: retailTier(p.projRetailType),
    isFixedTerm: !!p.isFixedTerm,
    regionFocus: p.regionFocus,
    sectorFocus: p.sectorFocus,
    nav: null,
    navAsOf: null,
    y1Pct: null,
    aum: null,
  };
}

/**
 * Funds with no live class row, as the single class they are held under: the fund's
 * own code. This is a fund registered since the last class refresh, or re-registered
 * under a code its closed predecessor still claims. One whose code a class of another
 * ACTIVE fund claims has no code of its own to hold, so it is left out.
 */
function unlistedClasses(funds: FundWithTer[]): Map<string, ClassFacts> {
  const codes = funds.flatMap((f) => (f.abbrName ? [tickerKey(f.abbrName)] : []));
  if (codes.length === 0) return new Map();
  const claimed = new Set(
    getMarketDb()
      .select({ key: sql<string>`upper(${fundShareClasses.ticker})` })
      .from(fundShareClasses)
      .innerJoin(fundCatalog, eq(fundCatalog.projId, fundShareClasses.projId))
      .where(
        and(
          inArray(sql`upper(${fundShareClasses.ticker})`, codes),
          eq(fundCatalog.status, "active"),
        ),
      )
      .all()
      .map((r) => r.key),
  );
  return new Map(
    funds
      .filter((f) => f.abbrName && !claimed.has(tickerKey(f.abbrName)))
      .map((f) => [
        f.projId,
        {
          ticker: f.abbrName as string,
          className: "main",
          classDetailTh: null,
          distributionPolicy: f.distributionPolicy,
          investorType: null,
          taxIncentiveType: f.taxIncentiveType,
          currentTer: f.ter,
        },
      ]),
  );
}

/**
 * Screener variant of {@link findFunds} that returns priceable SHARE CLASSES
 * rather than parent funds (decision D2b — NAV/fees/tax are per class). Reuses
 * findFunds for parent matching/ordering (relevance or cheapest-TER), then
 * expands each parent to its classes and applies class-level filters.
 *
 * The browse list and search diverge by intent (each fund's investor-eligibility
 * tier comes from {@link retailTier}):
 *   • BROWSE (no query) filters to exactly the audience the `access` facet
 *     selects ({@link browseTiers}) — default = the retail buy list; "accredited"
 *     / "ultra" / "both" show only those restricted tiers. Institutional/insurance
 *     CLASSES are hidden. Fixed-term funds stay excluded (`excludeFixedTerm`
 *     default).
 *   • SEARCH (query) finds ANY active fund — a user may hold a fixed-term,
 *     accredited, or provident fund — but DEPRIORITIZES the non-buyable ones:
 *     they surface only on a strong/exact match (so a generic query isn't
 *     polluted with funds the user can't buy), and rank below buyable hits.
 *
 * The advisor / MCP fund tools read the same ranking through
 * {@link findFundOptions}, which folds each fund's classes into one entry.
 */
export function findShareClasses(filter: FindFundsFilter & { access?: AccessTier } = {}): {
  items: ShareClassListItem[];
  total: number;
  /** Breakdown over the FULL eligible set (not the returned window). */
  withTer: number;
  indexCount: number;
} {
  const ranked = rankShareClasses(filter);
  return {
    // A strict prefix of the full ranking, so growing `limit` only appends.
    items: ranked.slice(0, filter.limit ?? 50),
    total: ranked.length,
    withTer: ranked.filter((o) => o.ter != null).length,
    indexCount: ranked.filter((o) => o.indexType === "index").length,
  };
}

/**
 * Every eligible class for a filter, ranked; callers window or fold the result.
 *
 * `strict` is for callers that state facts about a class instead of listing it: a fund
 * whose classes aren't enumerated yet is listed under its own code (see
 * {@link unlistedClasses}).
 *
 * `sizes: false` leaves quotes and fund sizes out of a browse, so equal fees aren't in
 * their final order: the caller settles the few ties it needs with {@link rankBySize}.
 * Reading every class's size takes seconds from a cold disk.
 */
function rankShareClasses(
  filter: FindFundsFilter & { access?: AccessTier },
  { strict = false, sizes = true }: { strict?: boolean; sizes?: boolean } = {},
): ShareClassListItem[] {
  const { limit = 50, taxIncentive, access, ...rest } = filter;
  const hasQuery = !!filter.query?.trim();
  // Expand EVERY eligible parent into its classes and rank the whole set. The
  // requested `limit` slices the final list only — it must NOT bound the pool, or
  // the reported `total` (and the "Load more" reachability it drives) would drift as
  // the user pages deeper. Search is relevance-ranked and narrow, so the matched set
  // is the natural full pool.
  const parents = findFunds({
    ...rest,
    taxIncentive: undefined,
    // Search finds any ACTIVE fund the user might hold, so don't drop fixed-term
    // parents up front — they're deprioritized below instead. Browse keeps the
    // caller's excludeFixedTerm (default-on: a buy list, not a holdings search).
    // `strict` callers want buyable funds either way, so the filter holds there too.
    excludeFixedTerm: hasQuery && !strict ? false : rest.excludeFixedTerm,
    // The wrapper is filtered per class below, so a cap here would lose matches.
    limit: hasQuery && !taxIncentive ? Math.max(limit * 4, 200) : Number.MAX_SAFE_INTEGER,
  });

  // Gather every eligible class across the pool. Browse ranks the whole set by
  // per-class TER below; search preserves the parent's relevance order. We collect
  // all of them (no early stop) so `total` reflects the full reachable catalog and
  // each larger page is a strict superset of the smaller one.
  const out: ShareClassListItem[] = [];
  const parentOrder = new Map<string, number>();
  let order = 0;
  // Browse filters to exactly the chosen audience (exclusive, like every facet);
  // search keeps every tier and deprioritizes the non-buyable ones below.
  const shownTiers = browseTiers(access);
  const shown = hasQuery
    ? parents
    : parents.filter((p) => shownTiers.has(retailTier(p.projRetailType)));
  const classesByProj = listShareClassesByProjs(shown.map((p) => p.projId));
  const unlisted = strict
    ? unlistedClasses(shown.filter((p) => !classesByProj.has(p.projId)))
    : new Map<string, ClassFacts>();
  for (const p of shown) {
    const alone = unlisted.get(p.projId);
    const all: ClassFacts[] = classesByProj.get(p.projId) ?? (alone ? [alone] : []);
    const items = all
      .map((c) => toListItem(p, c, ownFee(p.ter, c.currentTer, all.length)))
      .filter((c) => {
        if (taxIncentive && c.taxIncentiveType !== taxIncentive) return false;
        // Browse hides classes an individual genuinely can't buy directly —
        // institutional and insurance (unit-linked). `restricted` (provident /
        // private / special-group) is KEPT and down-ranked by the comparator
        // (it's investable in principle); null (unknown) is kept too. Search keeps
        // even institutional/insurance classes (demoted) so an exact code finds them.
        if (!hasQuery && (c.investorType === "institutional" || c.investorType === "insurance"))
          return false;
        return true;
      });
    if (items.length === 0) continue;
    parentOrder.set(p.projId, order++);
    out.push(...items);
  }

  if (out.length === 0) return [];

  // ── Search (query) ──────────────────────────────────────────────────────────
  // Relevance first, so a great name match isn't buried by a cheaper unrelated
  // class. Families stay grouped (parentOrder = relevance) and compareClassesForList
  // ranks within a family — which considers AUM, so the whole set needs quotes
  // before sorting. That's fine: relevance has already narrowed `out` to the match
  // set, so attaching it all is cheap (unlike browse, which spans the catalog).
  if (hasQuery) {
    attachQuotesAndAum(out);
    const q = filter.query?.trim().toLowerCase() ?? "";

    // A row is "demoted" when it wouldn't show in the buy list at this access
    // level (restricted tier, or an institutional/insurance class) or it's
    // fixed-term. Demoted rows are kept only on a strong/exact match and always
    // rank below buyable hits.
    const isDemoted = (o: ShareClassListItem) =>
      !isTierBuyable(o.retailTier, access) ||
      o.isFixedTerm ||
      o.investorType === "institutional" ||
      o.investorType === "insurance";

    // Relevance scores (per parent fund) gate the demoted rows: keep one only if
    // it's an exact ticker/abbr match or scores near the top hit.
    const scored = searchFundIdsScored(filter.query?.trim() ?? "");
    const topScore = scored[0]?.score ?? 0;
    const scoreByProj = new Map(scored.map((s) => [s.id, s.score]));
    const strongMatch = (o: ShareClassListItem) =>
      o.ticker.toLowerCase() === q ||
      o.abbrName?.toLowerCase() === q ||
      (scoreByProj.get(o.projId) ?? 0) >= SEARCH_STRONG_FRACTION * topScore;

    const demotedOf = new Map<ShareClassListItem, boolean>();
    const eligible = out.filter((o) => {
      const dem = isDemoted(o);
      demotedOf.set(o, dem);
      return dem ? strongMatch(o) : true;
    });

    eligible.sort((a, b) => {
      const da = demotedOf.get(a) ? 1 : 0;
      const dbn = demotedOf.get(b) ? 1 : 0;
      if (da !== dbn) return da - dbn; // buyable hits above demoted ones
      const pa = parentOrder.get(a.projId) ?? Number.MAX_SAFE_INTEGER;
      const pb = parentOrder.get(b.projId) ?? Number.MAX_SAFE_INTEGER;
      if (pa !== pb) return pa - pb;
      // Same parent → same abbr, so a.abbrName drives the flagship-ticker check.
      return compareClassesForList(a.abbrName)(a, b);
    });
    // The user typed a specific class code (e.g. "SCBGOLDP") → float that exact
    // ticker to the very top, ahead of its siblings and every other family.
    if (q) {
      const idx = eligible.findIndex((x) => x.ticker.toLowerCase() === q);
      if (idx > 0) eligible.unshift(eligible.splice(idx, 1)[0]);
    }
    return eligible;
  }

  // ── Browse (no query) ───────────────────────────────────────────────────────
  // Rank each priceable class on its OWN TER — the screener is a fee finder, so a
  // row's position must match the TER it shows, and a cheap sibling must NOT lift
  // an expensive class up with it. Ties → larger AUM, then retail before
  // restricted, then ticker. Zero/null TER sorts last.
  //
  // The AUM tie-break must rank the WHOLE eligible set BEFORE slicing — this
  // catalog has large blocks of identical TER (e.g. many funds at 0.10%), so a
  // window-local tie-break would reshuffle those rows as the limit grows and the
  // "Load more" list would no longer be a strict superset (rank 100 would change
  // funds when you load 200). So attach quotes/AUM to the full set, then sort, then
  // slice — the slice is a stable prefix at every limit.
  return sizes ? rankBySize(out) : out.sort(byFeeThenSize);
}

const audienceTier = (c: ShareClassListItem) =>
  c.investorType === "retail" ? 0 : c.investorType == null ? 1 : 2;

/** The browse order: cheapest first, then the larger fund, then the wider audience. */
function byFeeThenSize(a: ShareClassListItem, b: ShareClassListItem): number {
  const ta = publishedFee(a.ter);
  const tb = publishedFee(b.ter);
  if (ta == null && tb != null) return 1; // null/zero TER last
  if (ta != null && tb == null) return -1;
  if (ta != null && tb != null && ta !== tb) return ta - tb; // cheaper class first
  const aa = a.aum ?? -1;
  const ab = b.aum ?? -1;
  if (aa !== ab) return ab - aa; // larger AUM first
  const at = audienceTier(a) - audienceTier(b);
  if (at !== 0) return at; // retail before restricted
  return a.ticker.localeCompare(b.ticker);
}

/** Look up each class's quote and size, and put them in the browse order. */
function rankBySize(items: ShareClassListItem[]): ShareClassListItem[] {
  attachQuotesAndAum(items);
  return items.sort(byFeeThenSize);
}

/** A class sold to the public as far as the SEC data says (an unstated audience counts). */
const isPublicClass = (c: ShareClassListItem) =>
  c.investorType == null || c.investorType === "retail";

const byOwnFee = (a: ShareClassListItem, b: ShareClassListItem) =>
  (a.ter ?? Number.POSITIVE_INFINITY) - (b.ter ?? Number.POSITIVE_INFINITY) ||
  a.ticker.localeCompare(b.ticker);

/** One fund as a choice of share classes: the class to lead with, and the rest. */
export interface FundOption extends ShareClassListItem {
  /** The fund's other matching classes, cheapest first, unpublished fees last. */
  otherClasses: ShareClassListItem[];
}

/**
 * The fund tools' view of the screener ranking: one entry per fund, led by the share
 * class that earned the fund its place, with the fund's other classes folded under
 * it. `limit` counts funds, so a fund with ten classes takes one slot, while every
 * class's own code and fee is still there.
 *
 * The lead is the cheapest class when browsing, and the class the query names (else
 * the fund's most popular one) when searching. Classes not sold to the public are
 * dropped unless the query names their code, or the fund has no other class.
 */
export function findFundOptions(filter: FindFundsFilter = {}): FundOption[] {
  const { limit = 50 } = filter;
  const query = filter.query?.trim() ? ` ${tickerKey(filter.query).replace(/\s+/g, " ")} ` : "";
  const named = (c: ShareClassListItem) => query.includes(` ${tickerKey(c.ticker)} `);

  const byFund = new Map<string, ShareClassListItem[]>();
  for (const c of rankShareClasses(filter, { strict: true })) {
    // Dropped before grouping, so a fund never ranks on a class it can't show.
    if (!query && !isPublicClass(c)) continue;
    const list = byFund.get(c.projId);
    if (list) list.push(c);
    else byFund.set(c.projId, [c]);
  }

  const out: FundOption[] = [];
  for (const classes of byFund.values()) {
    const open = classes.filter((c) => isPublicClass(c) || named(c));
    const kept = open.length > 0 ? open : classes;
    const lead =
      (query ? kept.find(named) : undefined) ??
      // On an equal fee, the ordinary class before one that locks money in a tax wrapper.
      (query ? undefined : kept.find((c) => c.ter === kept[0].ter && !c.taxIncentiveType)) ??
      kept[0];
    out.push({ ...lead, otherClasses: kept.filter((c) => c !== lead).sort(byOwnFee) });
    if (out.length >= limit) break;
  }
  return out;
}

/** Batch-attach latest NAV/quote (fund_quotes) + latest AUM (nav_history) per class. */
function attachQuotesAndAum(items: ShareClassListItem[]): void {
  const db = getMarketDb();
  const keyOf = (t: string) => quoteCacheKey("thai_mutual_fund", t);
  const keys = items.map((x) => keyOf(x.ticker));

  const quotes = db
    .select({
      ticker: fundQuotes.ticker,
      nav: fundQuotes.nav,
      updatedAt: fundQuotes.updatedAt,
      y1Pct: fundQuotes.y1Pct,
    })
    .from(fundQuotes)
    .where(inArray(fundQuotes.ticker, keys))
    .all();
  const qmap = new Map(quotes.map((q) => [q.ticker, q]));

  // Latest non-null net_asset per ticker (some NAV rows carry a NULL net_asset).
  // The correlated `ORDER BY date DESC LIMIT 1` resolves each ticker through the
  // partial idx_nav_history_aum index instead of scanning all ~3M nav_history
  // rows for a GROUP BY MAX — ~5ms vs ~500ms across the full screener set.
  // json_each carries the key list so it stays a single round-trip.
  const aumRows = db.all(
    sql`SELECT k.value AS ticker,
          (SELECT nh.net_asset FROM ${navHistory} nh
           WHERE nh.ticker = k.value AND nh.net_asset IS NOT NULL
           ORDER BY nh.date DESC LIMIT 1) AS aum
        FROM json_each(${JSON.stringify(keys)}) k`,
  ) as Array<{ ticker: string; aum: number | null }>;
  const amap = new Map(aumRows.map((r) => [r.ticker, r.aum]));

  for (const x of items) {
    const qrow = qmap.get(keyOf(x.ticker));
    if (qrow) {
      x.nav = qrow.nav;
      x.navAsOf = qrow.updatedAt;
      x.y1Pct = qrow.y1Pct ?? null;
    }
    x.aum = amap.get(keyOf(x.ticker)) ?? null;
  }
}

/** A held or typed fund code, resolved to the share class it means. */
export interface ResolvedFundClass {
  /** The class, with its own fee and its parent's metadata. Quotes are not attached. */
  item: ShareClassListItem;
  /** True when the input named a fund with several classes, and one was picked for it. */
  assumed: boolean;
}

/**
 * The one way to turn a fund code into its share class and parent fund: a class code
 * (`holdings.ticker`), a parent's own code, or an SEC project id. A holding passes its
 * catalog anchor too, so it follows its own fund through a rename and never lands on a
 * different fund that took its code ({@link resolveCatalogSymbol}).
 *
 * A parent code or project id of a multi-class fund names no class, so the flagship
 * stands in for it (`assumed`): the default class among those sold to the public,
 * outside a tax wrapper and with a published fee, as far as the fund has any.
 *
 * A typed code that a closed fund still claims means the active fund registered under
 * it since. A holding anchored to the closed fund stays on that one.
 */
export function resolveFundClass(
  input: Parameters<typeof resolveCatalogSymbol>[0] | { projId: string },
): ResolvedFundClass | null {
  const sym = "projId" in input ? null : resolveCatalogSymbol(input);
  const projId = "projId" in input ? input.projId : sym?.projId;
  if (!projId) return null;
  const catalogRow = (where: SQL | undefined) =>
    getMarketDb().select(CATALOG_LIST_COLUMNS).from(fundCatalog).where(where).get();
  let row = catalogRow(eq(fundCatalog.projId, projId));
  if (!row) return null;
  if (row.status !== "active" && "ticker" in input && !input.catalogProjId) {
    const key = tickerKey(input.ticker);
    row =
      catalogRow(
        and(eq(fundCatalog.status, "active"), sql`upper(${fundCatalog.abbrName}) = ${key}`),
      ) ?? row;
  }
  const fund: FundWithTer = { ...row, ter: row.currentTer ?? null };

  let classes: ClassFacts[] = listShareClassesByProj(fund.projId);
  if (classes.length === 0) classes = [...unlistedClasses([fund]).values()];
  const items = classes.map((c) =>
    toListItem(fund, c, ownFee(fund.ter, c.currentTer, classes.length)),
  );
  if (items.length === 0) return null;
  if (items.length === 1) return { item: items[0], assumed: false };
  const exact = items.find((c) => c.className === sym?.className);
  if (exact) return { item: exact, assumed: false };

  const prefer = (pool: ShareClassListItem[], keep: (c: ShareClassListItem) => boolean) => {
    const kept = pool.filter(keep);
    return kept.length > 0 ? kept : pool;
  };
  let pool = items.sort((a, b) => a.ticker.localeCompare(b.ticker));
  pool = prefer(pool, isPublicClass);
  pool = prefer(pool, (c) => !c.taxIncentiveType);
  pool = prefer(pool, (c) => c.ter != null);
  const item = pickDefaultClass(pool, fund.abbrName);
  return item ? { item, assumed: true } : null;
}

/**
 * The classes {@link getCheaperAlternatives} may suggest for an asset class: on the
 * retail buy list, sold to the public, with a published fee, cheapest first. Split out
 * so a caller with many holdings builds it once per asset class. For null it spans
 * every asset class, and getCheaperAlternatives drops the ones that have one. Equal
 * fees are in no meaningful order, as sizes aren't looked up for a pool this wide.
 */
export function alternativesPool(assetClass: string | null): ShareClassListItem[] {
  return rankShareClasses(
    { assetClass: assetClass ?? undefined },
    { strict: true, sizes: false },
  ).filter((c) => c.ter != null && isPublicClass(c));
}

/**
 * The classes on the retail buy list a class could be similar to, with or without a
 * published fee: what a fee rank is taken among. Only what the catalog can narrow by
 * index is applied here; `similarGroup` decides. Remembered until market.db changes, so
 * the rows come back frozen.
 */
export function similarCandidates(c: ShareClassListItem): readonly ShareClassListItem[] {
  const filter: FindFundsFilter = {
    assetClass: c.assetClass ?? undefined,
    indexType: c.indexType,
    // A passive fund's region can be unknown while its index isn't.
    regionFocus: c.indexType === "active" ? (c.regionFocus ?? undefined) : undefined,
  };
  return marketMemo(`similar ${JSON.stringify(filter)}`, () =>
    rankShareClasses(filter, { strict: true, sizes: false }),
  );
}

/**
 * Why an alternative can stand in for the held class, closest first:
 *   • same-fund: another class of the fund already held.
 *   • same-index: both track exactly the same index (a variant such as an equal-weight
 *     version is another index).
 *   • same-master: both invest in the same master fund.
 *   • same-exposure: same asset class, region, sector and style; what they hold can differ.
 */
export type AlternativeBasis = "same-fund" | "same-index" | "same-master" | "same-exposure";

export interface CheaperAlternative extends ShareClassListItem {
  basis: AlternativeBasis;
  /**
   * True when the whole yearly cost is known to be lower, false when only the class's own
   * fee is: a missing master fund's fee could turn the order around, or a published fee is
   * out of date.
   */
  cheaperInTotal: boolean;
}

/**
 * Share classes cheaper than the one the user holds, for comparable exposure and in
 * the same tax wrapper. Powers the fee check and the fund tools' cheaper-alternative
 * suggestion. Each fund appears once, under its cheapest class. Those whose whole cost is
 * known to be lower come first, then those where only the own fee is, each by fee.
 * The held fund itself counts: its own cheaper class is the closest match there is, so
 * it keeps a place (the last one) even when cheaper funds fill a limit above one.
 *
 * "Comparable" is as strict as the data allows. When the held fund's index is known,
 * only funds tracking that same index qualify: an S&P 500 fund isn't replaced by an
 * S&P 500 momentum fund, or by any other US index fund. Otherwise a peer must feed the
 * same master fund, or share the reference fund's normalized `assetClass`, its geographic
 * mandate (`investRegion`), its index/active character AND its derived region/sector
 * focus. Asset class alone is too loose: it would offer a Thai-equity fund as an
 * "alternative" to a global-equity one. We deliberately err toward showing nothing over
 * showing a wrong match, and each result says on what basis it qualifies.
 *
 * Facet semantics differ:
 *   • assetClass null = "no single one", nearly always a mixed fund → exact match
 *     including null: a mixed fund is compared with other mixed funds, and a
 *     money-market or equity fund is never its cheaper version.
 *   • investRegion → exact match including null: a region-less fund only matches
 *     other region-less funds.
 *   • regionFocus null = "we don't know" → enforce equality only when BOTH sides are
 *     known (don't punish unknowns beyond the coarse investRegion match).
 *   • sectorFocus null = "diversified" → exact match including null: a gold fund is
 *     never a cheaper version of a diversified fund, and vice versa.
 *   • taxIncentiveType → exact match including null, on every basis: an SSF or RMF unit
 *     can't be swapped for an ordinary one without giving up its tax treatment, or the
 *     reverse.
 *
 * A lower own fee isn't enough when both whole costs are known: a cheap feeder of an
 * expensive master fund is left out. Empty when the held class has no published fee:
 * there is nothing to compare.
 */
export function getCheaperAlternatives(
  ref: ShareClassListItem,
  limit = 5,
  pool: ShareClassListItem[] = alternativesPool(ref.assetClass),
): CheaperAlternative[] {
  const refTer = ref.ter;
  if (refTer == null) return [];
  const book = costBook();
  const indexes = trackedIndexes();
  const refCost = allInCost(ref, book);
  const refTotal = refCost.totalPct;
  const refIndex = indexes[ref.projId];
  const regionCompatible = (a: string | null, b: string | null) =>
    a == null || b == null || a === b;
  const basisOf = (c: ShareClassListItem): AlternativeBasis | null => {
    if (c.projId === ref.projId) return "same-fund";
    if (c.assetClass !== ref.assetClass) return null;
    const tracking = sameTracking(ref, c, indexes);
    if (tracking) return tracking;
    if (
      refIndex ||
      c.investRegion !== ref.investRegion ||
      c.indexType !== ref.indexType ||
      !regionCompatible(c.regionFocus, ref.regionFocus) ||
      c.sectorFocus !== ref.sectorFocus
    )
      return null;
    return "same-exposure";
  };

  const surely: CheaperAlternative[] = [];
  const onOwnFee: CheaperAlternative[] = [];
  for (const c of pool) {
    if (c.ter == null || c.ter >= refTer || c.taxIncentiveType !== ref.taxIncentiveType) continue;
    const basis = basisOf(c);
    if (!basis) continue;
    // One fund or one master: whatever the master charges, both pay it.
    const sharesMaster = basis === "same-fund" || (ref.isFeederFund && basis === "same-master");
    const cost = allInCost(c, book);
    const total = cost.totalPct;
    if (refTotal != null && total != null && total >= refTotal) continue;
    // Whatever its master charges, the held class costs at least its own fee.
    const lower = sharesMaster || (total != null && total < (refTotal ?? refTer));
    const list = lower && !cost.stale && !refCost.stale ? surely : onOwnFee;
    list.push({ ...c, basis, cheaperInTotal: list === surely });
  }

  const seen = new Set<string>();
  const top: CheaperAlternative[] = [];
  for (const list of [surely, onOwnFee]) {
    if (top.length >= limit) break;
    top.push(...cheapestFunds(list, limit - top.length, ref.projId, seen));
  }
  const own = [...surely, ...onOwnFee].filter((c) => c.projId === ref.projId);
  if (own.length > 0 && limit > 1 && !top.some((c) => c.projId === ref.projId)) {
    rankBySize(own);
    top[top.length - 1] = own[0];
  }
  return top;
}

/** The first `limit` funds of a cheapest-first list, each under its cheapest class. */
function cheapestFunds<T extends ShareClassListItem>(
  list: T[],
  limit: number,
  heldProjId: string,
  seen: Set<string>,
): T[] {
  // Past the fee that fills the last place nothing can earn one but the held fund. Only
  // what is left needs a size to settle equal fees.
  const funds = new Set<string>();
  let lastFee = Number.POSITIVE_INFINITY;
  for (const c of list) {
    if (seen.has(c.projId)) continue;
    funds.add(c.projId);
    if (funds.size < limit) continue;
    lastFee = c.ter as number;
    break;
  }
  const contenders = list.filter((c) => (c.ter as number) <= lastFee || c.projId === heldProjId);
  rankBySize(contenders);
  return contenders.filter((c) => !seen.has(c.projId) && seen.add(c.projId)).slice(0, limit);
}

/**
 * Resolve each ticker's `quote_source` against the REAL fund catalog — the SINGLE
 * authority for both the importer's source badge and the autocomplete suggestions.
 * A ticker in `fund_share_classes` / `fund_catalog` is a real, priceable fund;
 * anything else is a `manual` (custom, self-priced) asset. No shape heuristic and no
 * static seed — when stocks / ETFs / etc. join the catalog they resolve here the
 * same way (today the catalog holds Thai funds only). Keys are UPPER-CASED tickers.
 */
export function catalogQuoteSource(tickers: string[]): Map<string, QuoteSource> {
  const out = new Map<string, QuoteSource>();
  const cleaned = [...new Set(tickers.map((t) => t.trim().toUpperCase()).filter(Boolean))];
  if (cleaned.length === 0) return out;
  const db = getMarketDb();
  // A symbol is a real Thai fund if it's a priceable share-class ticker OR a parent
  // fund abbreviation (single-class funds expose the parent abbr as the holdable
  // ticker; matching both also covers a partially-derived catalog). Match
  // CASE-INSENSITIVELY: catalog tickers are mixed-case (K-FIXED-A upper, the ttb
  // "tsp1-preserver-SSF" funds lower), and `cleaned` is upper-cased — so compare
  // upper(ticker) or a lowercase code would never hit and would wrongly read custom.
  const hits = new Set<string>();
  for (const r of db
    .select({ ticker: fundShareClasses.ticker })
    .from(fundShareClasses)
    .where(inArray(sql`upper(${fundShareClasses.ticker})`, cleaned))
    .all())
    if (r.ticker) hits.add(r.ticker.toUpperCase());
  for (const r of db
    .select({ abbr: fundCatalog.abbrName })
    .from(fundCatalog)
    .where(inArray(sql`upper(${fundCatalog.abbrName})`, cleaned))
    .all())
    if (r.abbr) hits.add(r.abbr.toUpperCase());
  // Not a Thai fund? A US-listed stock/ETF/index is market-priced (checked after
  // the Thai catalog so a Thai code always wins its own catalog). Everything else
  // is custom.
  const usHits = new Set<string>();
  const unmatched = cleaned.filter((t) => !hits.has(t));
  if (unmatched.length > 0) {
    for (const r of db
      .select({ symbol: usSecurities.symbol })
      .from(usSecurities)
      .where(inArray(sql`upper(${usSecurities.symbol})`, unmatched))
      .all())
      usHits.add(r.symbol.toUpperCase());
  }
  for (const t of cleaned)
    out.set(t, hits.has(t) ? "thai_mutual_fund" : usHits.has(t) ? "market" : "manual");
  return out;
}

/**
 * Map each input ticker to its OFFICIAL catalog case (#235). A cataloged fund is
 * stored in the catalog's native case (`fund_share_classes.ticker` or
 * `fund_catalog.abbr_name`, e.g. the lowercase `tsp1-preserver-SSF` family); we
 * persist THAT case on the ledger so the user sees the real symbol and even a
 * case-sensitive comparison lines up. A ticker with no catalog match (a custom /
 * self-priced asset, or a cash-account name) keeps exactly what the user typed
 * (trimmed) — its case is the user's to choose. Returned map is keyed by
 * `tickerKey` (upper); look up with `tickerKey(input)`. The share-class ticker
 * wins over the parent abbr on the rare overlap (it's the priceable unit).
 */
export function canonicalTickerMap(tickers: string[]): Map<string, string> {
  const out = new Map<string, string>();
  const cleaned = [...new Set(tickers.map((t) => tickerKey(t)).filter(Boolean))];
  if (cleaned.length === 0) return out;
  const db = getMarketDb();
  // Parent abbr first, then share-class ticker overwrites it (priceable unit wins).
  for (const r of db
    .select({ abbr: fundCatalog.abbrName })
    .from(fundCatalog)
    .where(inArray(sql`upper(${fundCatalog.abbrName})`, cleaned))
    .all())
    if (r.abbr) out.set(tickerKey(r.abbr), r.abbr);
  for (const r of db
    .select({ ticker: fundShareClasses.ticker })
    .from(fundShareClasses)
    .where(inArray(sql`upper(${fundShareClasses.ticker})`, cleaned))
    .all())
    if (r.ticker) out.set(tickerKey(r.ticker), r.ticker);
  return out;
}

/**
 * The official catalog case for one ticker, or the trimmed input when it's not a
 * cataloged fund (custom asset / cash name keep the user's case). See
 * {@link canonicalTickerMap}.
 */
export function canonicalTicker(ticker: string): string {
  const trimmed = ticker.trim();
  return canonicalTickerMap([trimmed]).get(tickerKey(trimmed)) ?? trimmed;
}

/**
 * The stable catalog identity of a priceable share class (#235): the fund's
 * CURRENT ticker plus the identifiers a holding anchors to. A fund house can
 * rename the ticker (and, for multi-class funds, the class_name) over time, but
 * `uid`/`isin`/`(projId, className)` are progressively more stable — so a renamed
 * fund stays linked even after its symbol leaves the catalog.
 */
export interface CatalogSymbol {
  projId: string;
  className: string;
  /** The fund's CURRENT symbol (catalog case) — may differ from a held old code. */
  currentTicker: string;
  /** Per-class ISIN — global, rename-proof; null when unpublished. */
  isin: string | null;
}

const SHARE_CLASS_COLS = {
  projId: fundShareClasses.projId,
  className: fundShareClasses.className,
  ticker: fundShareClasses.ticker,
  isin: fundShareClasses.isinCode,
};
type ShareClassRow = {
  projId: string;
  className: string;
  ticker: string | null;
  isin: string | null;
};
/**
 * NULL when the class no longer claims a ticker — another class took its code
 * (see `upsertShareClasses`). The row is still a valid anchor, but it can't name a
 * priceable symbol, so every caller falls through to its next resolution strategy
 * rather than returning a symbol nothing can be priced under.
 */
const toSymbol = (r: ShareClassRow | undefined): CatalogSymbol | null =>
  r?.ticker == null
    ? null
    : { projId: r.projId, className: r.className, currentTicker: r.ticker, isin: r.isin };

/**
 * Resolve a stored anchor `(projId, className)` to the current share class.
 *
 * When the anchored class is RETIRED (it gave up its code), its successor is the
 * class of the SAME fund that now holds the code the holding was recorded under
 * (`heldTicker`) — a single-class fund going multi-class moves its code off the
 * "main" row. The parent abbr is not a fallback then: a multi-class fund's abbr is
 * a parent code, not a priceable class (and may have changed with the move), so a
 * retired "main" anchor takes the abbr only where a class of its own fund holds it
 * as a code. The plain abbr fallback serves a "main" anchor with no share-class row.
 */
export function resolveShareClassByAnchor(
  projId: string,
  className: string,
  heldTicker?: string,
): CatalogSymbol | null {
  const db = getMarketDb();
  const sc = db
    .select(SHARE_CLASS_COLS)
    .from(fundShareClasses)
    .where(and(eq(fundShareClasses.projId, projId), eq(fundShareClasses.className, className)))
    .get();
  const sym = toSymbol(sc);
  if (sym) return sym;
  if (sc) {
    const sameFundClassHolding = (code: string | null | undefined) => {
      const key = code ? tickerKey(code) : "";
      if (!key) return null;
      return toSymbol(
        db
          .select(SHARE_CLASS_COLS)
          .from(fundShareClasses)
          .where(
            and(
              eq(fundShareClasses.projId, projId),
              sql`upper(${fundShareClasses.ticker}) = ${key}`,
            ),
          )
          .get(),
      );
    };
    // The held code first; then the fund's abbr, but only where one of its own
    // classes holds it (a holding recorded under an older, since-renamed code).
    if (className !== "main") return sameFundClassHolding(heldTicker);
    const abbr = () =>
      db
        .select({ abbr: fundCatalog.abbrName })
        .from(fundCatalog)
        .where(eq(fundCatalog.projId, projId))
        .get()?.abbr;
    return sameFundClassHolding(heldTicker) ?? sameFundClassHolding(abbr());
  }
  // A single-class fund with no share-class row exposes the parent abbr as the
  // holdable ticker — unless a different fund's class now claims that code (a
  // recycled fixed-term code, a re-registration): its NAV cache is the other
  // fund's prices, not this one's.
  if (className === "main") {
    const cat = db
      .select({ abbr: fundCatalog.abbrName })
      .from(fundCatalog)
      .where(eq(fundCatalog.projId, projId))
      .get();
    if (cat?.abbr && !claimedByOtherFund(cat.abbr, projId))
      return { projId, className, currentTicker: cat.abbr, isin: null };
  }
  return null;
}

/** True when a live share class of a fund OTHER than `projId` claims `ticker`. */
export function claimedByOtherFund(ticker: string, projId: string): boolean {
  const owner = getMarketDb()
    .select({ projId: fundShareClasses.projId })
    .from(fundShareClasses)
    .where(sql`upper(${fundShareClasses.ticker}) = ${tickerKey(ticker)}`)
    .get();
  return owner !== undefined && owner.projId !== projId;
}

/** Resolve a held ticker to its catalog share class (share-class match first, then
 * parent abbr for single-class funds). Returns null for a custom / off-catalog symbol. */
export function resolveShareClassByTicker(ticker: string): CatalogSymbol | null {
  const key = tickerKey(ticker);
  if (!key) return null;
  const db = getMarketDb();
  const sc = db
    .select(SHARE_CLASS_COLS)
    .from(fundShareClasses)
    .where(sql`upper(${fundShareClasses.ticker}) = ${key}`)
    .get();
  const sym = toSymbol(sc);
  if (sym) return sym;
  const cat = db
    .select({ projId: fundCatalog.projId, abbr: fundCatalog.abbrName })
    .from(fundCatalog)
    .where(sql`upper(${fundCatalog.abbrName}) = ${key}`)
    .get();
  if (cat?.abbr)
    return { projId: cat.projId, className: "main", currentTicker: cat.abbr, isin: null };
  return null;
}

/**
 * The fund a holding recorded under `ticker` is bound to when nothing else decides:
 * the code's owner ({@link resolveShareClassByTicker}), except that a live fund wins
 * the code from a closed one. The class refresh already hands a code to the live
 * fund, so the exception covers only a live fund it hasn't listed yet: one with a
 * catalog row and no class rows. Until the refresh lists it, the closed fund's class
 * still claims the code and its cached prices, so the live fund prices under its own
 * anchor key ({@link navTickerFor}), never the code's.
 */
export function resolveFundToBind(ticker: string): CatalogSymbol | null {
  const owner = resolveShareClassByTicker(ticker);
  if (!owner) return null;
  const db = getMarketDb();
  const ownerStatus = db
    .select({ status: fundCatalog.status })
    .from(fundCatalog)
    .where(eq(fundCatalog.projId, owner.projId))
    .get()?.status;
  if (ownerStatus === "active") return owner;
  const live = db
    .select({ projId: fundCatalog.projId, abbr: fundCatalog.abbrName })
    .from(fundCatalog)
    .where(
      and(
        eq(fundCatalog.status, "active"),
        sql`upper(${fundCatalog.abbrName}) = ${tickerKey(ticker)}`,
        sql`not exists (select 1 from ${fundShareClasses} where ${fundShareClasses.projId} = ${fundCatalog.projId})`,
      ),
    )
    // The class refresh's tie-break between claimants: the latest registered, then
    // the highest proj_id.
    .orderBy(
      desc(sql`coalesce(${fundCatalog.regisDate}, ${fundCatalog.initDate})`),
      desc(fundCatalog.projId),
    )
    .get();
  return live?.abbr
    ? { projId: live.projId, className: "main", currentTicker: live.abbr, isin: null }
    : owner;
}

/** One of the funds that have carried a code, with the days it can have been held,
 * filled from the evidence ({@link fundWindows}). */
export interface FundUnderCode extends DatedFund {
  symbol: CatalogSymbol;
  closed: boolean;
  /** When it ended (ISO day), as filled from the evidence; null while open. */
  closedOn: string | null;
  /** When it began (ISO day), as filled from the evidence; null when nothing says. */
  startedOn: string | null;
  /** A closed fund with both ends known. */
  datedAndClosed: boolean;
}

/** A fund class that has carried a code. A named class's code IS its class name, which
 * outlives its claim on the code. */
const carriedCode = (keys: string[]) =>
  or(
    inArray(sql`upper(${fundShareClasses.ticker})`, keys),
    and(
      inArray(sql`upper(${fundShareClasses.className})`, keys),
      not(eq(fundShareClasses.className, "main")),
    ),
  );

/** The classes the code log says carried these codes (as {@link tickerKey}s). */
const claimsFor = (keys: string[]) =>
  getMarketDb()
    .select({
      codeKey: fundCodeClaims.codeKey,
      projId: fundCodeClaims.projId,
      className: fundCodeClaims.className,
    })
    .from(fundCodeClaims)
    .where(inArray(fundCodeClaims.codeKey, keys))
    .all();

/**
 * Which of these codes (as {@link tickerKey}s) two or more funds have carried, by the
 * catalog and the code log. One query each for all of them, since nearly every code
 * is used once.
 */
export function sharedCodes(keys: string[]): Set<string> {
  const wanted = new Set(keys.filter(Boolean));
  if (wanted.size === 0) return new Set();
  const db = getMarketDb();
  const fundsOf = new Map<string, Set<string>>();
  const add = (code: string | null, projId: string) => {
    const k = code ? tickerKey(code) : "";
    if (wanted.has(k)) fundsOf.set(k, (fundsOf.get(k) ?? new Set()).add(projId));
  };
  for (const f of db
    .select({ projId: fundCatalog.projId, abbr: fundCatalog.abbrName })
    .from(fundCatalog)
    .where(inArray(sql`upper(${fundCatalog.abbrName})`, [...wanted]))
    .all())
    add(f.abbr, f.projId);
  for (const c of db
    .select(SHARE_CLASS_COLS)
    .from(fundShareClasses)
    .where(carriedCode([...wanted]))
    .all()) {
    add(c.ticker, c.projId);
    if (c.className !== "main") add(c.className, c.projId);
  }
  for (const c of claimsFor([...wanted])) add(c.codeKey, c.projId);
  return new Set([...fundsOf].filter(([, funds]) => funds.size > 1).map(([k]) => k));
}

/** First and last day priced under each of these NAV tickers, merged. */
function navRange(tickers: string[]): { first: string; last: string } | null {
  if (tickers.length === 0) return null;
  const r = getMarketDb()
    .select({
      first: sql<string | null>`min(${navHistory.date})`,
      last: sql<string | null>`max(${navHistory.date})`,
    })
    .from(navHistory)
    .where(
      inArray(
        navHistory.ticker,
        tickers.map((t) => quoteCacheKey("thai_mutual_fund", t)),
      ),
    )
    .get();
  return r?.first && r.last ? { first: r.first.slice(0, 10), last: r.last.slice(0, 10) } : null;
}

/**
 * The funds in the catalog that have carried `ticker`, as their own code, as the code
 * of one of their share classes (retired ones included), or by the code log, each with
 * its window filled from the evidence ({@link fundWindows}). With more than one, each
 * fund's own prices count as evidence: those under a key no other fund carries (its
 * retired classes' moved history, or a class code of its own), never the shared code.
 * Every fold asks this for every code, so it is remembered until market.db changes.
 */
export function listFundsUnderCode(ticker: string): readonly FundUnderCode[] {
  if (!tickerKey(ticker)) return [];
  return marketMemo(`under ${ticker}`, () => readFundsUnderCode(ticker));
}

function readFundsUnderCode(ticker: string): FundUnderCode[] {
  const key = tickerKey(ticker);
  const db = getMarketDb();
  const classOf = new Map<string, ShareClassRow>();
  for (const c of db
    .select(SHARE_CLASS_COLS)
    .from(fundShareClasses)
    .where(carriedCode([key]))
    .all())
    if (c.ticker || !classOf.has(c.projId)) classOf.set(c.projId, c);
  const claimed = new Map<string, string>();
  for (const c of claimsFor([key])) if (!claimed.has(c.projId)) claimed.set(c.projId, c.className);
  const funds = db
    .select({
      projId: fundCatalog.projId,
      status: fundCatalog.status,
      initDate: fundCatalog.initDate,
      regisDate: fundCatalog.regisDate,
      cancelDate: fundCatalog.cancelDate,
    })
    .from(fundCatalog)
    .where(
      or(
        sql`upper(${fundCatalog.abbrName}) = ${key}`,
        inArray(fundCatalog.projId, [...new Set([...classOf.keys(), ...claimed.keys()])]),
      ),
    )
    .all();
  const classesOf = new Map<string, ShareClassRow[]>();
  for (const c of db
    .select(SHARE_CLASS_COLS)
    .from(fundShareClasses)
    .where(
      inArray(
        fundShareClasses.projId,
        funds.map((f) => f.projId),
      ),
    )
    .all())
    classesOf.set(c.projId, [...(classesOf.get(c.projId) ?? []), c]);
  const shared = funds.length > 1;
  const evidence = funds.map((f) => {
    const cls = classOf.get(f.projId);
    const own = classesOf.get(f.projId) ?? [];
    const names = own.map((c) => c.className);
    const className = cls?.className ?? claimed.get(f.projId) ?? "main";
    // A fund sold only as named classes was never held under its parent code, so which
    // class was meant is unknown: it can contest the code but not be bound to. A code
    // the log says the class carried counts as held under it.
    const holdable = !!cls || claimed.has(f.projId) || names.length === 0 || names.includes("main");
    const ownKeys = shared
      ? [
          ...own.map((c) => retiredClassTicker(f.projId, c.className)),
          ...own
            .filter((c) => c.ticker && tickerKey(c.ticker) !== key)
            .map((c) => c.ticker as string),
        ]
      : [];
    return {
      projId: f.projId,
      className,
      isin: cls?.isin ?? null,
      live: f.status === "active",
      holdable,
      initDate: f.initDate,
      regisDate: f.regisDate,
      cancelDate: f.cancelDate,
      ownNav: shared ? navRange(ownKeys) : null,
      // Live, its classes listed and none carries the code now: the log's record of a
      // rename. A live fund the class refresh hasn't listed yet has no classes, and
      // still carries the code.
      leftCode: f.status === "active" && !cls && claimed.has(f.projId) && own.length > 0,
    };
  });
  return fundWindows(evidence).map((w) => {
    const isin = evidence.find((e) => e.projId === w.projId)?.isin ?? null;
    return {
      ...w,
      symbol: { projId: w.projId, className: w.className, currentTicker: ticker, isin },
      closed: !w.live,
      closedOn: w.live ? null : w.end,
      startedOn: w.start,
      datedAndClosed: w.holdable && !!w.start && !!w.end,
    };
  });
}

/**
 * Resolve a holding to its current catalog share class — the single chokepoint
 * (#235). Tries the stored anchor in order of STABILITY: the `isin` (a global
 * security id), then `(projId, className)` — so a multi-class rebrand that changes
 * even the class_name still resolves wherever an ISIN was captured. Falls back to a
 * ticker match for holdings created before the anchor was bound. Returns null for a
 * custom / cash holding (no catalog link).
 *
 * A holding anchored to a proj_id never resolves to a DIFFERENT fund. When its
 * class has given up its code, the code's new owner is a successor only if it
 * shares the proj_id (a single-class fund going multi-class); a different fund
 * holding the code (a matured fixed-term fund's code recycled for the next term,
 * a fund re-registered under a new proj_id) is a stranger, so this returns null
 * rather than price, name, or re-anchor the holding as that fund.
 */
export function resolveCatalogSymbol(input: {
  ticker: string;
  catalogProjId?: string | null;
  catalogClassName?: string | null;
  catalogIsin?: string | null;
}): CatalogSymbol | null {
  const db = getMarketDb();
  const anchoredTo = input.catalogProjId || null;
  if (input.catalogIsin) {
    // An ISIN can match >1 row: a renamed class leaves a lingering stale row (the
    // refresh never deletes), and the SEC feed has a couple of duplicate ISINs (one
    // cross-fund). When the stored anchor also carries a proj_id, only rows of that
    // fund count — proj_id is stable, so this lands on the right fund even for a
    // cross-fund ISIN collision. Otherwise pick the most-recently-updated live row
    // sharing the ISIN (the nightly refresh keeps the LIVE class fresh; rowid breaks
    // an exact-timestamp tie toward the newer row) so we land on the current class.
    const r = db
      .select(SHARE_CLASS_COLS)
      .from(fundShareClasses)
      .where(
        and(
          eq(fundShareClasses.isinCode, input.catalogIsin),
          isNotNull(fundShareClasses.ticker),
          anchoredTo ? eq(fundShareClasses.projId, anchoredTo) : undefined,
        ),
      )
      .orderBy(desc(fundShareClasses.updatedAt), sql`rowid desc`)
      .get();
    const byIsin = toSymbol(r);
    if (byIsin) return byIsin;
  }
  if (anchoredTo && input.catalogClassName) {
    const byAnchor = resolveShareClassByAnchor(anchoredTo, input.catalogClassName, input.ticker);
    if (byAnchor) return byAnchor;
  }
  const byTicker = resolveShareClassByTicker(input.ticker);
  return byTicker && (!anchoredTo || byTicker.projId === anchoredTo) ? byTicker : null;
}

/**
 * The ticker a held instrument's NAV is cached and fetched under: the fund's
 * CURRENT code when it resolves (a renamed fund's NAV moved to its new code), the
 * retired class's anchor-scoped ticker when its code was taken by a DIFFERENT fund
 * (the old series was moved there, see `upsertShareClasses`), else the held ticker
 * itself (custom assets, US holdings, anything off-catalog). Every valuation read
 * builds its cache key from this, so a holding is never priced as another fund.
 * Remembered until market.db changes: every fold asks it for every position.
 */
export function navTickerFor(input: NavTickerInput): string {
  const { ticker, quoteSource, catalogProjId, catalogClassName, catalogIsin } = input;
  const key = JSON.stringify([ticker, quoteSource, catalogProjId, catalogClassName, catalogIsin]);
  return marketMemo(`nav ${key}`, () => readNavTicker(input));
}

interface NavTickerInput {
  ticker: string;
  quoteSource?: string | null;
  catalogProjId?: string | null;
  catalogClassName?: string | null;
  catalogIsin?: string | null;
}

function readNavTicker(input: NavTickerInput): string {
  const sym = resolveCatalogSymbol(input);
  if (sym) return sym.currentTicker;
  const { catalogProjId: projId, catalogClassName: className } = input;
  const thai = (input.quoteSource ?? "thai_mutual_fund") === "thai_mutual_fund";
  if (thai && projId && className) {
    const retired = getMarketDb()
      .select({ ticker: fundShareClasses.ticker })
      .from(fundShareClasses)
      .where(and(eq(fundShareClasses.projId, projId), eq(fundShareClasses.className, className)))
      .get();
    // No class row at all: a market database rebuilt after the handover only ever saw
    // the other fund under the code.
    if (retired ? retired.ticker === null : claimedByOtherFund(input.ticker, projId))
      return retiredClassTicker(projId, className);
  }
  if (thai && projId && !className) {
    // A fund-only anchor (no class recorded) whose code now belongs to a different
    // fund: pricing under the code would value it as that fund. Its own fund decides
    // instead: with no retired class and a single live one, the fund renamed its
    // code, so price under the new code; with exactly one retired class, that
    // class's own series; otherwise the fund's "main" anchor key, which may hold no
    // series, so valuation falls back to an estimated price.
    const owner = resolveShareClassByTicker(input.ticker);
    if (owner && owner.projId !== projId) {
      const classes = getMarketDb()
        .select({ className: fundShareClasses.className, ticker: fundShareClasses.ticker })
        .from(fundShareClasses)
        .where(eq(fundShareClasses.projId, projId))
        .all();
      const retired = classes.filter((c) => c.ticker === null);
      const live = classes.filter((c) => c.ticker !== null);
      if (retired.length === 0 && live.length === 1 && live[0].ticker) return live[0].ticker;
      return retiredClassTicker(projId, retired.length === 1 ? retired[0].className : "main");
    }
  }
  return input.ticker;
}

/** Count of funds in the catalog (used by the refresh job to log coverage). */
export function countFunds(activeOnly = false): number {
  const row = getMarketDb()
    .select({ n: sql<number>`count(*)` })
    .from(fundCatalog)
    .where(activeOnly ? eq(fundCatalog.status, "active") : undefined)
    .get();
  return row?.n ?? 0;
}
