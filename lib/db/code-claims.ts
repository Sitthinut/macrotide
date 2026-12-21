// The log of every code a share class has carried (`fund_code_claims`, ADR 0007).
// Append-only: a claim is inserted once and later sightings only move its
// `last_seen`. Kept free of the request context (it takes the handles it writes
// to), so both the class refresh and the boot pass can call it.

import { and, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { tickerKey } from "@/lib/market/sources";
import type { AppDb, MarketDb } from "./context";
import { fundCatalog, fundCodeClaims, fundShareClasses, holdings } from "./schema";

export type CodeClaimSource = "class_refresh" | "catalog" | "holding_anchor";

export interface CodeClaim {
  code: string;
  projId: string;
  className: string;
}

const today = () => new Date().toISOString().slice(0, 10);

/**
 * Record that each class carried its code. A claim already in the log keeps its
 * source and first sighting; `seen` moves its last sighting forward. A seed passes
 * `seen: false`, so a re-run leaves the log exactly as it was.
 */
export function recordCodeClaims(
  db: Pick<MarketDb, "insert">,
  claims: readonly CodeClaim[],
  source: CodeClaimSource,
  { seen = true }: { seen?: boolean } = {},
): void {
  const day = today();
  for (const c of claims) {
    const codeKey = tickerKey(c.code);
    if (!codeKey || !c.projId || !c.className) continue;
    const insert = db.insert(fundCodeClaims).values({
      codeKey,
      projId: c.projId,
      className: c.className,
      source,
      firstSeen: day,
      lastSeen: day,
    });
    const target = [fundCodeClaims.codeKey, fundCodeClaims.projId, fundCodeClaims.className];
    (seen
      ? insert.onConflictDoUpdate({
          target,
          set: { lastSeen: sql`max(${fundCodeClaims.lastSeen}, excluded.last_seen)` },
        })
      : insert.onConflictDoNothing({ target })
    ).run();
  }
}

/** The codes the class table and the catalog hold now (see {@link seedCodeClaims}). */
function catalogClaims(market: MarketDb): CodeClaim[] {
  const out: CodeClaim[] = [];
  const hasMain = new Set<string>();
  const hasClasses = new Set<string>();
  for (const c of market
    .select({
      projId: fundShareClasses.projId,
      className: fundShareClasses.className,
      ticker: fundShareClasses.ticker,
    })
    .from(fundShareClasses)
    .all()) {
    hasClasses.add(c.projId);
    if (c.className === "main") hasMain.add(c.projId);
    if (c.ticker) out.push({ code: c.ticker, projId: c.projId, className: c.className });
    if (c.className !== "main")
      out.push({ code: c.className, projId: c.projId, className: c.className });
  }
  // A fund's own code names its "main" class only where it has one, or has no
  // class rows yet (a single-class fund the refresh hasn't listed); a multi-class
  // fund's code is a parent code, not a class anyone holds.
  for (const f of market
    .select({ projId: fundCatalog.projId, abbr: fundCatalog.abbrName })
    .from(fundCatalog)
    .where(isNotNull(fundCatalog.abbrName))
    .all())
    if (f.abbr && (hasMain.has(f.projId) || !hasClasses.has(f.projId)))
      out.push({ code: f.abbr, projId: f.projId, className: "main" });
  return out;
}

/** The one class a fund-only anchor can mean: the fund's single class, or "main" for a
 * fund with none listed. Null when it has several, or no classes are listed yet. */
function onlyClass(market: MarketDb, projId: string): string | null {
  const classes = market
    .select({ className: fundShareClasses.className })
    .from(fundShareClasses)
    .where(eq(fundShareClasses.projId, projId))
    .all();
  if (classes.length === 0) return hasShareClasses(market) ? "main" : null;
  return classes.length === 1 ? classes[0].className : null;
}

/** The class refresh has listed share classes; until then no fund's classes are known. */
function hasShareClasses(market: MarketDb): boolean {
  return !!market.select({ projId: fundShareClasses.projId }).from(fundShareClasses).limit(1).get();
}

/**
 * Fill the log from what the databases already know, on every boot. The catalog's
 * codes (a live class's code, a named class's name, which is its code even after
 * it gave the code up, and a fund's own code where it is held as its "main" class)
 * go in once, while the log holds nothing from the catalog yet: after that the
 * class refresh logs them. The pass waits until share classes are listed: before
 * that every fund looks single-class, and a wrong claim could never be removed. Every
 * anchored holding's code goes in on every boot:
 * the holdings are the only record of renames from before the log existed, as a
 * holding keeps the code it was recorded under and the class it is anchored to.
 * Additive and idempotent.
 */
export function seedCodeClaims(app: AppDb, market: MarketDb): void {
  const logged = market
    .select({ source: fundCodeClaims.source })
    .from(fundCodeClaims)
    .where(inArray(fundCodeClaims.source, ["catalog", "class_refresh"]))
    .limit(1)
    .get();
  const fromCatalog = logged || !hasShareClasses(market) ? [] : catalogClaims(market);
  // Every user's holdings (a boot pass, like the nightly reconcile): only the code
  // and the fund it names reach the shared log, nothing about who holds it.
  const fromHoldings: CodeClaim[] = app
    .select({
      ticker: holdings.ticker,
      projId: holdings.catalogProjId,
      className: holdings.catalogClassName,
    })
    .from(holdings)
    .where(and(eq(holdings.quoteSource, "thai_mutual_fund"), isNotNull(holdings.catalogProjId)))
    .all()
    .map((h) => ({
      code: h.ticker,
      projId: h.projId ?? "",
      className: h.className ?? onlyClass(market, h.projId ?? "") ?? "",
    }));
  market.transaction((tx) => {
    recordCodeClaims(tx, fromCatalog, "catalog", { seen: false });
    recordCodeClaims(tx, fromHoldings, "holding_anchor", { seen: false });
  });
}
