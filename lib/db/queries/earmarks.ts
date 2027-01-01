import "server-only";
import { and, eq, inArray } from "drizzle-orm";
import { tickerKey } from "@/lib/market/sources";
import { cashAccountKey } from "@/lib/portfolio/earmarks";
import { getDb } from "../context";
import { earmarks } from "../schema";
import { canonicalTicker } from "./funds";
import { ownedBy, ownerId } from "./scope";

// Cash earmarks — a designation that part (or all) of a cash account is RESERVED for a
// purpose (#149). v1 stores one earmark per cash account (the `account` scope); the
// `portfolio`/`goal` scopes are schema-ready (no UI). The pure split math lives in
// lib/portfolio/earmarks.ts (resolveEarmarks); this is just the owner-scoped store.

export type Earmark = typeof earmarks.$inferSelect;

/** Every earmark the owner has set — fed to `resolveEarmarks` against the cash holdings. */
export function listEarmarks(): Earmark[] {
  return getDb().select().from(earmarks).where(ownedBy(earmarks.userId)).all();
}

/**
 * The earmarks on one cash account, whatever the capitals of either name. Matched here,
 * not in SQL: SQLite's `upper` folds only A to Z, so "Épargne" would miss "épargne".
 * The caller owns the bucket.
 */
export function earmarksOfAccount(bucketId: string, ticker: string): Earmark[] {
  const key = tickerKey(ticker);
  return getDb()
    .select()
    .from(earmarks)
    .where(eq(earmarks.bucketId, bucketId))
    .all()
    .filter((e) => e.ticker !== null && tickerKey(e.ticker) === key);
}

export type EarmarkRole = "investable" | "reserved";

export interface SetEarmarkInput {
  bucketId: string;
  /** The cash account ticker (account scope). */
  ticker: string;
  /** 'reserved' (excluded from return) | 'investable' (counts; the row just carries a label). */
  role?: EarmarkRole;
  /** Reserved amount in `currency`; NULL = "All" (the whole balance, auto-tracks). */
  amount: number | null;
  currency?: string | null;
  purpose?: string | null;
}

/**
 * Create or replace the `account`-scope earmark for one cash account. Keyed on
 * (bucketId, ticker, scope) — NOT a holding id (the holdings projection drops/recreates
 * rows, so an id FK would dangle). The ticker is stored in its official case (#235) —
 * a cash account name keeps the case the user typed — matching the ledger ticker; the
 * resolver compares case-insensitively, and a rename cascades the case here too.
 */
export function setAccountEarmark(input: SetEarmarkInput): Earmark {
  const now = new Date().toISOString();
  const db = getDb();
  // Case-insensitive upsert (#235): the unique index is case-sensitive, so re-set
  // the SAME account in a different case onto its existing row (don't fork). Reuse
  // the stored ticker as the conflict target; a brand-new account takes the
  // official/typed case.
  const existing = accountMarks(input.bucketId, input.ticker)[0];
  const ticker = existing?.ticker ?? canonicalTicker(input.ticker);
  // Saving it unchanged (the account form sends it with every edit) leaves the row alone,
  // so its time says when the purpose last changed.
  if (
    existing &&
    existing.role === (input.role ?? "reserved") &&
    existing.amount === input.amount &&
    existing.currency === (input.currency ?? null) &&
    existing.purpose === (input.purpose ?? null)
  ) {
    return existing;
  }
  return db
    .insert(earmarks)
    .values({
      userId: ownerId(),
      scope: "account",
      role: input.role ?? "reserved",
      bucketId: input.bucketId,
      ticker,
      amount: input.amount,
      currency: input.currency ?? null,
      purpose: input.purpose ?? null,
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: [earmarks.bucketId, earmarks.ticker, earmarks.scope],
      set: {
        role: input.role ?? "reserved",
        amount: input.amount,
        currency: input.currency ?? null,
        purpose: input.purpose ?? null,
        updatedAt: now,
      },
    })
    .returning()
    .get();
}

/** Put an earmark back exactly as `row` has it; false when it no longer exists. */
export function restoreEarmark(row: Earmark): boolean {
  const { id, userId: _, ...fields } = row;
  return (
    getDb()
      .update(earmarks)
      .set(fields)
      .where(and(eq(earmarks.id, id), ownedBy(earmarks.userId)))
      .run().changes > 0
  );
}

/** Put deleted purposes back as they were, once their accounts exist again. An account
 * given a purpose since keeps that one. */
export function reinstateEarmarks(rows: readonly Earmark[]): void {
  const taken = new Set(
    listEarmarks().flatMap((e) =>
      e.scope === "account" && e.ticker ? [cashAccountKey(e.bucketId, e.ticker)] : [],
    ),
  );
  for (const row of rows) {
    if (row.ticker && taken.has(cashAccountKey(row.bucketId, row.ticker))) continue;
    // Ids are AUTOINCREMENT and never reused, so the row's own is free.
    getDb()
      .insert(earmarks)
      .values({ ...row, userId: ownerId() })
      .run();
  }
}

/** The current user's `account`-scope earmarks on one cash account. */
const accountMarks = (bucketId: string, ticker: string): Earmark[] => {
  const mine = new Set(listEarmarks().map((e) => e.id));
  return earmarksOfAccount(bucketId, ticker).filter((e) => e.scope === "account" && mine.has(e.id));
};

/** Remove the `account`-scope earmark for a cash account (the whole balance is investable again). */
export function deleteAccountEarmark(bucketId: string, ticker: string): void {
  getDb()
    .delete(earmarks)
    .where(
      inArray(
        earmarks.id,
        accountMarks(bucketId, ticker).map((e) => e.id),
      ),
    )
    .run();
}
