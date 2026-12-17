// Share-class queries — read/write over `fund_share_classes`, the priceable
// units of a fund (one row per SEC share class; see schema). The catalog
// refresh's share-class step upserts them; the Explore screener lists them, the
// fund detail resolves a ticker to its parent + sibling classes, and add-holding
// validates a typed ticker against them.

import "server-only";
import { and, desc, eq, gte, inArray, isNotNull, sql } from "drizzle-orm";
import { quoteCacheKey, retiredClassTicker, tickerKey } from "@/lib/market/sources";
import { recordCodeClaims } from "../code-claims";
import { getDb, getMarketDb } from "../context";
import { fundCatalog, fundQuotes, fundShareClasses, holdings, navHistory } from "../schema";

export type ShareClass = typeof fundShareClasses.$inferSelect;
export type ShareClassInsert = typeof fundShareClasses.$inferInsert;
/** A share class that still claims a ticker — see the `ticker` column note. */
export type LiveShareClass = ShareClass & { ticker: string };

const THAI_SOURCE = "thai_mutual_fund";

/**
 * A class with a NULL `ticker` has been superseded — another class took its code
 * (see `upsertShareClasses`). The row survives as an anchor for holdings recorded
 * against it, but it is no longer priceable, listable, or searchable, so every
 * read filters it out. Pair the SQL predicate with `liveTickers` to narrow the type.
 */
const HAS_TICKER = isNotNull(fundShareClasses.ticker);

const liveTickers = <T extends { ticker: string | null }>(rows: T[]) =>
  rows.filter((r): r is T & { ticker: string } => r.ticker !== null);

/**
 * Re-point a renamed share class's cached NAV to its NEW symbol (#235). When a
 * fund changes its code A→B (proj_id stable), the SEC serves NAV under B going
 * forward; moving the historical `A` cache rows to the `B` key keeps the value
 * chart continuous across the rename (the holding resolves to B via its anchor).
 * market.db is regenerable, so OR REPLACE on a rare key collision is safe.
 */
function repointNavCache(db: ReturnType<typeof getMarketDb>, oldTicker: string, newTicker: string) {
  const oldKey = quoteCacheKey(THAI_SOURCE, oldTicker);
  const newKey = quoteCacheKey(THAI_SOURCE, newTicker);
  if (oldKey === newKey) return; // case-only change → same cache key
  db.run(sql`UPDATE OR REPLACE ${fundQuotes} SET ticker = ${newKey} WHERE ticker = ${oldKey}`);
  db.run(sql`UPDATE OR REPLACE ${navHistory} SET ticker = ${newKey} WHERE ticker = ${oldKey}`);
}

/**
 * Move the cached NAV/quote rows under a code that a DIFFERENT fund has just taken
 * to the retired class's anchor-scoped key (`retiredClassTicker`). The code's key
 * is left empty, so the new fund fills it with its own series and never charts the
 * previous fund's history; holdings of the previous fund keep their last known NAV
 * under the anchor key. market.db is regenerable, so OR REPLACE on a rare key
 * collision is safe.
 *
 * The moved series can already hold the new fund's prices: if the SEC reassigned
 * the code before this sync, a refresh of the code in between fetched the new
 * fund. Those can only be dated on or after the new fund's inception, and the old
 * fund has none after its cancellation, so rows from the earlier of those two
 * dates are dropped (see `handoverCutoff`). The anchor's quote is then reset to its
 * latest remaining row and marked not fully fetched, so the next read fetches the
 * old fund's full history by proj_id (see `getCachedSeries`) and restores any of its
 * own prices in the dropped window. When no row survives, the quote is the new
 * fund's price too and goes with them: the holding is valued at its own recorded
 * price until that fetch. With neither date known nothing is dropped, and the full
 * refetch still overwrites every date the old fund has.
 */
function moveNavCacheToRetiredClass(
  db: ReturnType<typeof getMarketDb>,
  ticker: string,
  retired: { projId: string; className: string },
  claimantProjId: string,
) {
  const key = quoteCacheKey(THAI_SOURCE, ticker);
  const anchorKey = quoteCacheKey(
    THAI_SOURCE,
    retiredClassTicker(retired.projId, retired.className),
  );
  db.run(sql`UPDATE OR REPLACE ${fundQuotes} SET ticker = ${anchorKey} WHERE ticker = ${key}`);
  db.run(sql`UPDATE OR REPLACE ${navHistory} SET ticker = ${anchorKey} WHERE ticker = ${key}`);

  const cutoff = handoverCutoff(db, anchorKey, retired.projId, claimantProjId);
  const dropped = cutoff
    ? db
        .delete(navHistory)
        .where(and(eq(navHistory.ticker, anchorKey), gte(navHistory.date, cutoff)))
        .run().changes
    : 0;
  const latest = db
    .select({ nav: navHistory.nav })
    .from(navHistory)
    .where(eq(navHistory.ticker, anchorKey))
    .orderBy(desc(navHistory.date))
    .get();
  if (!latest && dropped > 0) {
    db.delete(fundQuotes).where(eq(fundQuotes.ticker, anchorKey)).run();
    return;
  }
  // Anchor the quote to the last surviving row; with no history ever behind it, keep
  // the moved quote's NAV (the old fund's only known price) rather than lose it.
  db.update(fundQuotes)
    .set({
      ...(latest ? { nav: latest.nav } : {}),
      d1Pct: null,
      ytdPct: null,
      y1Pct: null,
      deepestRange: null,
    })
    .where(eq(fundQuotes.ticker, anchorKey))
    .run();
}

/**
 * The first date a moved series may hold the claiming fund's prices rather than
 * the retired one's: the claimant's inception, or the day after the retired fund's
 * cancellation, whichever is earlier. Nothing after a cancellation is the retired
 * fund's, so that date always counts. The claimant's inception counts only when it
 * is later than the retired fund's own (or, when that is unknown, than the series'
 * first row): an older fund taking the code, or a re-registration that keeps the
 * original inception date, would cut prices the retired fund plainly owns. Null
 * when neither date is usable: nothing is dropped.
 */
function handoverCutoff(
  db: ReturnType<typeof getMarketDb>,
  anchorKey: string,
  retiredProjId: string,
  claimantProjId: string,
): string | null {
  const datesOf = (projId: string) =>
    db
      .select({ initDate: fundCatalog.initDate, cancelDate: fundCatalog.cancelDate })
      .from(fundCatalog)
      .where(eq(fundCatalog.projId, projId))
      .get();
  const retired = datesOf(retiredProjId);
  const retiredStart =
    retired?.initDate?.slice(0, 10) ||
    db
      .select({ date: navHistory.date })
      .from(navHistory)
      .where(eq(navHistory.ticker, anchorKey))
      .orderBy(navHistory.date)
      .get()?.date;

  const candidates: string[] = [];
  const claimantStart = datesOf(claimantProjId)?.initDate?.slice(0, 10);
  if (claimantStart && retiredStart && claimantStart > retiredStart) candidates.push(claimantStart);
  const retiredEnd = retired?.cancelDate?.slice(0, 10);
  if (retiredEnd) {
    const next = new Date(`${retiredEnd}T00:00:00Z`);
    if (!Number.isNaN(next.getTime())) {
      next.setUTCDate(next.getUTCDate() + 1);
      candidates.push(next.toISOString().slice(0, 10));
    }
  }
  return candidates.length > 0 ? candidates.sort()[0] : null;
}

/** Batch-upsert share classes, keyed on (projId, className). A ticker CHANGE for an
 * existing class re-points its cached NAV to the new symbol so history is continuous. */
export function upsertShareClasses(rows: ShareClassInsert[]): void {
  if (rows.length === 0) return;
  const db = getMarketDb();
  const renames: Array<{ oldTicker: string; newTicker: string }> = [];
  db.transaction((tx) => {
    for (const row of rows) {
      // NON-DESTRUCTIVE by design (the safe number of deletes in this hot path is
      // ZERO — keying a delete on any external id is how the catalog got wiped once).
      // A multi-class rebrand changes the class_name, so the new class lands as a
      // fresh (proj_id, class_name) row and the old one LINGERS, harmlessly: read
      // resolution prefers the most-recently-updated row sharing the ISIN, so it
      // always lands on the live class (resolveCatalogSymbol). A same-class code
      // change (the common single-class rename) re-points the NAV cache below.
      const prior = tx
        .select({ ticker: fundShareClasses.ticker })
        .from(fundShareClasses)
        .where(
          and(
            eq(fundShareClasses.projId, row.projId),
            eq(fundShareClasses.className, row.className),
          ),
        )
        .get();

      // Retire whoever else currently holds this ticker. Thai fund codes get
      // reused, and because this table never deletes, the superseded row was still
      // claiming the code — so the UNIQUE index on `ticker` aborted the whole
      // refresh. Three live cases on 2026-07-22: a fund re-registering under a new
      // proj_id (K-GSF(USD)), a matured fixed-term fund's code recycled for the next
      // term (KTFFE132), and a single-class fund going multi-class so the code moved
      // off its own "main" row (KKP WIN-UH-R).
      //
      // SEC no longer reports the code for that class, so the claim is dead — but
      // the ROW is still an anchor for holdings recorded against it, so it survives
      // with a NULL ticker instead of being deleted. Deletes keyed on an external id
      // are how the catalog got wiped once; the safe number here stays ZERO.
      if (row.ticker) {
        const heldBy = tx
          .select({ projId: fundShareClasses.projId, className: fundShareClasses.className })
          .from(fundShareClasses)
          .where(eq(fundShareClasses.ticker, row.ticker))
          .get();
        if (heldBy && (heldBy.projId !== row.projId || heldBy.className !== row.className)) {
          // The code is leaving that class: keep its claim in the code log.
          recordCodeClaims(
            tx,
            [{ code: row.ticker, projId: heldBy.projId, className: heldBy.className }],
            "class_refresh",
            { seen: false },
          );
          tx.update(fundShareClasses)
            .set({ ticker: null, updatedAt: sql`(CURRENT_TIMESTAMP)` })
            .where(
              and(
                eq(fundShareClasses.projId, heldBy.projId),
                eq(fundShareClasses.className, heldBy.className),
              ),
            )
            .run();
          // A DIFFERENT fund taking the code means the cached NAV under it is the
          // previous fund's price series. Inheriting it would draw a stranger's
          // history on the new fund's chart, so move it to the retired class's own
          // key and let the fetch refill the code for the new fund. (Same fund,
          // code moved between its own classes → the series still belongs to it;
          // keep it.)
          if (heldBy.projId !== row.projId)
            moveNavCacheToRetiredClass(db, row.ticker, heldBy, row.projId);
        }
      }

      tx.insert(fundShareClasses)
        .values(row)
        .onConflictDoUpdate({
          target: [fundShareClasses.projId, fundShareClasses.className],
          set: {
            ticker: row.ticker,
            classDetailTh: row.classDetailTh,
            distributionPolicy: row.distributionPolicy,
            investorType: row.investorType,
            taxIncentiveType: row.taxIncentiveType,
            isinCode: row.isinCode,
            currentTer: row.currentTer,
            updatedAt: sql`(CURRENT_TIMESTAMP)`,
          },
        })
        .run();
      const oldTicker = prior?.ticker;
      if (oldTicker && row.ticker && tickerKey(oldTicker) !== tickerKey(row.ticker))
        renames.push({ oldTicker, newTicker: row.ticker });
      // Log every code this class carries, the one it is giving up included: a
      // rename overwrites `ticker` in place, and the old code is known only here.
      // It is logged without a sighting: an existing claim keeps its last-seen date,
      // and a new one gets today for both dates, the earliest the log knows it.
      const { projId, className } = row;
      if (oldTicker && (!row.ticker || tickerKey(oldTicker) !== tickerKey(row.ticker)))
        recordCodeClaims(tx, [{ code: oldTicker, projId, className }], "class_refresh", {
          seen: false,
        });
      recordCodeClaims(
        tx,
        [
          ...(row.ticker ? [{ code: row.ticker, projId, className }] : []),
          ...(className !== "main" ? [{ code: className, projId, className }] : []),
        ],
        "class_refresh",
      );
    }
    // Re-point inside the SAME transaction (#235): a crash between the share-class
    // upsert and the cache move would otherwise leave NAV under the dead key.
    // better-sqlite3 runs this on the same connection, so it's part of the savepoint.
    for (const r of renames) repointNavCache(db, r.oldTicker, r.newTicker);
  });
}

/**
 * The LIVE share classes of a fund (for the detail class selector), by proj_id.
 * Superseded classes — those whose code was taken by another class, leaving a NULL
 * ticker — are excluded: they aren't priceable, so they can't be selected, charted,
 * or resolved.
 */
export function listShareClassesByProj(projId: string): LiveShareClass[] {
  return liveTickers(
    getMarketDb()
      .select()
      .from(fundShareClasses)
      .where(and(eq(fundShareClasses.projId, projId), HAS_TICKER))
      .all(),
  );
}

/** {@link listShareClassesByProj} for many funds in one query, keyed by proj_id. */
export function listShareClassesByProjs(projIds: string[]): Map<string, LiveShareClass[]> {
  const out = new Map<string, LiveShareClass[]>();
  if (projIds.length === 0) return out;
  // json_each carries the id list as one bound value, so it can't hit SQLite's
  // variable limit however large the catalog grows.
  const rows = getMarketDb()
    .select()
    .from(fundShareClasses)
    .where(
      and(
        sql`${fundShareClasses.projId} IN (SELECT value FROM json_each(${JSON.stringify(projIds)}))`,
        HAS_TICKER,
      ),
    )
    .all();
  for (const c of liveTickers(rows)) {
    const list = out.get(c.projId);
    if (list) list.push(c);
    else out.set(c.projId, [c]);
  }
  return out;
}

/** Resolve a priceable ticker to its share class (+ parent proj_id), or undefined. */
export function getShareClassByTicker(ticker: string): ShareClass | undefined {
  return getMarketDb()
    .select()
    .from(fundShareClasses)
    .where(eq(fundShareClasses.ticker, ticker))
    .get();
}

/** One priceable ticker, joined to its parent's name + raw SEC class. */
export interface ShareClassTicker {
  projId: string;
  ticker: string;
  /** Raw SEC `fund_class_name` ("main" for single-class funds, "MDIVA-A" else). */
  className: string;
  investorType: string | null;
  /** Parent fund abbr (falls back to the ticker) — a label for the NAV fetch. */
  name: string;
}

/**
 * Enumerate every priceable share-class ticker for *active* (Registered/IPO)
 * funds — the work-list for the NAV pre-warm crawler (issue #104). Inner-joined
 * to `fund_catalog` so only currently-offered funds are crawled (liquidated /
 * expired funds are skipped); `name` carries the parent abbr purely to label the
 * fetch.
 *
 * `retailOnly` drops institutional + insurance classes (NULL `investor_type` is
 * kept — single-class "main" funds are unclassified but buyable), the subset an
 * individual can't buy. On multi-class funds that sharply cuts crawl volume.
 */
export function listActiveShareClassTickers(
  opts: { retailOnly?: boolean } = {},
): ShareClassTicker[] {
  const db = getMarketDb();
  const where = [eq(fundCatalog.status, "active"), HAS_TICKER];
  if (opts.retailOnly) {
    where.push(
      sql`(${fundShareClasses.investorType} IS NULL OR ${fundShareClasses.investorType} NOT IN ('institutional', 'insurance'))`,
    );
  }
  const rows = db
    .select({
      projId: fundShareClasses.projId,
      ticker: fundShareClasses.ticker,
      className: fundShareClasses.className,
      investorType: fundShareClasses.investorType,
      name: sql<string>`COALESCE(${fundCatalog.abbrName}, ${fundShareClasses.ticker})`,
    })
    .from(fundShareClasses)
    .innerJoin(fundCatalog, eq(fundShareClasses.projId, fundCatalog.projId))
    .where(and(...where))
    .all();
  return liveTickers(rows);
}

/**
 * The priceable share-class tickers of EVERY fund any user HOLDS (macrotide is
 * multi-user in prod), resolved to their CURRENT code REGARDLESS of catalog status
 * (#235). The universe pre-warm (`listActiveShareClassTickers`) is active-only — so
 * a CLOSED/liquidated or brand-new IPO fund someone holds would never get its NAV
 * warmed and would lose its price. This adds them back: held funds are priced
 * whatever their lifecycle. As a nightly BATCH job (no request context), it reads
 * the holdings table directly across all users — the same all-users pattern as
 * `lib/jobs/refresh-tracked-market.ts` (see `holdings.ts` `ownedBucketIds`); a
 * request-path query would instead scope per user. The catalog (market.db) is
 * joined app-side via the stable `(proj_id, class_name)` anchor (so a renamed
 * holding resolves to its current symbol), with a ticker match for unanchored rows.
 * A holding whose class gave up its code to a DIFFERENT fund is warmed under the
 * retired class's anchor-scoped ticker (`retiredClassTicker`), which the provider
 * fetches by proj_id, never as the fund that now owns the code.
 * Two batched market.db queries — not one per held row — since the held set grows
 * with the whole user base.
 */
export function listHeldShareClassTickers(): ShareClassTicker[] {
  const held = getDb()
    .select({
      projId: holdings.catalogProjId,
      className: holdings.catalogClassName,
      ticker: holdings.ticker,
    })
    .from(holdings)
    .all();
  const db = getMarketDb();
  const cols = {
    projId: fundShareClasses.projId,
    ticker: fundShareClasses.ticker,
    className: fundShareClasses.className,
    investorType: fundShareClasses.investorType,
    name: sql<string>`COALESCE(${fundCatalog.abbrName}, ${fundShareClasses.ticker})`,
  };
  // Partition once: anchored rows resolve by (proj_id, class_name); the rest by an
  // upper-cased ticker match. Then ONE batched query per partition.
  // Anchor pair → every held code recorded against it (users may differ).
  const anchorPairs = new Map<string, Set<string>>();
  const projIds = new Set<string>();
  // Unanchored rows take whichever class owns their code now.
  const unanchoredKeys = new Set<string>();
  // Code → proj_ids it is pinned to by a fund-only anchor (proj_id, no class name).
  const pinnedTo = new Map<string, Set<string>>();
  const addTo = (m: Map<string, Set<string>>, k: string, v: string) =>
    m.set(k, (m.get(k) ?? new Set<string>()).add(v));
  // Held code → the retired anchor rows that reach it. Each follows the code only
  // to a class of its own fund; otherwise it is warmed under its own anchor key.
  const retiredByCode = new Map<string, Array<Omit<ShareClassTicker, "ticker">>>();
  for (const h of held) {
    if (h.projId && h.className) {
      addTo(anchorPairs, `${h.projId} ${h.className}`, h.ticker);
      projIds.add(h.projId);
    } else if (h.projId && h.ticker.trim()) {
      addTo(pinnedTo, tickerKey(h.ticker), h.projId);
    } else if (h.ticker.trim()) {
      unanchoredKeys.add(tickerKey(h.ticker));
    }
  }
  const out = new Map<string, ShareClassTicker>();
  const unlistedPairs = new Set(anchorPairs.keys());
  if (projIds.size > 0) {
    for (const r of db
      .select(cols)
      .from(fundShareClasses)
      .innerJoin(fundCatalog, eq(fundShareClasses.projId, fundCatalog.projId))
      .where(inArray(fundShareClasses.projId, [...projIds]))
      .all()) {
      const heldTickers = anchorPairs.get(`${r.projId} ${r.className}`);
      if (heldTickers === undefined) continue;
      unlistedPairs.delete(`${r.projId}\u0000${r.className}`);
      // The anchored class gave up its code (NULL ticker). Fall through to the
      // ticker pass on the code the user actually holds, but accept its new owner
      // only when it is the SAME fund (a single-class fund going multi-class), so
      // the NAV keeps updating across that handover. A different fund owning the
      // code (a recycled fixed-term code, a re-registration under a new proj_id)
      // is not this holding's fund: the retired class is warmed under its own
      // anchor-scoped key instead (see `retiredClassTicker`).
      if (r.ticker === null) {
        const { ticker: _retired, ...anchor } = r;
        for (const heldTicker of heldTickers) {
          if (!heldTicker.trim()) continue;
          const k = tickerKey(heldTicker);
          retiredByCode.set(k, [...(retiredByCode.get(k) ?? []), anchor]);
        }
        continue;
      }
      out.set(r.ticker, { ...r, ticker: r.ticker });
    }
  }
  // A closed fund another fund beat to the code has no class row at all. It is warmed
  // the same way, once the pass below confirms that another fund owns the code.
  const unlistedByCode = new Map<string, Array<Omit<ShareClassTicker, "ticker">>>();
  for (const pair of unlistedPairs) {
    const [projId, className] = pair.split("\u0000");
    for (const name of anchorPairs.get(pair) ?? []) {
      const k = tickerKey(name);
      const anchor = { projId, className, investorType: null, name };
      unlistedByCode.set(k, [...(unlistedByCode.get(k) ?? []), anchor]);
    }
  }
  const tickerKeys = new Set([
    ...unanchoredKeys,
    ...retiredByCode.keys(),
    ...unlistedByCode.keys(),
    ...pinnedTo.keys(),
  ]);
  const followed = new Set<string>(); // `${code} ${projId}` handed over within a fund
  if (tickerKeys.size > 0) {
    for (const r of liveTickers(
      db
        .select(cols)
        .from(fundShareClasses)
        .innerJoin(fundCatalog, eq(fundShareClasses.projId, fundCatalog.projId))
        .where(inArray(sql`upper(${fundShareClasses.ticker})`, [...tickerKeys]))
        .all(),
    )) {
      const k = tickerKey(r.ticker);
      for (const a of unlistedByCode.get(k) ?? []) {
        if (a.projId === r.projId) continue;
        const ticker = retiredClassTicker(a.projId, a.className);
        out.set(ticker, { ...a, ticker });
      }
      const sameFund = retiredByCode.get(k)?.some((a) => a.projId === r.projId) ?? false;
      if (sameFund) followed.add(`${k} ${r.projId}`);
      const pinned = pinnedTo.get(k)?.has(r.projId) ?? false;
      if (unanchoredKeys.has(k) || sameFund || pinned) out.set(r.ticker, r);
    }
  }
  for (const [k, anchors] of retiredByCode) {
    for (const a of anchors) {
      if (followed.has(`${k} ${a.projId}`)) continue;
      const ticker = retiredClassTicker(a.projId, a.className);
      out.set(ticker, { ...a, ticker });
    }
  }
  return [...out.values()];
}
