// How much one account may store, and when the whole database stops taking data.
//
// Both are enforced by triggers inside app.db, not by the code that writes: every
// path (a route, a connected app, a broker sync, a job in another process) goes
// through the same tables, and a trigger runs inside the write's own transaction, so
// requests sent together can't slip past a check. A refused statement fails with
// `storage_full` or `database_full` and its transaction rolls back whole.
//
// Only growth is refused. Reads and deletes always work, and so do changes that don't
// make a row bigger (archive, forget, restore, move). Rows with no user (demo
// sessions, single-owner mode, the built-in templates) belong to no account and
// aren't counted.
//
// The triggers are installed when the database is opened rather than in a migration:
// a table rebuilt by a later migration drops its triggers, and this puts them back.
// Plain SQL functions only, so other SQLite tools can still write to the file.
import { createHash } from "node:crypto";
import { readFileSync, statfsSync } from "node:fs";
import { dirname, join } from "node:path";
import type Database from "better-sqlite3";
import { envLimit } from "@/lib/env-limit";

const MB = 1024 * 1024;

/** Bytes one account may store (`USER_STORAGE_LIMIT_MB`, 0 = no limit). */
export const userStorageLimit = () => envLimit("USER_STORAGE_LIMIT_MB", 50) * MB;
/** The size at which app.db stops growing (`DATABASE_LIMIT_MB`, 0 = no limit). */
export const databaseLimit = () => envLimit("DATABASE_LIMIT_MB", 2 * 1024) * MB;
/** Free disk space that is always left (`MIN_FREE_DISK_MB`, 0 = don't look). */
export const minFreeDisk = () => envLimit("MIN_FREE_DISK_MB", 1024) * MB;

interface Counted {
  table: string;
  /** Counted for every row: its fixed columns, ids and indexes, and what it costs to compute with. */
  perRow: number;
  /** Columns whose length the user decides. */
  text: string[];
  /** The table that says whose row it is, when the row doesn't. */
  parent?: { table: string; column: string };
  /** Derived from the ledger: counted, but a rebuild after a delete must never fail. */
  neverRefused?: true;
}

const COUNTED: Counted[] = [
  {
    table: "buckets",
    perRow: 1024,
    text: ["name", "type_label", "icon", "color", "brokerage", "notes", "goal_text"],
  },
  {
    table: "transactions",
    perRow: 1024,
    text: [
      ...["ticker", "english_name", "native_inputs", "note", "source"],
      ...["external_id", "external_account", "import_batch_id"],
    ],
    parent: { table: "buckets", column: "bucket_id" },
  },
  {
    table: "holdings",
    perRow: 1024,
    text: ["ticker", "thai_name", "english_name", "category", "asset_class", "region", "source"],
    parent: { table: "buckets", column: "bucket_id" },
    neverRefused: true,
  },
  { table: "earmarks", perRow: 256, text: ["ticker", "purpose", "currency"] },
  { table: "broker_connections", perRow: 256, text: ["source", "account_code", "display_name"] },
  { table: "plans", perRow: 256, text: ["markdown"] },
  { table: "journal_entries", perRow: 256, text: ["title", "body", "url", "source", "tags"] },
  {
    table: "model_portfolios",
    perRow: 512,
    text: ["id", "name", "tagline", "blurb", "allocation", "horizon", "risk", "pros", "cons"],
  },
  { table: "chat_threads", perRow: 256, text: ["title"] },
  {
    table: "chat_messages",
    perRow: 256,
    text: ["content", "tool_call_id", "model", "attachments", "cards"],
    parent: { table: "chat_threads", column: "thread_id" },
  },
  { table: "user_market_indicators", perRow: 128, text: ["symbol"] },
  { table: "action_item_states", perRow: 256, text: ["item_type", "item_key", "state", "reason"] },
  { table: "user_preferences", perRow: 256, text: ["content", "detail", "source_turn_ids"] },
  { table: "memory_links", perRow: 128, text: ["relation"] },
  { table: "mcp_app_key", perRow: 256, text: ["name", "scopes"] },
  { table: "mcp_change", perRow: 256, text: ["client_id", "client_label", "summary", "undo"] },
];

/** One row's bytes, as SQL over the row called `row`. */
const bytesOf = (t: Counted, row: string) =>
  `(${t.perRow}${t.text.map((c) => ` + ifnull(length(CAST(${row}."${c}" AS BLOB)), 0)`).join("")})`;

/** Whose row it is, as SQL over the row called `row`; NULL when nobody's. */
const ownerOf = (t: Counted, row: string) =>
  t.parent
    ? `(SELECT user_id FROM "${t.parent.table}" WHERE id = ${row}."${t.parent.column}")`
    : `${row}.user_id`;

/** Every counted row as (user_id, bytes). Also what a recount and a by-hand check sum. */
export const COUNTED_ROWS_SQL = COUNTED.map(
  (t) => `SELECT ${ownerOf(t, "r")} AS user_id, ${bytesOf(t, "r")} AS bytes FROM "${t.table}" r`,
).join("\nUNION ALL\n");

const RECOUNT_SQL = `
DELETE FROM user_storage;
INSERT INTO user_storage (user_id, bytes)
  SELECT user_id, sum(bytes) FROM (${COUNTED_ROWS_SQL})
  WHERE user_id IN (SELECT id FROM "user") GROUP BY user_id;`;

const TRIGGER_PREFIX = "storage_";

function triggersFor(t: Counted): string[] {
  const add = `
  INSERT INTO user_storage (user_id, bytes)
    SELECT o, b FROM (SELECT ${ownerOf(t, "new")} AS o, ${bytesOf(t, "new")} AS b)
    WHERE o IS NOT NULL
    ON CONFLICT (user_id) DO UPDATE SET bytes = bytes + excluded.bytes;`;
  const take = (row: string) => `
  UPDATE user_storage SET bytes = max(0, bytes - ${bytesOf(t, row)}) WHERE user_id = ${ownerOf(t, row)};`;
  // A delete made by a connected app also logs what it deleted, for undo. A little
  // room above the limit is kept for that record, or a full account couldn't use one
  // to make space.
  const limit =
    t.table === "mcp_change"
      ? "g.max_user_bytes * (CASE WHEN new.deleted_rows > 0 THEN 1.1 ELSE 1 END)"
      : "g.max_user_bytes";
  const refuse = (when = "1") =>
    t.neverRefused
      ? ""
      : `
  SELECT RAISE(ABORT, 'database_full') FROM storage_guard g WHERE g.closed = 1 AND ${when};
  SELECT RAISE(ABORT, 'storage_full') FROM storage_guard g
    JOIN user_storage u ON u.user_id = ${ownerOf(t, "new")}
    WHERE g.max_user_bytes > 0 AND u.bytes > ${limit} AND ${when};`;
  const name = `${TRIGGER_PREFIX}${t.table}`;
  // Only the columns that count, so a change of status or date never gets here. A row
  // whose owner column itself changes is a one-off script's work; it recounts after.
  const watched = [...t.text, ...(t.parent ? [t.parent.column] : [])].map((c) => `"${c}"`);
  const out = [
    `CREATE TRIGGER ${name}_insert AFTER INSERT ON "${t.table}" BEGIN${add}${refuse()}
END;`,
    `CREATE TRIGGER ${name}_update AFTER UPDATE OF ${watched.join(", ")} ON "${t.table}" BEGIN${take("old")}${add}${refuse(`${bytesOf(t, "new")} > ${bytesOf(t, "old")}`)}
END;`,
    `CREATE TRIGGER ${name}_delete AFTER DELETE ON "${t.table}" BEGIN${take("old")}
END;`,
  ];
  // Rows deleted along with their parent have no owner to look up any more, so they
  // are taken off before the parent goes.
  const children = COUNTED.filter((c) => c.parent?.table === t.table);
  if (children.length > 0) {
    const sums = children.map(
      (c) =>
        `(SELECT ifnull(sum(${bytesOf(c, "r")}), 0) FROM "${c.table}" r WHERE r."${c.parent?.column}" = old.id)`,
    );
    out.push(`CREATE TRIGGER ${name}_before_delete BEFORE DELETE ON "${t.table}" WHEN old.user_id IS NOT NULL BEGIN
  UPDATE user_storage SET bytes = max(0, bytes - ${sums.join(" - ")}) WHERE user_id = old.user_id;
END;`);
  }
  return out;
}

const TRIGGERS = COUNTED.flatMap(triggersFor);
const VERSION = createHash("sha256")
  .update([...TRIGGERS, RECOUNT_SQL].join("\n"))
  .digest("hex")
  .slice(0, 16);

const installedTriggers = (sqlite: Database.Database) =>
  sqlite
    .prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND substr(name, 1, ?) = ?")
    .pluck()
    .all(TRIGGER_PREFIX.length, TRIGGER_PREFIX) as string[];

function dropTriggers(sqlite: Database.Database): void {
  for (const name of installedTriggers(sqlite)) sqlite.exec(`DROP TRIGGER "${name}"`);
}

/** Count every account's rows again from the rows themselves. */
export function recountStorage(sqlite: Database.Database): void {
  sqlite.transaction(() => sqlite.exec(RECOUNT_SQL)).immediate();
}

/**
 * Put the triggers and the limit in place. Cheap when they already are; otherwise it
 * replaces the triggers and counts what each account already stores.
 */
export function installStorageLimit(
  sqlite: Database.Database,
  maxUserBytes = userStorageLimit(),
): void {
  sqlite
    .transaction(() => {
      const row = sqlite
        .prepare("SELECT max_user_bytes AS max, version FROM storage_guard WHERE id = 1")
        .get() as { max: number; version: string | null } | undefined;
      const current =
        row?.version === VERSION && installedTriggers(sqlite).length === TRIGGERS.length;
      if (current && row.max === maxUserBytes) return;
      if (!current) {
        dropTriggers(sqlite);
        sqlite.exec(RECOUNT_SQL);
        sqlite.exec(TRIGGERS.join("\n"));
      }
      sqlite
        .prepare(
          `INSERT INTO storage_guard (id, max_user_bytes, closed, version) VALUES (1, ?, 0, ?)
           ON CONFLICT (id) DO UPDATE
           SET max_user_bytes = excluded.max_user_bytes, version = excluded.version`,
        )
        .run(maxUserBytes, VERSION);
    })
    .immediate();
}

/**
 * Take the triggers off when a migration is about to run: SQLite refuses to rebuild a
 * table that a trigger on another table names. {@link installStorageLimit} puts them
 * back and recounts.
 */
export function clearTriggersForMigration(sqlite: Database.Database, migrationsDir: string): void {
  if (installedTriggers(sqlite).length === 0) return;
  const journal = JSON.parse(
    readFileSync(join(migrationsDir, "meta", "_journal.json"), "utf8"),
  ) as {
    entries: unknown[];
  };
  const applied = sqlite
    .prepare("SELECT count(*) FROM __drizzle_migrations")
    .pluck()
    .get() as number;
  if (applied < journal.entries.length) sqlite.transaction(() => dropTriggers(sqlite)).immediate();
}

// ─── The whole database ──────────────────────────────────────────────────────

/** Why the database takes no new data right now, or null when it does. */
export function databaseProblem(
  sizes: { databaseBytes: number; freeDiskBytes: number | null },
  limits = { databaseBytes: databaseLimit(), minFreeBytes: minFreeDisk() },
): "database_size" | "disk_space" | null {
  if (limits.databaseBytes > 0 && sizes.databaseBytes >= limits.databaseBytes)
    return "database_size";
  if (
    limits.minFreeBytes > 0 &&
    sizes.freeDiskBytes !== null &&
    sizes.freeDiskBytes < limits.minFreeBytes
  )
    return "disk_space";
  return null;
}

/** Free bytes on the disk that holds `path`, or null when it can't be read. */
export function freeDiskBytes(path: string): number | null {
  try {
    const fs = statfsSync(path);
    return fs.bavail * fs.bsize;
  } catch {
    return null;
  }
}

function measure(sqlite: Database.Database) {
  const pragma = (name: string) => sqlite.pragma(name, { simple: true }) as number;
  return {
    // Pages freed by deletes are used again before the file grows.
    databaseBytes: (pragma("page_count") - pragma("freelist_count")) * pragma("page_size"),
    freeDiskBytes: sqlite.memory ? null : freeDiskBytes(dirname(sqlite.name)),
  };
}

/** Look at the sizes and open or close the database to new data. */
export function checkDatabaseRoom(sqlite: Database.Database, sizes = measure(sqlite)): void {
  const problem = databaseProblem(sizes);
  const closed = problem ? 1 : 0;
  const was = sqlite.prepare("SELECT closed FROM storage_guard WHERE id = 1").pluck().get();
  if (was === closed) return;
  sqlite.prepare("UPDATE storage_guard SET closed = ? WHERE id = 1").run(closed);
  const mb = (n: number | null) => (n === null ? "unknown" : `${Math.round(n / MB)} MB`);
  const state = `app.db ${mb(sizes.databaseBytes)}, free disk ${mb(sizes.freeDiskBytes)}`;
  if (problem) console.error(`[macrotide] no new data is saved (${problem}): ${state}`);
  else console.warn(`[macrotide] new data is saved again: ${state}`);
}

const CHECK_EVERY_MS = 5_000;

/** Keep {@link checkDatabaseRoom} up to date for as long as this process runs. */
export function watchDatabaseRoom(sqlite: Database.Database): void {
  const check = () => {
    try {
      checkDatabaseRoom(sqlite);
    } catch (e) {
      console.error("[macrotide] could not check the database's size:", e);
    }
  };
  check();
  setInterval(check, CHECK_EVERY_MS).unref();
}

// ─── Reading it ──────────────────────────────────────────────────────────────

export type StorageRefusal = "storage_full" | "database_full";

/** Which limit refused a write, or null when `error` is about something else. */
export function storageRefusalOf(error: unknown): StorageRefusal | null {
  // The query builder can wrap the database's error, so look at what caused it too.
  for (let e = error, depth = 0; e instanceof Error && depth < 5; e = e.cause, depth++) {
    const code = (e as { code?: unknown }).code;
    if (code === "SQLITE_FULL") return "database_full";
    if (code !== "SQLITE_CONSTRAINT_TRIGGER") continue;
    if (e.message === "storage_full" || e.message === "database_full") return e.message;
  }
  return null;
}

/** What a person reads when a write is refused. */
export const STORAGE_MESSAGES: Record<StorageRefusal, string> = {
  storage_full:
    "Your storage is full, so this wasn't saved. Everything you have is still here. To make room, delete chats you no longer need, then choose Delete forever in Deleted chats, or remove old journal entries.",
  database_full:
    "Macrotide can't save anything new right now. Everything you have is still here. Please try again later.",
};

/** What an account stores and may store (`limitBytes` 0 = no limit). */
export function storageUse(
  sqlite: Database.Database,
  userId: string,
): { usedBytes: number; limitBytes: number; closed: boolean } {
  const usedBytes = sqlite
    .prepare("SELECT bytes FROM user_storage WHERE user_id = ?")
    .pluck()
    .get(userId) as number | undefined;
  const guard = sqlite
    .prepare("SELECT max_user_bytes AS max, closed FROM storage_guard WHERE id = 1")
    .get() as { max: number; closed: number } | undefined;
  return {
    usedBytes: usedBytes ?? 0,
    limitBytes: guard?.max ?? 0,
    closed: guard?.closed === 1,
  };
}

/**
 * Which limit would refuse `bytes` more, for work that costs something before its
 * result is saved (a model's reply). Null when there is room.
 */
export function storageRefusalFor(
  sqlite: Database.Database,
  userId: string | null,
  bytes: number,
): StorageRefusal | null {
  const use = storageUse(sqlite, userId ?? "");
  if (use.closed) return "database_full";
  if (userId && use.limitBytes > 0 && use.usedBytes + bytes > use.limitBytes) return "storage_full";
  return null;
}
