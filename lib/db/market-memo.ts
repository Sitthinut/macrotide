import "server-only";
import type Database from "better-sqlite3";
import { getDbContext } from "./context";

// Process-level memo for small derived reads of market.db that every fold repeats
// (the funds under a code, a holding's NAV ticker). An entry lives until market.db
// changes, by SQLite's own counters: `total_changes()` moves with this connection's
// writes and `data_version` with anyone else's, so a refresh job in another process
// clears it too, and no write path has to remember to.

/** More codes than any request asks for; a guard, not a tuning knob. */
const MAX_ENTRIES = 5_000;

interface Memo {
  stamp: Database.Statement<[], { c: number; v: number }>;
  at: string;
  entries: Map<string, unknown>;
}

function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== "object" || Object.isFrozen(value)) return value;
  for (const inner of Object.values(value)) deepFreeze(inner);
  return Object.freeze(value);
}

const memos = new WeakMap<Database.Database, Memo>();

/**
 * `compute()`, remembered under `key` for the current market.db until it changes. The
 * value is shared between requests, so it comes back frozen, plain objects and arrays
 * all the way down.
 */
export function marketMemo<T>(key: string, compute: () => T): T {
  const db = getDbContext().marketSqlite;
  // Inside a write that can still roll back, the counters wouldn't show the undo.
  if (db.inTransaction) return deepFreeze(compute());
  let memo = memos.get(db);
  if (!memo) {
    memo = {
      stamp: db.prepare("SELECT total_changes() AS c, data_version AS v FROM pragma_data_version"),
      at: "",
      entries: new Map(),
    };
    memos.set(db, memo);
  }
  const now = memo.stamp.get();
  const at = `${now?.c} ${now?.v}`;
  if (memo.at !== at || memo.entries.size >= MAX_ENTRIES) {
    memo.entries = new Map();
    memo.at = at;
  }
  if (memo.entries.has(key)) return memo.entries.get(key) as T;
  const value = deepFreeze(compute());
  memo.entries.set(key, value);
  return value;
}
