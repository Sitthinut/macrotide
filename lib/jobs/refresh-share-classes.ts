// Share-class refresh — enumerate every fund's share classes from the SEC
// profiles endpoint and upsert them into `fund_share_classes` (the priceable
// units). Cheap: it's the same paginated enumeration the catalog crawl runs,
// de-duped per class instead of per fund, so there are no per-fund API calls.
// Derives each class's current TER from the already-ingested `fund_fees` rows.
//
// Run after `refreshFundCatalog` (it FK-references `fund_catalog`); classes whose
// parent isn't in the catalog yet are skipped.

import { and, eq, isNotNull, isNull } from "drizzle-orm";
import { getMarketDb } from "../db/context";
import { type ShareClassInsert, upsertShareClasses } from "../db/queries/share-classes";
import { fundCatalog, fundDividendPolicy, fundFees, fundShareClasses } from "../db/schema";
import {
  classifyDistribution,
  classifyInvestorType,
  classifyTaxIncentive,
  distributionFromDividendPolicy,
} from "../market/fund-classify";
import { TER_FEE_TYPE } from "../market/fund-fees";
import { enumerateShareClasses, type SecFundProfile } from "../market/providers/sec-thailand";

export interface RefreshShareClassesResult {
  classesSeen: number;
  classesUpserted: number;
  skippedNoParent: number;
  skippedNoTicker: number;
}

/**
 * The priceable ticker for a class: the parent abbr when SEC reports the class
 * as "main" (single-class funds), else the share-class code itself.
 */
export function deriveTicker(
  abbr: string | null | undefined,
  className: string | null | undefined,
): string | null {
  const cls = (className ?? "").trim();
  const isMain = cls === "" || cls === "-" || cls.toLowerCase() === "main";
  const ticker = (isMain ? (abbr ?? "").trim() : cls).trim();
  return ticker || null;
}

interface CodeClaim {
  profile: SecFundProfile;
  className: string;
  active: boolean;
  /** Already owns the code in `fund_share_classes`. */
  holder: boolean;
  /** Registration date, else inception ("" when neither is published). */
  since: string;
}

/**
 * Order the SEC profiles claiming one code, the one that keeps it first. The SEC
 * lists closed funds forever, so a code reused by a new registration arrives once
 * per fund, in no promised order. An active fund wins over a closed one. Otherwise
 * the current owner keeps it, so a code never moves without a reason; with no owner,
 * the latest registered fund has it, then the highest project id.
 */
function compareClaims(a: CodeClaim, b: CodeClaim): number {
  return (
    Number(b.active) - Number(a.active) ||
    Number(b.holder) - Number(a.holder) ||
    compareDesc(a.since, b.since) ||
    compareDesc(a.profile.proj_id, b.profile.proj_id) ||
    compareDesc(a.className, b.className)
  );
}
const compareDesc = (a: string, b: string) => (a === b ? 0 : a < b ? 1 : -1);

export async function refreshShareClasses(
  opts: { limit?: number } = {},
): Promise<RefreshShareClassesResult> {
  const profiles = await enumerateShareClasses(opts.limit ?? 0);
  const db = getMarketDb();

  // Per-class current TER from the active total_expense fee row. One scan,
  // keyed `${projId}:${className}`.
  const feeRows = db
    .select({
      projId: fundFees.projId,
      className: fundFees.fundClassName,
      rate: fundFees.actualRatePct,
      ceiling: fundFees.rateCeilingPct,
    })
    .from(fundFees)
    .where(and(eq(fundFees.feeType, TER_FEE_TYPE), isNull(fundFees.periodEnd)))
    .all();
  const terByClass = new Map<string, number>();
  for (const f of feeRows) {
    // The SEC reports 0 for a fee it has no figure for, never for a free fund (see
    // `upsertFundFees`, which derives the parent's fee the same way).
    const ter = f.rate || f.ceiling;
    if (ter) terByClass.set(`${f.projId}:${f.className}`, ter);
  }

  const parents = new Map(
    db
      .select({
        id: fundCatalog.projId,
        status: fundCatalog.status,
        regisDate: fundCatalog.regisDate,
        initDate: fundCatalog.initDate,
      })
      .from(fundCatalog)
      .all()
      .map((r) => [r.id, r]),
  );
  const holders = new Map(
    db
      .select({
        ticker: fundShareClasses.ticker,
        projId: fundShareClasses.projId,
        className: fundShareClasses.className,
      })
      .from(fundShareClasses)
      .where(isNotNull(fundShareClasses.ticker))
      .all()
      .map((r) => [r.ticker, r]),
  );

  // Formal factsheet dividend-policy codes per (projId, className) — landed by
  // the catalog transform (which runs before this job on the nightly schedule).
  // Authoritative where present; the Thai-text parse below stays the fallback.
  const divPolicyByKey = new Map(
    getMarketDb()
      .select({
        projId: fundDividendPolicy.projId,
        className: fundDividendPolicy.fundClassName,
        code: fundDividendPolicy.dividendPolicy,
      })
      .from(fundDividendPolicy)
      .all()
      .filter((r) => r.code)
      .map((r) => [`${r.projId}:${r.className}`, r.code as string]),
  );

  const claims = new Map<string, CodeClaim[]>();
  const listedFunds = new Set<string>();
  const listedClasses = new Set<string>();
  let skippedNoParent = 0;
  let skippedNoTicker = 0;

  for (const profile of profiles) {
    const ticker = deriveTicker(profile.proj_abbr_name, profile.fund_class_name);
    if (!ticker) {
      skippedNoTicker++;
      continue;
    }
    const parent = parents.get(profile.proj_id);
    if (!parent) {
      skippedNoParent++;
      continue;
    }
    const className = (profile.fund_class_name ?? "main").trim() || "main";
    listedFunds.add(profile.proj_id);
    listedClasses.add(`${profile.proj_id}:${className}`);
    const holder = holders.get(ticker);
    const claim: CodeClaim = {
      profile,
      className,
      active: parent.status === "active",
      holder: holder?.projId === profile.proj_id && holder.className === className,
      since: parent.regisDate ?? parent.initDate ?? "",
    };
    const rivals = claims.get(ticker);
    if (rivals) rivals.push(claim);
    else claims.set(ticker, [claim]);
  }

  const rows: ShareClassInsert[] = [];
  for (const [ticker, rivals] of claims) {
    const { profile: p, className, active } = rivals.sort(compareClaims)[0];
    // A partial enumeration (`limit`, a page the SEC didn't serve) can miss the owner
    // of the code. Its fund keeps it when unlisted, unless it is closed and an active
    // fund claims it; and a closed fund never takes it from an active one whose class
    // is merely missing.
    const holder = holders.get(ticker);
    if (holder) {
      const holderActive = parents.get(holder.projId)?.status === "active";
      const missing =
        holderActive && !active
          ? !listedClasses.has(`${holder.projId}:${holder.className}`)
          : holderActive === active && !listedFunds.has(holder.projId);
      if (missing) continue;
    }
    rows.push({
      projId: p.proj_id,
      className,
      ticker,
      classDetailTh: p.fund_class_detail ?? null,
      distributionPolicy:
        distributionFromDividendPolicy(divPolicyByKey.get(`${p.proj_id}:${className}`)) ??
        classifyDistribution(p.fund_class_detail),
      investorType: classifyInvestorType(p.fund_class_detail),
      taxIncentiveType: classifyTaxIncentive(p.fund_class_tax_incentive_type),
      isinCode: p.fund_class_isin_code ?? null,
      currentTer: terByClass.get(`${p.proj_id}:${className}`) ?? null,
    });
  }

  upsertShareClasses(rows);
  return {
    classesSeen: profiles.length,
    classesUpserted: rows.length,
    skippedNoParent,
    skippedNoTicker,
  };
}
