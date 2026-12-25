import type Database from "better-sqlite3";
import type { BetterSQLite3Database } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { clearTriggersForMigration, installStorageLimit } from "./storage-limit";

/**
 * Bring app.db up to date: run the migrations it hasn't had, then put the storage
 * limit in place. Everything that migrates app.db goes through here.
 */
export function migrateAppDb<T extends Record<string, unknown>>(
  sqlite: Database.Database,
  db: BetterSQLite3Database<T>,
  migrationsFolder: string,
): void {
  clearTriggersForMigration(sqlite, migrationsFolder);
  migrate(db, { migrationsFolder });
  installStorageLimit(sqlite);
}
