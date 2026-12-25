import { mkdir, readdir, rename, stat, unlink } from "node:fs/promises";
import path from "node:path";
import type Database from "better-sqlite3";
import { freeDiskBytes, minFreeDisk } from "./storage-limit";

const HOUR_MS = 3600_000;
const DAY_MS = 86_400_000;

/** What a copy is called until it is whole. */
const PARTIAL = ".partial";

/**
 * Copy app.db into `backups/` when the newest copy is older than `maxAgeHours`, then
 * drop copies past `retentionDays`. A copy is made only if the disk keeps its reserve
 * of free space afterwards, so backups can't be what fills it, and it takes its final
 * name once complete, so one cut short never passes for the newest backup.
 */
export async function backupIfStale(
  sqlite: Database.Database,
  {
    maxAgeHours = 24,
    retentionDays = 30,
    freeSpace = freeDiskBytes,
  }: {
    maxAgeHours?: number;
    retentionDays?: number;
    freeSpace?: (dir: string) => number | null;
  } = {},
): Promise<string | null> {
  const dir = path.join(path.dirname(sqlite.name), "backups");
  await mkdir(dir, { recursive: true });

  const files = await readdir(dir);
  const existing = files.filter((f) => f.endsWith(".db")).sort();
  const newest = existing.at(-1);
  if (newest) {
    const newestStat = await stat(path.join(dir, newest));
    if (Date.now() - newestStat.mtimeMs < maxAgeHours * HOUR_MS) return null;
  }

  // Old copies go first: that may be what makes room for the new one. The newest is
  // kept whatever its age, since the copy below may not succeed.
  const cutoff = Date.now() - retentionDays * DAY_MS;
  for (const f of existing.slice(0, -1)) {
    const p = path.join(dir, f);
    if ((await stat(p)).mtimeMs < cutoff) await unlink(p);
  }
  // A copy the last stop of the app cut short is of no use.
  for (const f of files) if (f.endsWith(PARTIAL)) await unlink(path.join(dir, f));

  const free = freeSpace(dir);
  const size =
    (sqlite.pragma("page_count", { simple: true }) as number) *
    (sqlite.pragma("page_size", { simple: true }) as number);
  if (free !== null && free - size < minFreeDisk()) {
    console.error("[macrotide] backup skipped: not enough free disk space for another copy");
    return null;
  }

  const stamp = new Date().toISOString().slice(0, 19).replace(/[:.]/g, "-");
  const target = path.join(dir, `app-${stamp}.db`);
  try {
    await sqlite.backup(target + PARTIAL);
    await rename(target + PARTIAL, target);
  } catch (e) {
    await unlink(target + PARTIAL).catch(() => {});
    throw e;
  }
  return target;
}
