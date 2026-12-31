// Securities listed on the Stock Exchange of Thailand: the catalog that names a holding
// (PTT.BK → PTT Public Company Limited) and says which codes are SET codes.

import "server-only";
import { and, eq, inArray, ne, sql } from "drizzle-orm";
import type { SetListing } from "../../market/set-directory";
import { isSetTicker, setCodeOf, setTickerOf } from "../../market/set-symbols";
import { getMarketDb } from "../context";
import { setSecurities } from "../schema";

export type SetSecurity = typeof setSecurities.$inferSelect;

/** Upsert directory rows as active, stamped `seenAt` for {@link markSetDelistedExcept}. */
export function upsertSetSecurities(
  rows: readonly SetListing[],
  seenAt: string,
  source: SetSecurity["source"] = "directory",
): number {
  if (rows.length === 0) return 0;
  const db = getMarketDb();
  const CHUNK = 500;
  db.transaction((tx) => {
    for (let i = 0; i < rows.length; i += CHUNK) {
      tx.insert(setSecurities)
        .values(
          rows
            .slice(i, i + CHUNK)
            .map((r) => ({ ...r, status: "active" as const, source, updatedAt: seenAt })),
        )
        .onConflictDoUpdate({
          target: setSecurities.code,
          set: {
            name: sql`excluded.name`,
            securityType: sql`excluded.security_type`,
            status: sql`excluded.status`,
            source: sql`excluded.source`,
            updatedAt: sql`excluded.updated_at`,
          },
        })
        .run();
    }
  });
  return rows.length;
}

/** Flip directory rows this run didn't see to 'delisted'; they still name a holding. */
export function markSetDelistedExcept(seenAt: string): number {
  return getMarketDb()
    .update(setSecurities)
    .set({ status: "delisted" })
    .where(
      and(
        eq(setSecurities.status, "active"),
        eq(setSecurities.source, "directory"),
        ne(setSecurities.updatedAt, seenAt),
      ),
    )
    .run().changes;
}

/** The catalog rows for these codes or tickers, by plain code. */
export function setSecuritiesByCode(tickers: readonly string[]): Map<string, SetSecurity> {
  const codes = [...new Set(tickers.map(setCodeOf).filter(Boolean))];
  if (codes.length === 0) return new Map();
  const rows = getMarketDb()
    .select()
    .from(setSecurities)
    .where(inArray(setSecurities.code, codes))
    .all();
  return new Map(rows.map((r) => [r.code, r]));
}

export interface SetSuggestion {
  ticker: string;
  code: string;
  name: string;
  securityType: SetSecurity["securityType"];
}

/** Active listings whose code starts with, or name contains, the text. Exact code first. */
export function searchSetSecurities(query: string, limit = 6): SetSuggestion[] {
  const q = setCodeOf(query);
  if (!q) return [];
  const like = q.replace(/[\\%_]/g, (c) => `\\${c}`);
  return getMarketDb()
    .select()
    .from(setSecurities)
    .where(
      and(
        eq(setSecurities.status, "active"),
        sql`(${setSecurities.code} LIKE ${`${like}%`} ESCAPE '\\' OR upper(${setSecurities.name}) LIKE ${`%${like}%`} ESCAPE '\\')`,
      ),
    )
    .orderBy(
      sql`${setSecurities.code} != ${q}`,
      sql`${setSecurities.code} NOT LIKE ${`${like}%`} ESCAPE '\\'`,
      sql`${setSecurities.securityType} = 'dr'`,
      setSecurities.code,
    )
    .limit(limit)
    .all()
    .map((r) => ({
      ticker: setTickerOf(r.code),
      code: r.code,
      name: r.name,
      securityType: r.securityType,
    }));
}

/** What a holding of a SET security shows, as far as its listing says. */
export interface SetFacts {
  name: string;
  assetClass: "equity" | "bond" | "alternative" | null;
  region: string | null;
  instrumentType: "stock" | "etf";
}

/**
 * Class and region from what the listing states. A share is Thai equity and a property
 * trust is Thai property. An ETF or a depositary receipt (a foreign share or fund held
 * through a Thai one) is classed only where its name says what it holds, else left
 * unclassified for the user to set.
 */
export function setFacts(s: Pick<SetSecurity, "name" | "securityType">): SetFacts {
  const { name, securityType } = s;
  switch (securityType) {
    case "stock":
      return { name, assetClass: "equity", region: "Thailand", instrumentType: "stock" };
    case "reit":
      return { name, assetClass: "alternative", region: "Thailand", instrumentType: "stock" };
    case "etf": {
      const facts = { name, instrumentType: "etf" as const };
      if (/\bgold\b/i.test(name)) return { ...facts, assetClass: "alternative", region: null };
      if (/\bbond\b/i.test(name))
        return { ...facts, assetClass: "bond", region: /thai/i.test(name) ? "Thailand" : null };
      if (/\bSET\s?(50|100|High)|MSCI Thailand/i.test(name))
        return { ...facts, assetClass: "equity", region: "Thailand" };
      return { ...facts, assetClass: null, region: null };
    }
    case "dr": {
      const holdsFund = /\b(ETF|fund|trust|gold|index)\b/i.test(name);
      return {
        name,
        assetClass: holdsFund ? null : "equity",
        region: "Foreign",
        instrumentType: "stock",
      };
    }
  }
}

/** The SET listings behind these holdings' tickers, by ticker. Only `.BK` tickers are
 * looked up: a bare code is a US ticker or a fund, never a SET stock. */
export function setFactsByTicker(tickers: readonly string[]): Map<string, SetFacts> {
  const held = tickers.filter(isSetTicker);
  const rows = setSecuritiesByCode(held);
  const out = new Map<string, SetFacts>();
  for (const t of held) {
    const row = rows.get(setCodeOf(t));
    if (row) out.set(setTickerOf(t), setFacts(row));
  }
  return out;
}
