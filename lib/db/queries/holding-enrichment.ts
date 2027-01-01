import "server-only";
import { and, desc, eq, gt, inArray, sql } from "drizzle-orm";
import { isSetTicker } from "../../market/set-symbols";
import { ownFee, publishedFee } from "../../market/share-class-select";
import { tickerKey } from "../../market/sources";
import { readIndexName } from "../../market/tracked-index";
import { cleanUsSecurityName } from "../../market/us-security-name";
import { type FundClosure, fundClosure } from "../../portfolio/fund-closure";
import { translateThaiPolicy } from "../../portfolio/holding-taxonomy";
import { getDb, getMarketDb } from "../context";
import { fundCatalog, fundShareClasses, transactions } from "../schema";
import { trackedIndexes } from "./fund-facts";
import { listFundsUnderCode, navTickerFor, resolveCatalogSymbol } from "./funds";
import type { Holding } from "./holdings";
import { setFactsByTicker } from "./set-securities";
import { resolveUsHoldings } from "./us-securities";

export interface CatalogHoldingMetadata {
  thaiName: string | null;
  englishName: string | null;
  category: string | null;
  assetClass: string | null;
  region: string | null;
  ter: number | null;
  /** SEC risk-spectrum code (RS1…RS8, RS81) — drives the holding swatch color. */
  riskSpectrum: string | null;
  /** Set when the fund has closed (its catalog status is inactive), else null. */
  fundClosure: FundClosure | null;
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

const CATALOG_FIELDS = [
  "thaiName",
  "englishName",
  "category",
  "assetClass",
  "region",
  "ter",
  "riskSpectrum",
] as const;
export type CatalogOwnedField = (typeof CATALOG_FIELDS)[number];

export function stripCatalogOwnedFields<T extends Partial<Record<CatalogOwnedField, unknown>>>(
  patch: T,
): Omit<T, CatalogOwnedField> {
  const out = { ...patch };
  for (const key of CATALOG_FIELDS) delete out[key];
  return out;
}

function displayRegion(region: string | null): string | null {
  switch (region) {
    case "domestic":
      return "Thailand";
    case "foreign":
      return "Foreign";
    case "mixed":
      return "Mixed";
    default:
      return region;
  }
}

export function catalogMetadataForHoldings(tickers: string[]): Map<string, CatalogHoldingMetadata> {
  const cleaned = [...new Set(tickers.map((t) => t.trim().toUpperCase()).filter(Boolean))];
  const out = new Map<string, CatalogHoldingMetadata>();
  if (cleaned.length === 0) return out;

  const db = getMarketDb();
  for (const r of db
    .select({
      ticker: fundShareClasses.ticker,
      thaiName: fundCatalog.thaiName,
      englishName: fundCatalog.englishName,
      fundType: fundCatalog.fundType,
      policyDesc: fundCatalog.policyDesc,
      policyDescTh: fundCatalog.policyDescTh,
      assetClass: fundCatalog.assetClass,
      investRegion: fundCatalog.investRegion,
      riskSpectrum: fundCatalog.riskSpectrum,
      shareTer: fundShareClasses.currentTer,
      fundTer: fundCatalog.currentTer,
      classCount: sql<number>`(SELECT count(*) FROM ${fundShareClasses} c
        WHERE c.proj_id = ${fundCatalog.projId} AND c.ticker IS NOT NULL)`,
      status: fundCatalog.status,
      secStatus: fundCatalog.secStatus,
      cancelDate: fundCatalog.cancelDate,
    })
    .from(fundShareClasses)
    .innerJoin(fundCatalog, eq(fundShareClasses.projId, fundCatalog.projId))
    .where(inArray(sql`upper(${fundShareClasses.ticker})`, cleaned))
    // "active" sorts before "inactive": a live class wins a code it shares with a
    // closed one.
    .orderBy(fundCatalog.status)
    .all()) {
    const ticker = r.ticker?.toUpperCase();
    if (!ticker || out.has(ticker)) continue;
    out.set(ticker, {
      thaiName: r.thaiName,
      englishName: r.englishName,
      category: r.policyDescTh ?? r.policyDesc ?? r.fundType,
      assetClass: r.assetClass,
      region: displayRegion(r.investRegion),
      ter: ownFee(r.fundTer, r.shareTer, r.classCount),
      riskSpectrum: r.riskSpectrum,
      fundClosure: fundClosure(r),
    });
  }

  for (const r of db
    .select({
      ticker: fundCatalog.abbrName,
      thaiName: fundCatalog.thaiName,
      englishName: fundCatalog.englishName,
      fundType: fundCatalog.fundType,
      policyDesc: fundCatalog.policyDesc,
      policyDescTh: fundCatalog.policyDescTh,
      assetClass: fundCatalog.assetClass,
      investRegion: fundCatalog.investRegion,
      riskSpectrum: fundCatalog.riskSpectrum,
      ter: fundCatalog.currentTer,
      status: fundCatalog.status,
      secStatus: fundCatalog.secStatus,
      cancelDate: fundCatalog.cancelDate,
    })
    .from(fundCatalog)
    .where(inArray(sql`upper(${fundCatalog.abbrName})`, cleaned))
    // A reused code can name a closed fund and the live one: the live one wins, so
    // an active holding never takes a closed namesake's facts or closure. That holds
    // across both queries: a closed fund that kept its class row loses the code to
    // a live fund listed only here, while a live fund's own class row (and its
    // class TER) is never replaced.
    .orderBy(fundCatalog.status)
    .all()) {
    const ticker = r.ticker?.toUpperCase();
    if (!ticker) continue;
    const closure = fundClosure(r);
    const prev = out.get(ticker);
    if (prev && (!prev.fundClosure || closure)) continue;
    out.set(ticker, {
      thaiName: r.thaiName,
      englishName: r.englishName,
      category: r.policyDescTh ?? r.policyDesc ?? r.fundType,
      assetClass: r.assetClass,
      region: displayRegion(r.investRegion),
      ter: r.ter,
      riskSpectrum: r.riskSpectrum,
      fundClosure: closure,
    });
  }

  return out;
}

/**
 * The latest positive market price recorded in a holding's own ledger, if any:
 * latest trade date, then latest entry, the same rule as `isLaterRecordedPrice`
 * (which the analytics use), so both views pick the same price.
 */
function latestRecordedPrice(bucketId: string, ticker: string): number | null {
  const row = getDb()
    .select({ price: transactions.marketPrice })
    .from(transactions)
    .where(
      and(
        eq(transactions.bucketId, bucketId),
        sql`upper(${transactions.ticker}) = ${ticker.trim().toUpperCase()}`,
        gt(transactions.marketPrice, 0),
      ),
    )
    .orderBy(desc(transactions.tradeDate), desc(transactions.id))
    .get();
  return row?.price ?? null;
}

export function isCatalogHolding(ticker: string): boolean {
  return catalogMetadataForHoldings([ticker]).has(ticker.trim().toUpperCase());
}

const classKey = (projId: string, className: string | null) =>
  `${projId}\u0000${className ?? "main"}`;

/**
 * Each class's own catalog facts by its fund, whatever code it has: a bound holding
 * takes them from the fund it is bound to, never from another fund under its code.
 */
function catalogMetadataForClasses(
  classes: ReadonlyArray<{ projId: string; className: string | null }>,
): Map<string, CatalogHoldingMetadata> {
  const out = new Map<string, CatalogHoldingMetadata>();
  const projIds = [...new Set(classes.map((c) => c.projId))];
  if (projIds.length === 0) return out;
  const db = getMarketDb();
  const funds = new Map(
    db
      .select({
        projId: fundCatalog.projId,
        thaiName: fundCatalog.thaiName,
        englishName: fundCatalog.englishName,
        fundType: fundCatalog.fundType,
        policyDesc: fundCatalog.policyDesc,
        policyDescTh: fundCatalog.policyDescTh,
        assetClass: fundCatalog.assetClass,
        investRegion: fundCatalog.investRegion,
        riskSpectrum: fundCatalog.riskSpectrum,
        currentTer: fundCatalog.currentTer,
        status: fundCatalog.status,
        secStatus: fundCatalog.secStatus,
        cancelDate: fundCatalog.cancelDate,
      })
      .from(fundCatalog)
      .where(inArray(fundCatalog.projId, projIds))
      .all()
      .map((f) => [f.projId, f]),
  );
  const listed = db
    .select({
      projId: fundShareClasses.projId,
      className: fundShareClasses.className,
      ticker: fundShareClasses.ticker,
      ter: fundShareClasses.currentTer,
    })
    .from(fundShareClasses)
    .where(inArray(fundShareClasses.projId, projIds))
    .all();
  const classOf = new Map(listed.map((c) => [classKey(c.projId, c.className), c]));
  const liveCount = new Map<string, number>();
  for (const c of listed) if (c.ticker) liveCount.set(c.projId, (liveCount.get(c.projId) ?? 0) + 1);
  for (const { projId, className } of classes) {
    const fund = funds.get(projId);
    if (!fund) continue;
    const key = classKey(projId, className);
    const cls = classOf.get(key);
    out.set(key, {
      thaiName: fund.thaiName,
      englishName: fund.englishName,
      category: fund.policyDescTh ?? fund.policyDesc ?? fund.fundType,
      assetClass: fund.assetClass,
      region: displayRegion(fund.investRegion),
      // A class the catalog hasn't listed yet takes the fund's fee.
      ter: cls
        ? ownFee(fund.currentTer, cls.ter, liveCount.get(projId) ?? 0)
        : publishedFee(fund.currentTer),
      riskSpectrum: fund.riskSpectrum,
      fundClosure: fundClosure(fund),
    });
  }
  return out;
}

/** A fund's own catalog facts, looked up past its code (which another fund now has). */
function catalogMetadataForFund(
  projId: string,
  className: string | null,
): CatalogHoldingMetadata | null {
  return (
    catalogMetadataForClasses([{ projId, className }]).get(classKey(projId, className)) ?? null
  );
}

/** Index facts by proj_id, for the funds the catalog says anything about. */
function indexFactsForFunds(projIds: readonly string[]): Map<string, IndexFacts> {
  const ids = [...new Set(projIds.filter(Boolean))];
  const out = new Map<string, IndexFacts>();
  if (ids.length === 0) return out;
  const tracked = trackedIndexes();
  for (const f of getMarketDb()
    .select({
      projId: fundCatalog.projId,
      family: fundCatalog.indexFamily,
      region: fundCatalog.regionFocus,
    })
    .from(fundCatalog)
    .where(inArray(fundCatalog.projId, ids))
    .all()) {
    const tracks = tracked[f.projId]?.name ?? null;
    if (tracks || f.family || f.region)
      out.set(f.projId, { tracks, family: f.family, region: f.region });
  }
  return out;
}

const ETF_REGION: Readonly<Record<string, string>> = { US: "us", EM: "emerging", Global: "global" };

/**
 * An ETF is named after the index it tracks, and any word beyond the index ("Equal Weight",
 * "Short", "BuyWrite") makes it another one. Holdings overlap (`tracks_index`) is no proof:
 * an equal-weight fund holds the same companies.
 */
function etfIndexFacts(us: {
  name: string;
  exposureRegion: string | null;
}): IndexFacts | undefined {
  const tracks = readIndexName(us.name)?.name ?? null;
  const region = ETF_REGION[us.exposureRegion ?? ""] ?? null;
  return tracks || region ? { tracks, family: null, region } : undefined;
}

/**
 * Balanced Thai funds (SEC policy ผสม) carry no catalog asset_class, so they'd fall
 * into "Unclassified". Classify them "mixed" from the translated policy so they read as
 * a real (opaque, un-decomposed) sleeve; genuinely unclassifiable funds keep the empty
 * class.
 */
function classifyMixed<T extends Holding>(h: T): T {
  if (!h.assetClass && translateThaiPolicy(h.category) === "Mixed") h.assetClass = "mixed";
  return h;
}

/**
 * Overlay live catalog metadata onto holdings (#235). Each holding is resolved to
 * its current share class through {@link resolveCatalogSymbol} — by the stable
 * `(projId, className)` anchor first, so a fund whose SYMBOL changed still resolves
 * (its old code has left the catalog), falling back to a ticker match. The current
 * name/metadata AND the current symbol are overlaid, so a renamed fund seamlessly
 * shows its new name and code while the ledger keeps the old code as identity.
 */
export function enrichHoldingsWithCatalog<T extends Holding>(holdings: T[]): T[] {
  // Thai holdings resolve through the SEC anchor + batched catalog metadata
  // (unchanged from #235). US (`market`) holdings resolve through their own
  // FIGI anchor against us_securities — same lifecycle, separate catalog.
  // A cash account is named by the user, never a catalog symbol: one that shares
  // a fund's name must not be dressed in that fund's name, class, fees or risk.
  const resolved = holdings.map((h) => ({
    h,
    sym:
      h.quoteSource === "market" || h.quoteSource === "cash"
        ? null
        : resolveCatalogSymbol({
            ticker: h.ticker,
            catalogProjId: h.catalogProjId,
            catalogClassName: h.catalogClassName,
            catalogIsin: h.catalogIsin,
          }),
  }));
  // A bound holding's facts are its own fund's. Only an unbound one goes by its code,
  // where a live fund wins the code from a closed one.
  const isBound = (h: T) => !!(h.catalogProjId || h.catalogIsin);
  const thai = resolved.filter((r) => r.h.quoteSource !== "market" && r.h.quoteSource !== "cash");
  const metadata = catalogMetadataForHoldings(
    thai.filter((r) => !(r.sym && isBound(r.h))).map((r) => r.sym?.currentTicker ?? r.h.ticker),
  );
  const boundMetadata = catalogMetadataForClasses(
    thai.flatMap((r) => (r.sym && isBound(r.h) ? [r.sym] : [])),
  );
  // SET-listed ones (PTT.BK) have a catalog of their own.
  const setFacts = setFactsByTicker(
    holdings.filter((h) => h.quoteSource === "market").map((h) => h.ticker),
  );
  const usHoldings = holdings.filter((h) => h.quoteSource === "market" && !isSetTicker(h.ticker));
  const usRows = resolveUsHoldings(usHoldings);
  const usOf = new Map(usHoldings.map((h, i) => [h, usRows[i]]));
  const fundFacts = indexFactsForFunds(
    resolved.flatMap(({ h, sym }) =>
      h.quoteSource === "thai_mutual_fund" ? [sym?.projId ?? h.catalogProjId ?? ""] : [],
    ),
  );
  return resolved.map(({ h, sym }) => {
    const out = withEvidencedEnd(enrichOne(h, sym));
    const us = usOf.get(h);
    const facts =
      h.quoteSource === "thai_mutual_fund"
        ? fundFacts.get(sym?.projId ?? h.catalogProjId ?? "")
        : us?.securityType === "etf"
          ? etfIndexFacts(us)
          : undefined;
    return facts ? { ...out, indexFacts: facts } : out;
  });

  function enrichOne(h: T, sym: (typeof resolved)[number]["sym"]): T {
    if (h.quoteSource === "cash") return h;
    if (h.quoteSource === "market") {
      const set = setFacts.get(tickerKey(h.ticker));
      if (set) {
        return {
          ...h,
          englishName: set.name,
          assetClass: set.assetClass ?? h.assetClass,
          region: set.region ?? h.region,
          instrumentType: set.instrumentType,
          exposureRegion: set.region,
        } as T;
      }
      const us = usOf.get(h);
      if (!us) return h;
      // Catalog owns the name; keep a non-null asset class the catalog lacks, and
      // overlay the CURRENT symbol after a rename (ledger keeps the old code).
      const tickerOverlay =
        us.currentSymbol !== h.ticker ? { ticker: us.currentSymbol, ledgerTicker: h.ticker } : {};
      return {
        ...h,
        englishName: cleanUsSecurityName(us.name),
        assetClass: us.assetClass ?? h.assetClass,
        region: "United States",
        // Overlay the catalog ETF TER so blended-fee/health count US ETFs — but a
        // user-entered TER wins (broker fee on top, or a stock the user set). The
        // catalog stores a decimal fraction; holdings carry percent points.
        ter: h.ter ?? (us.ter == null ? null : us.ter * 100),
        instrumentType: us.securityType,
        exposureRegion: us.exposureRegion,
        ...tickerOverlay,
      } as T;
    }
    // An anchored holding that no longer resolves has lost its code to a DIFFERENT
    // fund (see resolveCatalogSymbol); a ticker lookup would dress it in that fund's
    // name, fees and risk, so its facts come from its own fund, then from what is
    // stored, and it prices under its retired class's own NAV key, not the code's.
    if (!sym && h.catalogProjId) {
      const navTicker = navTickerFor(h);
      if (navTicker === h.ticker) {
        // Nothing else is known past the code, but a closed fund still says so.
        const closure = catalogMetadataForFund(h.catalogProjId, h.catalogClassName)?.fundClosure;
        return closure ? ({ ...h, fundClosure: closure } as T) : h;
      }
      // Until its own series is fetched, the holdings view values it like the
      // analytics do: its last recorded price, else its average cost.
      const recordedPrice = latestRecordedPrice(h.bucketId, h.ticker);
      // The name is recorded from whatever the code showed that day: recorded after
      // the handover, it is blank (the code) or the other fund's.
      const other = metadata.get(h.ticker.trim().toUpperCase())?.englishName;
      const nameUnknown = h.englishName === h.ticker || h.englishName === other;
      const own = catalogMetadataForFund(h.catalogProjId, h.catalogClassName);
      const known = Object.entries(own ?? {}).filter(([, v]) => v != null);
      return classifyMixed({
        ...h,
        ...Object.fromEntries(known),
        // The stored fee may be a copy of another class's, so unknown wins over it.
        ...(own ? { ter: own.ter } : {}),
        englishName: (nameUnknown && own?.englishName) || h.englishName,
        navTicker,
        ...(recordedPrice ? { recordedPrice } : {}),
      } as T);
    }
    const meta =
      sym && isBound(h)
        ? boundMetadata.get(classKey(sym.projId, sym.className))
        : metadata.get((sym?.currentTicker ?? h.ticker).trim().toUpperCase());
    if (!meta) return h;
    // Show the CURRENT symbol when the fund was renamed (stored ledger ticker is
    // the old code, kept as `ledgerTicker`); a no-op when the held ticker is current.
    const tickerOverlay =
      sym && sym.currentTicker !== h.ticker
        ? { ticker: sym.currentTicker, ledgerTicker: h.ticker }
        : {};
    return classifyMixed({ ...h, ...meta, ...tickerOverlay } as T);
  }
}

/**
 * A closed fund the SEC gives no cancel date for ends where its window under the code
 * does (ADR 0007's evidence: its last own price, or the next fund's start), so its
 * callout can still say when it closed.
 */
function withEvidencedEnd<T extends Holding>(h: T): T {
  const closure = h.fundClosure;
  if (!closure || closure.closedOn || !h.catalogProjId) return h;
  const code = h.ledgerTicker ?? h.ticker;
  const end = listFundsUnderCode(code).find((f) => f.projId === h.catalogProjId)?.end ?? null;
  return end ? { ...h, fundClosure: { ...closure, closedOn: end } } : h;
}
