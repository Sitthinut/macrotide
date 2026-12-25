import { mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { backupIfStale } from "./backup";

const GB = 1024 ** 3;
let dir: string;
let sqlite: Database.Database;
const copies = () => readdirSync(join(dir, "backups")).sort();
/** A file in backups/ made `days` ago. */
function old(name: string, days: number): void {
  mkdirSync(join(dir, "backups"), { recursive: true });
  const at = new Date(Date.now() - days * 86_400_000);
  writeFileSync(join(dir, "backups", name), "x");
  utimesSync(join(dir, "backups", name), at, at);
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "macrotide-backup-"));
  sqlite = new Database(join(dir, "app.db"));
  sqlite.exec("CREATE TABLE t (a); INSERT INTO t VALUES (1)");
});
afterEach(() => {
  sqlite.close();
  rmSync(dir, { recursive: true });
  vi.restoreAllMocks();
});

describe("the daily copy of app.db", () => {
  it("is whole and under its final name only", async () => {
    const path = await backupIfStale(sqlite, { freeSpace: () => 100 * GB });
    expect(copies()).toHaveLength(1);
    const copy = new Database(path ?? "", { readonly: true });
    expect(copy.prepare("SELECT a FROM t").pluck().get()).toBe(1);
    copy.close();
    expect(await backupIfStale(sqlite, { freeSpace: () => 100 * GB })).toBeNull();
  });

  it("isn't made when it would leave the disk too full", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await backupIfStale(sqlite, { freeSpace: () => GB })).toBeNull();
    expect(copies()).toEqual([]);
    expect(error).toHaveBeenCalled();
  });

  it("clears old and unfinished copies first, but never the newest", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    old("app-1.db", 60);
    old("app-2.db", 50);
    old("app-3.db", 40);
    old("app-4.db.partial", 1);
    await backupIfStale(sqlite, { freeSpace: () => 0 });
    expect(copies()).toEqual(["app-3.db"]);
  });
});
