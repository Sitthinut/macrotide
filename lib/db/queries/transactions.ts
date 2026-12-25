import "server-only";
import { and, eq, inArray, type SQL } from "drizzle-orm";
import { tickerKey } from "@/lib/market/sources";
import { cashAccountKey } from "@/lib/portfolio/earmarks";
import { getDb } from "../context";
import { buckets, transactions } from "../schema";
import { deleteAccountEarmark } from "./earmarks";
import {
  brokerAccountRows,
  carryNoTarget,
  rebuildHoldingsForBucket,
  rebuildHoldingsForBuckets,
} from "./project-holdings";
import { ownedBy } from "./scope";

// Transaction ledger queries.
//
// SCOPING NOTE: `transactions` has no `user_id` — it is scoped through its
// parent bucket, exactly like `holdings`. There is deliberately NO unscoped
// `listAllTransactions()`. The scoping invariant lives in the CALLER: a route
// resolves the owner's bucket set first (listBuckets() / getBucket(), which ARE
// user-scoped) and only then queries by those bucket ids. Keep it that way.
//
// DERIVED HOLDINGS (ADR 0004): the ledger is the source of truth for positions;
// `holdings` is a projection of it. Every mutation here rebuilds the affected
// buckets' holdings rows so the two never drift.

export type Transaction = typeof transactions.$inferSelect;
export type TransactionInsert = typeof transactions.$inferInsert;

/** All transactions in one bucket, oldest trade first. Caller must own the bucket. */
export function listTransactionsByBucket(bucketId: string): Transaction[] {
  return getDb()
    .select()
    .from(transactions)
    .where(eq(transactions.bucketId, bucketId))
    .orderBy(transactions.tradeDate, transactions.id)
    .all();
}

/** All transactions across the given (caller-owned) buckets, oldest trade first. */
export function listTransactionsForBuckets(bucketIds: string[]): Transaction[] {
  if (bucketIds.length === 0) return [];
  return getDb()
    .select()
    .from(transactions)
    .where(inArray(transactions.bucketId, bucketIds))
    .orderBy(transactions.tradeDate, transactions.id)
    .all();
}

/**
 * Insert a batch of rows atomically, then rebuild the affected buckets' holdings.
 */
export function insertTransactions(rows: TransactionInsert[]): Transaction[] {
  if (rows.length === 0) return [];
  const db = getDb();
  const inserted = db.transaction((tx) =>
    rows.map((r) => tx.insert(transactions).values(r).returning().get()),
  );
  rebuildHoldingsForBuckets(rows.map((r) => r.bucketId));
  return inserted;
}

/**
 * Insert a batch, skipping any row whose `external_id` already exists (a broker
 * re-sync) — so re-running an import inserts only genuinely new orders. Rows
 * without an `external_id` (manual / OCR / paste) are never deduped. Dedup covers
 * ALL the caller's buckets, so a row moved to another bucket still won't
 * re-import, and only theirs: the id is built from a broker's account and order
 * numbers, so one user's rows must never decide what another can import. The
 * unique index (per bucket) is the backstop. Returns the
 * inserted rows plus how many were skipped as duplicates.
 */
export function insertTransactionsDeduped(rows: TransactionInsert[]): {
  inserted: Transaction[];
  skipped: number;
} {
  if (rows.length === 0) return { inserted: [], skipped: 0 };
  const db = getDb();

  // Which external_ids are already in the ledger? Chunk the IN() to stay well
  // under SQLite's bound-variable limit.
  const ids = rows.map((r) => r.externalId).filter((v): v is string => v != null);
  const owned = db.select({ id: buckets.id }).from(buckets).where(ownedBy(buckets.userId));
  const seen = new Set<string>();
  for (let i = 0; i < ids.length; i += 500) {
    const chunk = ids.slice(i, i + 500);
    const found = db
      .select({ externalId: transactions.externalId })
      .from(transactions)
      .where(and(inArray(transactions.externalId, chunk), inArray(transactions.bucketId, owned)))
      .all();
    for (const f of found) if (f.externalId) seen.add(f.externalId);
  }

  // Keep rows with no external_id (always insert) and the first occurrence of
  // each unseen id; `seen` grows as we accept ids so an in-batch duplicate is
  // also dropped (two legs of the same order already get distinct ids).
  const toInsert: TransactionInsert[] = [];
  for (const r of rows) {
    if (r.externalId == null) {
      toInsert.push(r);
      continue;
    }
    if (seen.has(r.externalId)) continue;
    seen.add(r.externalId);
    toInsert.push(r);
  }

  const skipped = rows.length - toInsert.length;
  if (toInsert.length === 0) return { inserted: [], skipped };

  // Many rows to a statement: a long history has thousands, and a statement each would
  // take most of the time. Ids are handed out in order, so sorting restores the rows'.
  const inserted = db.transaction((tx) => {
    const out: Transaction[] = [];
    for (let i = 0; i < toInsert.length; i += 200)
      out.push(
        ...tx
          .insert(transactions)
          .values(toInsert.slice(i, i + 200))
          .returning()
          .all()
          .sort((a, b) => a.id - b.id),
      );
    return out;
  });
  rebuildHoldingsForBuckets(toInsert.map((r) => r.bucketId));
  return { inserted, skipped };
}

/**
 * A cash account whose last rows were just deleted takes its purpose with it, as deleting
 * the account does; left behind, it would mark a later account of the same name.
 */
function dropPurposesOfGoneAccounts(
  deleted: readonly Pick<Transaction, "bucketId" | "ticker" | "quoteSource">[],
): void {
  const accounts = new Map(
    deleted
      .filter((r) => r.quoteSource === "cash")
      .map((r) => [cashAccountKey(r.bucketId, r.ticker), r]),
  );
  if (accounts.size === 0) return;
  const left = new Set(
    getDb()
      .selectDistinct({ bucketId: transactions.bucketId, ticker: transactions.ticker })
      .from(transactions)
      .where(
        inArray(transactions.bucketId, [...new Set([...accounts.values()].map((r) => r.bucketId))]),
      )
      .all()
      .map((r) => cashAccountKey(r.bucketId, r.ticker)),
  );
  for (const [key, r] of accounts) {
    if (!left.has(key)) deleteAccountEarmark(r.bucketId, r.ticker);
  }
}

/** Delete the caller-owned rows `where` selects, rebuild their portfolios, and drop the
 * purpose of any cash account that leaves empty. Returns how many went. */
function deleteRows(where: SQL | undefined): number {
  const deleted = getDb().transaction((tx) => {
    const rows = tx
      .delete(transactions)
      .where(where)
      .returning({
        bucketId: transactions.bucketId,
        ticker: transactions.ticker,
        quoteSource: transactions.quoteSource,
      })
      .all();
    rebuildHoldingsForBuckets(rows.map((r) => r.bucketId));
    dropPurposesOfGoneAccounts(rows);
    return rows;
  });
  return deleted.length;
}

type TransactionPatch = Partial<Omit<TransactionInsert, "id" | "bucketId" | "createdAt">>;

/**
 * A stated fund (ADR 0007) names a fund under the row's own code. A patch that
 * moves the row to another code, or off Thai funds, drops it with that code,
 * unless the patch states a fund itself. A change of case alone keeps it.
 */
export function keepStatedFund(
  prev: Pick<Transaction, "ticker">,
  patch: TransactionPatch,
): TransactionPatch {
  if (patch.fundProjId !== undefined || patch.fundClassName !== undefined) return patch;
  const moved = patch.ticker !== undefined && tickerKey(patch.ticker) !== tickerKey(prev.ticker);
  const offFunds = patch.quoteSource !== undefined && patch.quoteSource !== "thai_mutual_fund";
  return moved || offFunds ? { ...patch, fundProjId: null, fundClassName: null } : patch;
}

/** The portfolio of row `id`, if it's in one of `ownedBucketIds`. */
export function rowBucket(id: number, ownedBucketIds: string[]): string | undefined {
  if (ownedBucketIds.length === 0) return undefined;
  return getDb()
    .select({ bucketId: transactions.bucketId })
    .from(transactions)
    .where(and(eq(transactions.id, id), inArray(transactions.bucketId, ownedBucketIds)))
    .get()?.bucketId;
}

/**
 * Update one transaction (gated by the caller-owned bucket set), then rebuild
 * the affected bucket's holdings. Returns the updated row, or undefined if the
 * id isn't in an owned bucket. The caller (route) is responsible for deriving a
 * coherent signed `amount` from the kind — this layer writes the patch verbatim.
 */
export function updateTransaction(
  id: number,
  ownedBucketIds: string[],
  patch: TransactionPatch,
): Transaction | undefined {
  if (ownedBucketIds.length === 0) return undefined;
  const db = getDb();
  const existing = db
    .select({ bucketId: transactions.bucketId, ticker: transactions.ticker })
    .from(transactions)
    .where(and(eq(transactions.id, id), inArray(transactions.bucketId, ownedBucketIds)))
    .get();
  if (!existing) return undefined;
  return carryNoTarget([existing.bucketId], () => {
    const updated = db
      .update(transactions)
      .set({ ...keepStatedFund(existing, patch), updatedAt: new Date().toISOString() })
      .where(eq(transactions.id, id))
      .returning()
      .get();
    rebuildHoldingsForBucket(existing.bucketId);
    return updated;
  });
}

/**
 * Delete one transaction, gated by the caller-owned bucket set so a user can
 * only delete their own rows. Returns the number of rows removed (0 if the row
 * isn't in an owned bucket).
 */
export function deleteTransaction(id: number, ownedBucketIds: string[]): number {
  if (ownedBucketIds.length === 0) return 0;
  return deleteRows(and(eq(transactions.id, id), inArray(transactions.bucketId, ownedBucketIds)));
}

/**
 * Move every transaction from one broker account (source + external_account) into a
 * target bucket — the account→portfolio remap / merge / consolidation primitive.
 * Gated by the caller-owned bucket set. Rebuilds holdings for the source AND
 * target buckets. `external_id` is untouched, so a re-sync stays idempotent.
 */
export function remapExternalAccountToBucket(
  source: string,
  externalAccount: string,
  newBucketId: string,
  ownedBucketIds: string[],
): { moved: number; affectedBuckets: string[] } {
  if (ownedBucketIds.length === 0) return { moved: 0, affectedBuckets: [] };
  const db = getDb();
  const olds = db
    .selectDistinct({ bucketId: transactions.bucketId })
    .from(transactions)
    .where(
      and(
        brokerAccountRows(source, externalAccount),
        inArray(transactions.bucketId, ownedBucketIds),
      ),
    )
    .all();
  const affected = Array.from(new Set([newBucketId, ...olds.map((o) => o.bucketId)]));
  const moved = carryNoTarget(affected, () => {
    const res = db
      .update(transactions)
      .set({ bucketId: newBucketId, updatedAt: new Date().toISOString() })
      .where(
        and(
          brokerAccountRows(source, externalAccount),
          inArray(transactions.bucketId, ownedBucketIds),
        ),
      )
      .run();
    rebuildHoldingsForBuckets(affected);
    return res.changes;
  });
  return { moved, affectedBuckets: affected };
}

/** Delete every transaction from one broker account (unlink → remove all history). */
export function deleteTransactionsByExternalAccount(
  source: string,
  externalAccount: string,
  ownedBucketIds: string[],
): number {
  if (ownedBucketIds.length === 0) return 0;
  return deleteRows(
    and(brokerAccountRows(source, externalAccount), inArray(transactions.bucketId, ownedBucketIds)),
  );
}

/** Delete a whole import batch (undo), gated by the caller-owned bucket set. */
export function deleteTransactionBatch(importBatchId: string, ownedBucketIds: string[]): number {
  if (ownedBucketIds.length === 0) return 0;
  return deleteRows(
    and(
      eq(transactions.importBatchId, importBatchId),
      inArray(transactions.bucketId, ownedBucketIds),
    ),
  );
}

/** The rows with these ids that sit in caller-owned buckets. */
export function getOwnedTransactions(ids: number[], ownedBucketIds: string[]): Transaction[] {
  if (ids.length === 0 || ownedBucketIds.length === 0) return [];
  return getDb()
    .select()
    .from(transactions)
    .where(and(inArray(transactions.id, ids), inArray(transactions.bucketId, ownedBucketIds)))
    .all();
}

/**
 * Apply several patches (gated by the caller-owned bucket set) in one DB
 * transaction, then rebuild each affected bucket once. Returns the updated
 * rows; a patch whose id isn't owned is skipped. Like updateTransaction, the
 * caller derives a coherent signed `amount`.
 */
export function updateTransactions(
  patches: {
    id: number;
    patch: TransactionPatch;
  }[],
  ownedBucketIds: string[],
): Transaction[] {
  if (patches.length === 0 || ownedBucketIds.length === 0) return [];
  const now = new Date().toISOString();
  const bucketIds = getOwnedTransactions(
    patches.map((p) => p.id),
    ownedBucketIds,
  ).map((r) => r.bucketId);
  return carryNoTarget(bucketIds, () => {
    const db = getDb();
    const updated = patches.flatMap(({ id, patch }) => {
      const owned = and(eq(transactions.id, id), inArray(transactions.bucketId, ownedBucketIds));
      const prev = db.select({ ticker: transactions.ticker }).from(transactions).where(owned).get();
      if (!prev) return [];
      const row = db
        .update(transactions)
        .set({ ...keepStatedFund(prev, patch), updatedAt: now })
        .where(owned)
        .returning()
        .get();
      return row ? [row] : [];
    });
    rebuildHoldingsForBuckets(updated.map((r) => r.bucketId));
    return updated;
  });
}

/** Delete these rows (gated by the caller-owned bucket set) and rebuild once. */
export function deleteTransactionsByIds(ids: number[], ownedBucketIds: string[]): number {
  if (ids.length === 0 || ownedBucketIds.length === 0) return 0;
  return deleteRows(
    and(inArray(transactions.id, ids), inArray(transactions.bucketId, ownedBucketIds)),
  );
}

/**
 * Put rows back exactly as a snapshot recorded them (undo of an edit or a
 * delete): rows that still exist are overwritten column for column, missing
 * ones are re-inserted under their original id. Every row's bucket must be in
 * the caller-owned set; returns false (and writes nothing) otherwise.
 */
export function restoreTransactions(rows: Transaction[], ownedBucketIds: string[]): boolean {
  if (rows.length === 0) return true;
  if (!rows.every((r) => ownedBucketIds.includes(r.bucketId))) return false;
  const db = getDb();
  // Ids are AUTOINCREMENT and never reused, so an existing id is the same row.
  db.transaction((tx) => {
    for (const row of rows) {
      const { id, ...rest } = row;
      const exists = tx
        .select({ bucketId: transactions.bucketId })
        .from(transactions)
        .where(eq(transactions.id, id))
        .get();
      if (!exists) tx.insert(transactions).values(row).run();
      else if (ownedBucketIds.includes(exists.bucketId))
        tx.update(transactions).set(rest).where(eq(transactions.id, id)).run();
      else throw new Error("restoreTransactions: id belongs to a bucket the caller doesn't own");
    }
  });
  rebuildHoldingsForBuckets(rows.map((r) => r.bucketId));
  return true;
}
