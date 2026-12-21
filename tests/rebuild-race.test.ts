import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { type DbContext, runWithDbContext } from "@/lib/db/context";
import { createBucket } from "@/lib/db/queries/buckets";
import {
  deleteHoldingViaLedger,
  editHoldingViaLedger,
  rebuildHoldingsForBucket,
  reconcileHoldingCatalog,
} from "@/lib/db/queries/project-holdings";
import * as appSchema from "@/lib/db/schema/app";
import { makeTestDbContext } from "@/tests/db-helpers";

// The server and a job write the same app.db file from two processes.

let dir: string;
let ctx: DbContext;
let other: Database.Database;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "macrotide-race-"));
  const file = join(dir, "app.db");
  const base = makeTestDbContext();
  writeFileSync(file, base.appSqlite.serialize());
  const sqlite = new Database(file);
  sqlite.pragma("journal_mode = WAL");
  ctx = { ...base, appSqlite: sqlite, appDb: drizzle(sqlite, { schema: appSchema }) };
  other = new Database(file, { timeout: 0 });
});

afterEach(() => {
  vi.restoreAllMocks();
  other.close();
  ctx.appSqlite.close();
  rmSync(dir, { recursive: true });
});

const id = () => ctx.appDb.select().from(appSchema.holdings).get()?.id ?? -1;

it.each([
  ["a rebuild", () => rebuildHoldingsForBucket("b1"), 1],
  ["an edit", () => editHoldingViaLedger(id(), { units: 7 }), 1],
  ["a delete", () => deleteHoldingViaLedger(id()), 0],
  ["the nightly reconcile", () => reconcileHoldingCatalog(), 1],
])("keeps another process's write out of the middle of %s", (what, write, left) => {
  const holding = { bucketId: "b1", ticker: "EXAMPLE-A", englishName: "Example" };
  runWithDbContext(ctx, () => {
    createBucket({
      id: "b1",
      name: "Core",
      typeLabel: "Free",
      icon: "wallet",
      color: "#3b82f6",
      brokerage: "Example",
      notes: null,
      goalText: null,
      targetModelId: null,
      targetAllocation: null,
    });
    ctx.appDb
      .insert(appSchema.transactions)
      .values({
        ...holding,
        quoteSource: "thai_mutual_fund",
        kind: "buy",
        tradeDate: "2026-01-05",
        units: 10,
        pricePerUnit: 10,
        amount: -100,
      })
      .run();
    if (what !== "a rebuild") rebuildHoldingsForBucket("b1");
  });

  // Once the write has read what it needs, the other process adds a holding: for the
  // rebuild, the very one it is about to add.
  const added = what === "a rebuild" ? "EXAMPLE-A" : "EXAMPLE-B";
  const attempts: string[] = [];
  const prepare = ctx.appSqlite.prepare.bind(ctx.appSqlite);
  vi.spyOn(ctx.appSqlite, "prepare").mockImplementation(((sql: string) => {
    if (attempts.length === 0 && /^(insert into|update|delete from) "/.test(sql)) {
      try {
        other
          .prepare(
            "INSERT INTO holdings (bucket_id, ticker, english_name, position_key) VALUES (?, ?, ?, ?)",
          )
          .run("b1", added, "Example", added);
        attempts.push("added");
      } catch (err) {
        attempts.push((err as { code: string }).code);
      }
    }
    return prepare(sql);
  }) as typeof ctx.appSqlite.prepare);

  runWithDbContext(ctx, () => {
    write();
  });
  expect(attempts).toEqual(["SQLITE_BUSY"]);
  expect(ctx.appDb.select().from(appSchema.holdings).all()).toHaveLength(left);
});
