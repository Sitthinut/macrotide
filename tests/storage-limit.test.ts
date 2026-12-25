// How much one account may store is enforced by triggers in app.db. These tests pin
// that every table a user fills is counted, that the count stays exact, that only
// growth is refused, and that a refusal reads the same on every way in.

import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { storageErrorResponse } from "@/lib/api/storage-response";
import { provisionNewUser } from "@/lib/auth/provision";
import { type DbContext, runWithDbContext, runWithUserScope } from "@/lib/db/context";
import {
  createBucket,
  deleteBucket,
  listBuckets,
  reorderBuckets,
  updateBucket,
} from "@/lib/db/queries/buckets";
import {
  appendMessage,
  createThread,
  listMessages,
  markIdle,
  purgeThread,
  restoreThread,
  softDeleteThread,
  upsertSummary,
} from "@/lib/db/queries/chat";
import {
  archiveJournalEntry,
  createJournalEntry,
  deleteJournalEntry,
  listJournalEntries,
  updateJournalEntry,
} from "@/lib/db/queries/journal";
import {
  getUserIndicatorSymbols,
  setUserIndicatorSymbols,
} from "@/lib/db/queries/market-indicators";
import { upsertPlan } from "@/lib/db/queries/plan";
import { forget, save } from "@/lib/db/queries/preferences";
import {
  deleteTransaction,
  insertTransactions,
  insertTransactionsDeduped,
  listTransactionsByBucket,
  type TransactionInsert,
} from "@/lib/db/queries/transactions";
import { user } from "@/lib/db/schema";
import {
  COUNTED_ROWS_SQL,
  checkDatabaseRoom,
  clearTriggersForMigration,
  databaseLimit,
  databaseProblem,
  installStorageLimit,
  recountStorage,
  STORAGE_MESSAGES,
  storageRefusalFor,
  storageRefusalOf,
  storageUse,
} from "@/lib/db/storage-limit";
import { DEFAULT_INDICATOR_SYMBOLS } from "@/lib/market/indicators";
import { makeWriter } from "@/lib/mcp/write-tools";
import { makeTestDbContext } from "@/tests/db-helpers";

const KB = 1024;
const INDICATORS = DEFAULT_INDICATOR_SYMBOLS;
const ANN = "user-ann";
const BEN = "user-ben";

let ctx: DbContext;

function as<T>(userId: string | null, fn: () => T): T {
  return runWithDbContext({ ...ctx, userId }, fn) as T;
}
const used = (userId: string) => storageUse(ctx.appSqlite, userId).usedBytes;
const setLimit = (bytes: number) => installStorageLimit(ctx.appSqlite, bytes);

/** What the rows themselves add up to, independent of the running count. */
function counted(userId: string): number {
  return ctx.appSqlite
    .prepare(`SELECT ifnull(sum(bytes), 0) FROM (${COUNTED_ROWS_SQL}) WHERE user_id = ?`)
    .pluck()
    .get(userId) as number;
}

/** The refusal `fn` ends in, or null when it goes through. */
function refusal(fn: () => unknown) {
  try {
    fn();
    return null;
  } catch (e) {
    return storageRefusalOf(e) ?? `other: ${e}`;
  }
}

const note = (body: string) => () => createJournalEntry({ kind: "note", body });

const buy = (bucketId: string, i: number, extra: Partial<TransactionInsert> = {}) => ({
  bucketId,
  ticker: `EXAMPLE-${i}`,
  kind: "buy" as const,
  tradeDate: "2024-01-05",
  units: 10,
  pricePerUnit: 10,
  amount: 100,
  ...extra,
});

beforeEach(() => {
  ctx = makeTestDbContext();
  const at = new Date();
  for (const id of [ANN, BEN])
    ctx.appDb
      .insert(user)
      .values({ id, name: id, email: `${id}@example.test`, createdAt: at, updatedAt: at })
      .run();
});

describe("what counts", () => {
  it("decides for every table in app.db whether it counts", () => {
    const tables = ctx.appSqlite
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '%_fts%' AND name NOT LIKE 'sqlite_%'",
      )
      .pluck()
      .all() as string[];
    const countedTables = tables.filter((t) => COUNTED_ROWS_SQL.includes(`FROM "${t}" r`));
    // Not counted: sign-in and connection records, which a full account still needs
    // and which have limits of their own; one small row a day or per user; and the
    // settings the app writes itself.
    expect(tables.filter((t) => !countedTables.includes(t)).sort()).toEqual(
      [
        ...["user", "session", "account", "verification", "passkey", "jwks"],
        ...["oauthClient", "oauthResource", "oauthClientResource", "oauthRefreshToken"],
        ...["oauthAccessToken", "oauthConsent", "oauthClientAssertion"],
        ...["usage", "account_tier", "settings", "user_storage", "storage_guard"],
      ].sort(),
    );
    const triggers = ctx.appSqlite
      .prepare(
        "SELECT tbl_name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'storage_%'",
      )
      .pluck()
      .all() as string[];
    for (const t of countedTables)
      expect(triggers.filter((n) => n === t).length, t).toBeGreaterThanOrEqual(3);
  });

  it("stays exact through adding, editing, moving and deleting", () => {
    as(ANN, () => {
      const a = createBucket({ id: "a", name: "One", brokerage: "x" });
      const b = createBucket({ id: "b", name: "Two", brokerage: "x" });
      const rows = insertTransactions([
        buy(a.id, 1),
        buy(a.id, 2, { note: "héllo" }),
        buy(b.id, 3),
      ]);
      insertTransactionsDeduped([
        buy(a.id, 4, { externalId: "s:1:1" }),
        buy(a.id, 4, { externalId: "s:1:1" }),
      ]);
      ctx.appSqlite.prepare("UPDATE transactions SET bucket_id = 'b' WHERE id = ?").run(rows[0].id);
      deleteTransaction(rows[1].id, [a.id, b.id]);
      const thread = createThread({ title: "Fees" });
      appendMessage({ threadId: thread.id, role: "user", content: "ค่าธรรมเนียม" });
      upsertSummary(thread.id, "short");
      upsertSummary(thread.id, "a longer summary");
      upsertPlan({ markdown: "# Plan" });
      upsertPlan({ markdown: "# Plan\n- more" });
      save({ category: "user", content: "likes index funds", source: "advisor_tool" });
      const entry = createJournalEntry({ kind: "note", body: "x" });
      updateJournalEntry(entry.id, { body: "longer" });
    });
    as(BEN, note("ben's"));
    expect(used(ANN)).toBeGreaterThan(5 * KB);
    expect(used(ANN)).toBe(counted(ANN));
    expect(used(BEN)).toBe(counted(BEN));

    // Rows that go with their parent are taken off too.
    as(ANN, () => {
      for (const b of listBuckets()) deleteBucket(b.id);
      for (const id of ctx.appSqlite.prepare("SELECT id FROM chat_threads").pluck().all())
        ctx.appSqlite.prepare("DELETE FROM chat_threads WHERE id = ?").run(id);
    });
    expect(ctx.appSqlite.prepare("SELECT count(*) FROM transactions").pluck().get()).toBe(0);
    expect(ctx.appSqlite.prepare("SELECT count(*) FROM chat_messages").pluck().get()).toBe(0);
    expect(used(ANN)).toBe(counted(ANN));
  });

  it("counts what an account already stored when the limit is first put in place", () => {
    as(ANN, note("x".repeat(5000)));
    const before = used(ANN);
    ctx.appSqlite.exec(
      "UPDATE user_storage SET bytes = 1; UPDATE storage_guard SET version = NULL",
    );
    setLimit(50 * KB);
    expect(used(ANN)).toBe(before);

    ctx.appSqlite.exec("DELETE FROM user_storage");
    recountStorage(ctx.appSqlite);
    expect(used(ANN)).toBe(before);
  });

  it("puts back triggers a migration dropped", () => {
    setLimit(1 * KB);
    ctx.appSqlite.exec("DROP TRIGGER storage_journal_entries_insert");
    setLimit(1 * KB);
    expect(refusal(() => as(ANN, note("x".repeat(2000))))).toBe("storage_full");
  });

  it("steps aside for a pending migration, and only for one", () => {
    const triggers = () =>
      ctx.appSqlite
        .prepare(
          "SELECT count(*) FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'storage_%'",
        )
        .pluck()
        .get() as number;
    const all = triggers();
    ctx.appSqlite.exec("CREATE TABLE __drizzle_migrations (id INTEGER)");
    const add = ctx.appSqlite.prepare("INSERT INTO __drizzle_migrations VALUES (?)");
    for (let i = 0; i < 1000; i++) add.run(i);
    clearTriggersForMigration(ctx.appSqlite, "lib/db/migrations/app");
    expect(triggers()).toBe(all);
    ctx.appSqlite.exec("DELETE FROM __drizzle_migrations WHERE id > 3");
    clearTriggersForMigration(ctx.appSqlite, "lib/db/migrations/app");
    expect(triggers()).toBe(0);
  });
});

describe("a full account", () => {
  it("can't add in any way, and keeps everything it has", () => {
    const bucket = as(ANN, () => createBucket({ id: "a", name: "One", brokerage: "x" }));
    const thread = as(ANN, () => createThread({ title: "Fees" }));
    as(ANN, note("kept"));
    setLimit(used(ANN) + 100);
    const writes: Record<string, () => unknown> = {
      journal: note("x"),
      message: () => appendMessage({ threadId: thread.id, role: "user", content: "x" }),
      thread: () => createThread({}),
      portfolio: () => createBucket({ id: "b", name: "Two", brokerage: "x" }),
      ledger: () => insertTransactions([buy(bucket.id, 1)]),
      sync: () => insertTransactionsDeduped([buy(bucket.id, 1, { externalId: "s:1:1" })]),
      plan: () => upsertPlan({ markdown: "x" }),
      memory: () => save({ category: "user", content: "x", source: "extracted" }),
      longer: () => updateBucket(bucket.id, { notes: "x".repeat(200) }),
    };
    const before = counted(ANN);
    for (const [name, write] of Object.entries(writes))
      expect(
        refusal(() => as(ANN, write)),
        name,
      ).toBe("storage_full");
    expect(counted(ANN)).toBe(before);
    expect(used(ANN)).toBe(before);
    // Nobody else is affected.
    expect(refusal(() => as(BEN, note("x")))).toBeNull();
  });

  it("refuses a batch whole", () => {
    const bucket = as(ANN, () => createBucket({ id: "a", name: "One", brokerage: "x" }));
    setLimit(used(ANN) + 5 * KB);
    const rows = Array.from({ length: 20 }, (_, i) => buy(bucket.id, i));
    expect(refusal(() => as(ANN, () => insertTransactions(rows)))).toBe("storage_full");
    expect(as(ANN, () => listTransactionsByBucket(bucket.id))).toEqual([]);
    expect(used(ANN)).toBe(counted(ANN));
  });

  it("can still read, delete, archive and shorten, even well past the limit", () => {
    const rows = as(ANN, () => {
      const b = createBucket({ id: "a", name: "One", brokerage: "x", notes: "x".repeat(500) });
      createBucket({ id: "b", name: "Two", brokerage: "x" });
      return insertTransactions([buy(b.id, 1), buy(b.id, 1), buy(b.id, 2)]);
    });
    const thread = as(ANN, () => {
      const t = createThread({ title: "Fees" });
      appendMessage({ threadId: t.id, role: "user", content: "hello" });
      return t;
    });
    const entry = as(ANN, note("x".repeat(3000)));
    const memory = as(ANN, () => save({ category: "user", content: "a", source: "advisor_tool" }));
    setLimit(1); // as when the limit is set below what an account already holds

    as(ANN, () => {
      expect(listMessages(thread.id)).toHaveLength(1);
      expect(listJournalEntries()).toHaveLength(1);
      markIdle(thread.id);
      softDeleteThread(thread.id);
      restoreThread(thread.id);
      forget(String(memory.id));
      archiveJournalEntry(entry.id);
      updateJournalEntry(entry.id, { body: "short" });
      reorderBuckets(["b", "a"]);
      updateBucket("a", { notes: null });
      // Each delete rebuilds the holdings, which are never refused.
      deleteTransaction(rows[2].id, ["a", "b"]);
      deleteTransaction(rows[1].id, ["a", "b"]);
      purgeThread(thread.id);
      deleteJournalEntry(entry.id);
      deleteBucket("a");
    });
    expect(used(ANN)).toBe(counted(ANN));
  });

  it("can write again once there is room", () => {
    const entry = as(ANN, note("x".repeat(3000)));
    setLimit(3500);
    expect(refusal(() => as(ANN, note("y".repeat(1000))))).toBe("storage_full");
    as(ANN, () => deleteJournalEntry(entry.id));
    expect(refusal(() => as(ANN, note("y".repeat(1000))))).toBeNull();
  });

  it("has no limit at 0, and rows without an account are never counted", () => {
    setLimit(0);
    expect(refusal(() => as(ANN, note("x".repeat(100_000))))).toBeNull();
    setLimit(1);
    expect(refusal(() => as(null, note("x".repeat(100_000))))).toBeNull();
  });

  it("is asked before a model is, so a reply always has room", () => {
    setLimit(10 * KB);
    expect(storageRefusalFor(ctx.appSqlite, ANN, 9 * KB)).toBeNull();
    expect(storageRefusalFor(ctx.appSqlite, ANN, 11 * KB)).toBe("storage_full");
    expect(storageRefusalFor(ctx.appSqlite, null, 11 * KB)).toBeNull();
  });
});

describe("a connected app", () => {
  const writer = () =>
    makeWriter({
      userId: ANN,
      clientId: randomUUID(),
      clientLabel: "App",
      inCtx: async (fn) => runWithDbContext({ ...ctx, userId: ANN }, fn),
    });

  it("tells the app why, and changes nothing", async () => {
    setLimit(400);
    const result = await writer()("add_journal_entry", {}, (step) => {
      createJournalEntry({ kind: "note", body: "x" });
      step.log("Added", { kind: "plan", before: "", after: "x" });
      return { content: [{ type: "text", text: "ok" }] };
    });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain(STORAGE_MESSAGES.storage_full);
    expect(as(ANN, () => listJournalEntries())).toEqual([]);
    expect(used(ANN)).toBe(0);
  });

  it("can delete for a full account, with its undo record kept", async () => {
    const big = as(ANN, note("x".repeat(20_000)));
    setLimit(used(ANN));
    const result = await writer()("delete_journal_entries", {}, (step) => {
      step.deleting(1);
      deleteJournalEntry(big.id);
      step.log("Deleted", { kind: "plan", before: "x".repeat(20_300), after: "" });
      return { content: [{ type: "text", text: "ok" }] };
    });
    expect(result.isError).toBeFalsy();
    expect(used(ANN)).toBe(counted(ANN));
  });
});

describe("the whole database", () => {
  it("closes at its size limit or when the disk is nearly full", () => {
    const limits = { databaseBytes: 100, minFreeBytes: 50 };
    expect(databaseProblem({ databaseBytes: 99, freeDiskBytes: 50 }, limits)).toBeNull();
    expect(databaseProblem({ databaseBytes: 100, freeDiskBytes: 50 }, limits)).toBe(
      "database_size",
    );
    expect(databaseProblem({ databaseBytes: 1, freeDiskBytes: 49 }, limits)).toBe("disk_space");
    // A size that can't be read doesn't stop anyone, and 0 turns a check off.
    expect(databaseProblem({ databaseBytes: 1, freeDiskBytes: null }, limits)).toBeNull();
    expect(
      databaseProblem(
        { databaseBytes: 1e15, freeDiskBytes: 0 },
        { databaseBytes: 0, minFreeBytes: 0 },
      ),
    ).toBeNull();
  });

  it("closes at 2 GB unless set otherwise", () => {
    vi.stubEnv("DATABASE_LIMIT_MB", "");
    expect(databaseLimit()).toBe(2 * 1024 ** 3);
    vi.unstubAllEnvs();
  });

  it("refuses everyone's new data while closed, allows deletes, and opens again", () => {
    const quiet = [vi.spyOn(console, "error"), vi.spyOn(console, "warn")];
    for (const s of quiet) s.mockImplementation(() => {});
    const entry = as(ANN, note("kept"));
    checkDatabaseRoom(ctx.appSqlite, { databaseBytes: 1, freeDiskBytes: 0 });
    for (const who of [ANN, BEN, null])
      expect(refusal(() => as(who, note("x")))).toBe("database_full");
    expect(storageRefusalFor(ctx.appSqlite, null, 1)).toBe("database_full");
    as(ANN, () => {
      updateJournalEntry(entry.id, { body: "k" });
      deleteJournalEntry(entry.id);
    });
    checkDatabaseRoom(ctx.appSqlite, { databaseBytes: 1, freeDiskBytes: null });
    expect(refusal(() => as(ANN, note("x")))).toBeNull();
    expect(quiet[0]).toHaveBeenCalledOnce();
    vi.restoreAllMocks();
  });
});

describe("what the app writes itself while closed", () => {
  const close = () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    checkDatabaseRoom(ctx.appSqlite, { databaseBytes: 1, freeDiskBytes: 0 });
    vi.restoreAllMocks();
  };

  it("lets a sign-up that is under way finish, without the first portfolio", () => {
    close();
    expect(refusal(() => as(ANN, () => provisionNewUser(ANN)))).toBeNull();
    expect(as(ANN, () => listBuckets())).toEqual([]);
  });

  it("keeps the market indicators someone had when the new list isn't saved", () => {
    as(ANN, () => setUserIndicatorSymbols(INDICATORS.slice(0, 2)));
    close();
    expect(refusal(() => as(ANN, () => setUserIndicatorSymbols(INDICATORS.slice(1, 3))))).toBe(
      "database_full",
    );
    expect(as(ANN, () => getUserIndicatorSymbols())).toEqual(INDICATORS.slice(0, 2));
  });
});

describe("the answer", () => {
  it("says what to do, and leaves other errors alone", async () => {
    setLimit(1);
    let caught: unknown;
    try {
      as(ANN, note("x"));
    } catch (e) {
      caught = e;
    }
    for (const e of [caught, new Error("query failed", { cause: caught })]) {
      const res = storageErrorResponse(e);
      expect(res?.status).toBe(413);
      expect(await res?.json()).toEqual({
        error: "storage_full",
        message: STORAGE_MESSAGES.storage_full,
      });
    }
    expect(storageErrorResponse(new Error("storage_full"))).toBeNull();
    let unique: unknown;
    try {
      ctx.appDb.run(sql`INSERT INTO "user" SELECT * FROM "user"`);
    } catch (e) {
      unique = e;
    }
    expect(unique).toBeDefined();
    expect(storageErrorResponse(unique)).toBeNull();
  });

  it("holds for a job writing on someone's behalf", () => {
    setLimit(1);
    const attempt = () =>
      runWithDbContext(ctx, () =>
        runWithUserScope(ANN, () => save({ category: "user", content: "x", source: "extracted" })),
      );
    expect(refusal(attempt)).toBe("storage_full");
  });
});
