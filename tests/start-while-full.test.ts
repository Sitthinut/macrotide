// A database that takes no new data must still open: a release that ships a new
// template starts, reads and deletes as usual, and adds the template once there is room.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { journalEntries, modelPortfolios } from "@/lib/db/schema";
import { TEMPLATE_PRESETS } from "@/lib/templates/presets";

const MISSING = TEMPLATE_PRESETS[0].id;
let dir: string;
let running: typeof import("@/lib/db/client") | undefined;

function stop() {
  running?.appSqlite.close();
  running?.marketSqlite.close();
  running = undefined;
  for (const key of Object.keys(globalThis))
    if (key.startsWith("__macrotide")) delete (globalThis as Record<string, unknown>)[key];
  vi.resetModules();
}

/** Start the app's database as a new server process does. */
async function start(minFreeDiskMb: string) {
  stop();
  vi.stubEnv("MIN_FREE_DISK_MB", minFreeDiskMb);
  running = await import("@/lib/db/client");
  return running;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "macrotide-start-"));
  vi.stubEnv("DB_PATH", join(dir, "app.db"));
  vi.stubEnv("MARKET_DB_PATH", join(dir, "market.db"));
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.doMock("@/lib/db/backup", () => ({ backupIfStale: () => {} }));
});
afterEach(() => {
  stop();
  vi.doUnmock("@/lib/db/backup");
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

it("opens while full with a template missing, and adds it once there is room", async () => {
  const note = (body: string) => ({
    ...{ kind: "note", title: "Note", body },
    createdAt: new Date().toISOString(),
  });
  const templates = (db: typeof import("@/lib/db/client").appDb) =>
    db
      .select({ id: modelPortfolios.id })
      .from(modelPortfolios)
      .all()
      .map((r) => r.id);

  const before = await start("0");
  before.appDb.insert(journalEntries).values(note("kept")).run();
  before.appDb.delete(modelPortfolios).where(eq(modelPortfolios.id, MISSING)).run();

  // No disk has this much free, so the database is closed from the start.
  const full = await start("1000000000000");
  expect(templates(full.appDb)).not.toContain(MISSING);
  expect(() => full.appDb.insert(journalEntries).values(note("new")).run()).toThrow(
    "database_full",
  );
  expect(full.appDb.select().from(journalEntries).all()).toHaveLength(1);
  expect(full.appDb.delete(journalEntries).run().changes).toBe(1);

  const roomy = await start("0");
  expect(templates(roomy.appDb)).toContain(MISSING);
  roomy.appDb.insert(journalEntries).values(note("new")).run();
});
