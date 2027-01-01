import "server-only";
import { and, eq, inArray, isNotNull } from "drizzle-orm";
import { inferHoldingCurrency } from "@/lib/market/currency";
import { quoteCacheKey, tickerKey } from "@/lib/market/sources";
import { cashAccountKey, type EarmarkInput, resolveEarmarks } from "@/lib/portfolio/earmarks";
import { customAssetPrice } from "@/lib/portfolio/estimated-price";
import type { FundClosure } from "@/lib/portfolio/fund-closure";
import type { ProjectedPosition } from "@/lib/portfolio/project-positions";
import type { IndexFacts } from "../../static/types";
import { getDb } from "../context";
import { buckets, holdings, transactions } from "../schema";
import { listBrokerConnections } from "./broker-connections";
import { listEarmarks } from "./earmarks";
import { keyByFund } from "./fund-positions";
import { navTickerFor } from "./funds";
import { enrichHoldingsWithCatalog } from "./holding-enrichment";
import { projectBucket, rebuildHoldingsForBucket } from "./project-holdings";
import { ownedBy } from "./scope";

/** The stored holdings row: instrument metadata + identity only — NO position. */
export type HoldingRow = typeof holdings.$inferSelect;
export type HoldingInsert = typeof holdings.$inferInsert;
export type HoldingUpdate = Partial<Omit<HoldingInsert, "id" | "createdAt">>;

/**
 * A holding as the app reads it: the stored metadata row PLUS the live position
 * (`units`/`avgCost`) folded from the ledger on read (ADR 0004). The position is
 * never stored — the `holdings` table holds only the instrument metadata that has
 * no home in the ledger (name, asset class, quote source, portfolio). So units,
 * cost, value, gains, and weight always reflect the latest NAV and can't disagree
 * with the analytics, which folds the same ledger.
 */
export type Holding = HoldingRow & {
  units: number;
  avgCost: number | null;
  /** Rows of this position that need a pick of fund, or whose pick the data
   * contradicts (ADR 0007): how many, and the first, which History opens. */
  fundCheck?: FundCheck;
  /** SEC risk-spectrum code, overlaid from the catalog (market.db) by
   * enrichHoldingsWithCatalog — absent for non-catalog holdings. */
  riskSpectrum?: string | null;
  /** Instrument type for a US (`market`) holding — "etf" | "stock", overlaid from
   * us_securities by enrichHoldingsWithCatalog. Absent for Thai funds (identified
   * by quoteSource) and unresolved/custom holdings. Drives the row type chip. */
  instrumentType?: "stock" | "etf" | null;
  /** Derived exposure region ("US"/"Intl"/"EM"/"Global") for a US ETF, overlaid
   * from us_securities (N-PORT look-through). Absent otherwise. Drives the row's
   * line-2 geography for ETFs beyond the curated starter map. */
  exposureRegion?: string | null;
  /**
   * Broker name when this holding was imported from a connected broker, else
   * null. RELIABLE: derived only from ledger rows carrying a non-null
   * `external_id` (the dedup anchor that only broker imports stamp) — a
   * manually-entered holding whose free-text `source` merely names a broker is
   * NOT flagged. Drives the "synced" icon in the holdings list.
   * See {@link projectBucket}.
   */
  syncedBroker?: string | null;
  /**
   * The ticker this holding's NAV is cached under when it is neither the shown
   * ticker nor the fund's current code: the anchor-scoped ticker of a class whose
   * code a DIFFERENT fund took (see `navTickerFor`). Overlaid by
   * enrichHoldingsWithCatalog; absent otherwise. Internal, never displayed.
   */
  navTicker?: string;
  /**
   * The code this holding's ledger rows carry, set only when `ticker` shows a
   * different one (the fund's current code after a rename). A row recorded for
   * this holding goes under this code so it offsets the units held under it.
   * Overlaid by enrichHoldingsWithCatalog; absent otherwise.
   */
  ledgerTicker?: string;
  /**
   * The latest price recorded in the ledger, in baht. For a custom (`manual`) asset it
   * is the current price (`customAssetPrice`, the rule the analytics follow); with
   * `navTicker`, the first stand-in while that NAV isn't cached (see
   * `retiredFallbackPrice`). Absent otherwise.
   */
  recordedPrice?: number;
  /**
   * Set when the fund this holding is bound to has closed (liquidated, matured or
   * canceled), overlaid by enrichHoldingsWithCatalog from that fund's catalog
   * status; null or absent while it is offered. Its value is unchanged (the last
   * NAV); the holding surfaces flag it for review.
   */
  fundClosure?: FundClosure | null;
  /**
   * The reserved part of a cash account's balance, in its own currency: what its
   * earmark sets aside, capped at the balance (`resolveEarmarks`). Absent when nothing
   * is reserved. Derived on read, like the position.
   */
  reservedUnits?: number;
  /** What the catalog says about the index this fund follows; absent when it says nothing. */
  indexFacts?: IndexFacts;
};

/** Rows of a position that need a pick of fund: how many, and the first in the ledger. */
export interface FundCheck {
  count: number;
  firstRowId: number;
}

const fundCheckOf = (ids: readonly number[] | undefined): { fundCheck?: FundCheck } =>
  ids?.length ? { fundCheck: { count: ids.length, firstRowId: ids[0] } } : {};

/** Overlay the live fold onto stored rows. A row the ledger no longer folds to a
 * held position is OMITTED — the fold, not the row, decides what you hold (a
 * sold-out holding's row is already gone, deleted by the rebuild). */
function overlayLive(rows: HoldingRow[], stale?: Set<string>): Holding[] {
  if (rows.length === 0) return [];
  const buckets = new Set(rows.map((h) => h.bucketId));
  const live = new Map<string, ProjectedPosition>();
  const toCheck = new Map<string, number[]>();
  const synced = new Map<string, string>();
  for (const b of buckets) {
    const folded = projectBucket(b);
    for (const p of folded.positions) live.set(`${b} ${tickerKey(p.ticker)}`, p);
    for (const [k, ids] of folded.toCheck) toCheck.set(`${b} ${k}`, ids);
    for (const [k, broker] of folded.synced) synced.set(`${b} ${k}`, broker);
  }
  const out: Holding[] = [];
  const matched = new Set<string>();
  for (const h of rows) {
    // A catalog change since the last rebuild (a rename) can move the key: the fund
    // the row was last folded to says where its position is now.
    const p =
      live.get(`${h.bucketId} ${h.positionKey ?? tickerKey(h.ticker)}`) ??
      (h.catalogProjId ? live.get(`${h.bucketId} ${tickerKey(navTickerFor(h))}`) : undefined);
    if (!p) continue;
    const key = `${h.bucketId} ${tickerKey(p.ticker)}`;
    matched.add(key);
    out.push({
      ...h,
      ...fundCheckOf(toCheck.get(key)),
      units: p.units,
      avgCost: p.avgCost,
      acquiredOn: h.acquiredOn ?? p.acquiredOn,
      syncedBroker: synced.get(key) ?? null,
    });
  }
  // A position with no row moved to another fund since the last rebuild. (A row with
  // no position may only be waiting for a price, so it alone never triggers one.)
  if (stale) for (const k of live.keys()) if (!matched.has(k)) stale.add(k.split(" ")[0]);
  return out;
}

/** Mark one holding "No target", or clear it. The user's own rows only. */
export function setHoldingNoTarget(id: number, noTarget: boolean): void {
  getDb()
    .update(holdings)
    .set({ noTarget, updatedAt: new Date().toISOString() })
    .where(and(eq(holdings.id, id), inArray(holdings.bucketId, ownedBucketIds())))
    .run();
}

/** Overlay each custom asset's current price: it has no feed, only what the ledger records. */
function withCustomPrices(list: Holding[]): Holding[] {
  if (!list.some((h) => h.quoteSource === "manual")) return list;
  const rows = keyByFund(
    getDb()
      .select()
      .from(transactions)
      .where(inArray(transactions.bucketId, ownedBucketIds()))
      .all(),
  );
  return list.map((h) => {
    if (h.quoteSource !== "manual") return h;
    const price = customAssetPrice(rows, {
      bucketId: h.bucketId,
      ticker: h.positionKey ?? h.ticker,
    });
    return { ...h, recordedPrice: price ?? undefined };
  });
}

/** Everything a folded holding gets on top of its position. */
const overlayFacts = (list: Holding[]): Holding[] =>
  withReserves(withCustomPrices(enrichHoldingsWithCatalog(list)));

/** Overlay each cash account's reserved part, resolved against the user's earmarks. */
function withReserves(list: Holding[]): Holding[] {
  if (!list.some((h) => h.quoteSource === "cash")) return list;
  const reserved = new Map(
    resolveEarmarks(
      list
        .filter((h) => h.quoteSource === "cash")
        .map((h) => ({
          bucketId: h.bucketId,
          ticker: h.ticker,
          balance: h.units,
          currency: inferHoldingCurrency(h.quoteSource, h.ticker, h.currency),
        })),
      listEarmarks() as EarmarkInput[],
    ).map((r) => [cashAccountKey(r.bucketId, r.ticker), r.effective]),
  );
  return list.map((h) => {
    const units =
      h.quoteSource === "cash" ? reserved.get(cashAccountKey(h.bucketId, h.ticker)) : undefined;
    return units ? { ...h, reservedUnits: units } : h;
  });
}

/**
 * Subquery: ids of the buckets the current context may see (ownedBy semantics —
 * the caller's buckets in a request, the NULL-owned single-owner set in jobs).
 * Holdings carry no user_id of their own; every holdings read scopes through
 * this so one user's instrument list can never reach another's request. Jobs
 * that genuinely need every user's refs read the table directly with their own
 * loudly-documented query (see lib/jobs/refresh-tracked-market.ts).
 */
function ownedBucketIds() {
  return getDb().select({ id: buckets.id }).from(buckets).where(ownedBy(buckets.userId));
}

/**
 * The distinct `{source, ticker}` quote refs of the CURRENT USER's held
 * instruments — metadata rows only, no ledger fold. Cheap enough for a hot
 * request path: the quotes-refresh route uses it to derive the user's refs
 * server-side so the client doesn't have to fetch holdings first (request
 * waterfall). User-scoped: a refresh spends provider quota only on the
 * caller's own symbols and never reveals what other accounts hold.
 */
export function listHeldQuoteRefs(): { source: string; ticker: string }[] {
  const rows = getDb()
    .select({
      ticker: holdings.ticker,
      source: holdings.quoteSource,
      catalogProjId: holdings.catalogProjId,
      catalogClassName: holdings.catalogClassName,
      catalogIsin: holdings.catalogIsin,
    })
    .from(holdings)
    .where(inArray(holdings.bucketId, ownedBucketIds()))
    .all();
  const seen = new Set<string>();
  const out: { source: string; ticker: string }[] = [];
  for (const r of rows) {
    // Refresh/look up NAV where it is cached: a renamed fund's stored ticker
    // is the old code but its cache lives under the new one, and a class whose code
    // a different fund took is priced under its own anchor-scoped ticker.
    const ticker = navTickerFor({ ...r, quoteSource: r.source });
    const key = `${r.source}:${ticker}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ source: r.source, ticker });
  }
  return out;
}

/**
 * The combined `${source}:${ticker}` quote cache keys for the current user's
 * held instruments — the exact `fund_quotes.ticker`/`nav_history.ticker` keys
 * (built through `quoteCacheKey`, so case matches the cache). Pass these to
 * `listFundQuotes(keys)` instead of loading the whole table: the analysis and
 * advisor paths only ever read quotes for funds the user holds, so an unfiltered
 * scan grows with the global catalog, not the caller's portfolio.
 */
export function listHeldQuoteKeys(): string[] {
  return listHeldQuoteRefs().map((r) => quoteCacheKey(r.source, r.ticker));
}

/**
 * Holdings visible to the current context, optionally narrowed to one bucket.
 * Always bucket-ownership-scoped — even with an explicit `bucketId`, a foreign
 * bucket folds to an empty list rather than another user's rows (defense in
 * depth under the route-level getBucket guards).
 */
export function listHoldings(bucketId?: string): Holding[] {
  const scope = inArray(holdings.bucketId, ownedBucketIds());
  const rows = getDb()
    .select()
    .from(holdings)
    .where(bucketId ? and(eq(holdings.bucketId, bucketId), scope) : scope)
    .all();
  // A catalog change since the last rebuild (a fund listed late, a date corrected)
  // can move a position to another fund (ADR 0007): rebuild those buckets once, so
  // their rows follow before the nightly reconcile does it.
  const stale = new Set<string>();
  const first = overlayLive(rows, stale);
  if (stale.size === 0) return overlayFacts(first);
  for (const b of stale) rebuildHoldingsForBucket(b);
  const again = getDb()
    .select()
    .from(holdings)
    .where(bucketId ? and(eq(holdings.bucketId, bucketId), scope) : scope)
    .all();
  return overlayFacts(overlayLive(again));
}

/** The code a held position's ledger rows carry, and how that position is priced. */
export interface LedgerCode {
  ticker: string;
  quoteSource: string;
}

/**
 * Where a row recorded into `bucketId` under a code the portfolio SHOWS should go:
 * each shown code of a renamed holding (its current code, `ticker`) mapped to the
 * code its ledger rows carry (`ledgerTicker`), keyed by `tickerKey`. Only where it
 * is unambiguous: the portfolio holds no position under the shown code itself, and
 * exactly one ledger code shows as it. Anything else is left out, so the row keeps
 * the code it was given.
 */
export function heldLedgerCodes(bucketId: string): Map<string, LedgerCode> {
  const held = listHoldings(bucketId);
  const direct = new Set(held.map((h) => tickerKey(h.ledgerTicker ?? h.ticker)));
  const shown = new Map<string, Map<string, LedgerCode>>();
  for (const h of held) {
    if (!h.ledgerTicker) continue;
    const key = tickerKey(h.ticker);
    const codes = shown.get(key) ?? new Map<string, LedgerCode>();
    codes.set(tickerKey(h.ledgerTicker), { ticker: h.ledgerTicker, quoteSource: h.quoteSource });
    shown.set(key, codes);
  }
  const out = new Map<string, LedgerCode>();
  for (const [key, codes] of shown) {
    if (direct.has(key) || codes.size !== 1) continue;
    out.set(key, [...codes.values()][0]);
  }
  return out;
}

export function getHolding(id: number): Holding | undefined {
  // Bucket-ownership-scoped like every holdings read: a foreign id resolves to
  // undefined (ids are sequential integers — don't rely on them being secret).
  const row = getDb()
    .select()
    .from(holdings)
    .where(and(eq(holdings.id, id), inArray(holdings.bucketId, ownedBucketIds())))
    .get();
  if (!row) return undefined;
  // Load by id even when the ledger folds to no position (units 0) — the metadata
  // row exists and may need editing.
  const { positions, toCheck, synced } = projectBucket(row.bucketId);
  const at = (key: string) => positions.find((x) => tickerKey(x.ticker) === key);
  const p =
    at(row.positionKey ?? tickerKey(row.ticker)) ??
    (row.catalogProjId ? at(tickerKey(navTickerFor(row))) : undefined);
  const syncedBroker =
    synced.get(p ? tickerKey(p.ticker) : (row.positionKey ?? tickerKey(row.ticker))) ?? null;
  const fundCheck = p ? fundCheckOf(toCheck.get(tickerKey(p.ticker))) : {};
  return overlayFacts([
    { ...row, ...fundCheck, units: p?.units ?? 0, avgCost: p?.avgCost ?? null, syncedBroker },
  ])[0];
}

/**
 * Rename a `source` label across all holdings in the given buckets. The caller
 * passes the user's own bucket ids (resolved via the user-scoped listBuckets in
 * the route), so a user can only rewrite their own holdings. Empty `to` clears
 * the label (NULL). Returns the number of rows changed.
 */
export function renameHoldingSource(bucketIds: string[], from: string, to: string): number {
  if (bucketIds.length === 0) return 0;
  const db = getDb();
  // `source` is ledger-carried identity (ADR 0004): rename it on the ledger too,
  // or the next projection rebuild would revert the holding rows. Both are kept
  // in step so they never disagree.
  db.update(transactions)
    .set({ source: to || null })
    .where(and(eq(transactions.source, from), inArray(transactions.bucketId, bucketIds)))
    .run();
  const res = db
    .update(holdings)
    .set({ source: to || null, updatedAt: new Date().toISOString() })
    .where(and(eq(holdings.source, from), inArray(holdings.bucketId, bucketIds)))
    .run();
  return res.changes;
}

/**
 * The source labels in these buckets that belong to a LIVE broker connection: the
 * provenance (`source`) of ledger rows carrying an `external_id` whose broker and
 * `external_account` still map to a current `brokerConnections` row. Renaming one
 * would desync it from the connector — the next sync re-stamps the old label and
 * the source splits in two — so the rename flow refuses these. Once a broker is
 * disconnected its connection rows are gone, so its label drops out of this set and
 * becomes renamable again (no live sync can re-stamp it).
 */
export function managedSourceLabels(bucketIds: string[]): Set<string> {
  const out = new Set<string>();
  if (bucketIds.length === 0) return out;
  // Account code → the brokers it's linked under. A code alone isn't unique
  // across brokers, so a row counts only when its dedup key (`<broker>:<code>:…`)
  // names one of them.
  const sourcesByAccount = new Map<string, string[]>();
  for (const c of listBrokerConnections()) {
    sourcesByAccount.set(c.accountCode, [...(sourcesByAccount.get(c.accountCode) ?? []), c.source]);
  }
  const liveAccounts = [...sourcesByAccount.keys()];
  if (liveAccounts.length === 0) return out;
  const rows = getDb()
    .select({
      source: transactions.source,
      externalId: transactions.externalId,
      externalAccount: transactions.externalAccount,
    })
    .from(transactions)
    .where(
      and(
        inArray(transactions.bucketId, bucketIds),
        isNotNull(transactions.externalId),
        inArray(transactions.externalAccount, liveAccounts),
        isNotNull(transactions.source),
      ),
    )
    .all();
  for (const r of rows) {
    const linked = sourcesByAccount.get(r.externalAccount ?? "") ?? [];
    if (!linked.some((src) => r.externalId?.startsWith(`${src}:${r.externalAccount}:`))) continue;
    const s = r.source?.trim();
    if (s) out.add(s);
  }
  return out;
}

/**
 * Distinct source labels across the given buckets with their holding counts, each
 * flagged `managed` when it belongs to a live broker connection (see
 * {@link managedSourceLabels}). Drives Settings → Sources: a managed label is kept
 * in step with its connection, so it's shown read-only rather than free-text
 * renamable.
 */
export function sourceLabelSummary(
  bucketIds: string[],
): { source: string; count: number; managed: boolean }[] {
  if (bucketIds.length === 0) return [];
  const rows = getDb()
    .select({ source: holdings.source })
    .from(holdings)
    .where(and(inArray(holdings.bucketId, bucketIds), isNotNull(holdings.source)))
    .all();
  const counts = new Map<string, number>();
  for (const r of rows) {
    const s = r.source?.trim();
    if (s) counts.set(s, (counts.get(s) ?? 0) + 1);
  }
  const managed = managedSourceLabels(bucketIds);
  return [...counts.entries()]
    .map(([source, count]) => ({ source, count, managed: managed.has(source) }))
    .sort((a, b) => a.source.localeCompare(b.source));
}
