import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { describe, expect, it } from "vitest";
import { freshMarketDb } from "@/tests/db-helpers";
import { runWithDbContext } from "../context";
import * as schema from "../schema";
import {
  buckets,
  fundCatalog,
  fundShareClasses,
  modelPortfolios,
  user,
  usSecurities,
} from "../schema";
import {
  assignTarget,
  createModelPortfolio,
  deleteModelPortfolio,
  getModelPortfolio,
  listModelPortfolios,
  normalizeMix,
  TargetError,
  updateModelPortfolio,
} from "./models";
import { getPlan } from "./plan";

function freshDb() {
  const sqlite = new Database(":memory:");
  sqlite.pragma("foreign_keys = ON");
  const migrationsDir = resolve("lib/db/migrations/app");
  const files = readdirSync(migrationsDir)
    .filter((f) => f.endsWith(".sql"))
    .sort();
  const sql = files
    .map((f) => readFileSync(join(migrationsDir, f), "utf8"))
    .join("\n")
    .replace(/--> statement-breakpoint/g, ";");
  sqlite.exec(sql);
  const db = drizzle(sqlite, { schema });
  // Seed users referenced by user-owned model_portfolios (user_id FK).
  for (const id of ["alice", "bob"]) {
    db.insert(user)
      .values({
        id,
        name: id,
        email: `${id}@test.local`,
        emailVerified: false,
        createdAt: new Date(),
        updatedAt: new Date(),
      })
      .run();
  }
  const market = freshMarketDb();
  return { sqlite, db, marketDb: market.db, marketSqlite: market.sqlite };
}

/** Run `fn` with a fresh in-memory DB as the given user (null = single-owner). */
function withUser<T>(userId: string | null, db: ReturnType<typeof freshDb>, fn: () => T): T {
  return runWithDbContext(
    {
      appDb: db.db,
      appSqlite: db.sqlite,
      marketDb: db.marketDb,
      marketSqlite: db.marketSqlite,
      isDemo: true,
      sessionId: "test",
      userId,
    },
    fn,
  ) as T;
}

/** Insert a built-in (shared, NULL-owned) model directly. */
function seedBuiltIn(db: ReturnType<typeof freshDb>, id: string) {
  db.db
    .insert(modelPortfolios)
    .values({
      id,
      userId: null,
      name: "Built-in",
      builtIn: true,
      allocation: [{ label: "Equity", pct: 100, color: "var(--accent)" }],
      createdAt: new Date().toISOString(),
    })
    .run();
}

describe("model portfolio ownership", () => {
  it("a logged-in user can read built-ins but cannot update them (fail-closed)", () => {
    const db = freshDb();
    seedBuiltIn(db, "bi1");
    withUser("alice", db, () => {
      // Readable
      expect(getModelPortfolio("bi1")?.id).toBe("bi1");
      // Update is a no-op — strict ownership excludes shared NULL-owned rows
      const updated = updateModelPortfolio("bi1", { name: "Hacked" });
      expect(updated).toBeUndefined();
      expect(getModelPortfolio("bi1")?.name).toBe("Built-in");
    });
  });

  it("a logged-in user cannot delete a built-in", () => {
    const db = freshDb();
    seedBuiltIn(db, "bi2");
    withUser("alice", db, () => {
      deleteModelPortfolio("bi2");
      expect(getModelPortfolio("bi2")?.id).toBe("bi2");
    });
  });

  it("duplicate-to-customize forks a built-in into a user-owned, editable copy", () => {
    const db = freshDb();
    seedBuiltIn(db, "bi3");
    withUser("alice", db, () => {
      const original = getModelPortfolio("bi3");
      const copy = createModelPortfolio({
        id: "copy1",
        name: `${original?.name} (copy)`,
        builtIn: false,
        allocation: original?.allocation ?? [],
      });
      // Owned by alice and not a built-in
      expect(copy.userId).toBe("alice");
      expect(copy.builtIn).toBe(false);
      // The fork IS editable in place
      const edited = updateModelPortfolio("copy1", { name: "My Mix" });
      expect(edited?.name).toBe("My Mix");
      // The shared original is untouched
      expect(getModelPortfolio("bi3")?.name).toBe("Built-in");
    });
  });

  it("a user only sees their own models plus shared built-ins, not other users' rows", () => {
    const db = freshDb();
    seedBuiltIn(db, "bi4");
    withUser("alice", db, () =>
      createModelPortfolio({
        id: "a1",
        name: "Alice mix",
        builtIn: false,
        allocation: [],
      }),
    );
    withUser("bob", db, () =>
      createModelPortfolio({
        id: "b1",
        name: "Bob mix",
        builtIn: false,
        allocation: [],
      }),
    );
    const aliceIds = withUser("alice", db, () =>
      listModelPortfolios()
        .map((m) => m.id)
        .sort(),
    );
    expect(aliceIds).toEqual(["a1", "bi4"]);
  });

  it("single-owner mode (no user) can edit and delete its own NULL-owned models", () => {
    const db = freshDb();
    withUser(null, db, () => {
      const m = createModelPortfolio({ id: "s1", name: "Solo", builtIn: false, allocation: [] });
      expect(m.userId).toBeNull();
      expect(updateModelPortfolio("s1", { name: "Solo 2" })?.name).toBe("Solo 2");
      deleteModelPortfolio("s1");
      expect(getModelPortfolio("s1")).toBeUndefined();
    });
  });
});

describe("template figures", () => {
  /** A catalogued Thai bond fund (fee 0.3%) and a US stock (no fee, equity). */
  function seedCatalog(db: ReturnType<typeof freshDb>) {
    db.marketDb
      .insert(fundCatalog)
      .values({
        projId: "P-EXAMPLE",
        abbrName: "EXAMPLE-BOND",
        englishName: "Example Bond Fund",
        assetClass: "bond",
        currentTer: 0.3,
      })
      .run();
    db.marketDb
      .insert(fundShareClasses)
      .values({ projId: "P-EXAMPLE", className: "main", ticker: "EXAMPLE-BOND" })
      .run();
    db.marketDb
      .insert(usSecurities)
      .values({ symbol: "EXMPL", name: "Example Corp", securityType: "stock" })
      .run();
  }

  it("estimates a user's template from the catalog when read, ignoring stored figures", () => {
    const db = freshDb();
    seedCatalog(db);
    const read = withUser("alice", db, () => {
      createModelPortfolio({
        id: "a1",
        name: "Mix",
        builtIn: false,
        allocation: [
          { label: "Bonds", ticker: "example-bond", pct: 50, color: "#000" },
          { label: "A stock", ticker: "EXMPL", pct: 50, color: "#111" },
        ],
      });
      // A stale stored figure is overlaid on read.
      db.db.update(modelPortfolios).set({ expectedReturn: 99 }).run();
      return getModelPortfolio("a1");
    });
    expect(read).toMatchObject({
      expectedReturn: 5, // 0.5·7 (stock = equity) + 0.5·3 (bond)
      ter: 0.15, // 0.5·0.3 + 0.5·0
      estimate: { terCoverage: 100, unclassifiedPct: 0 },
    });
  });

  it("blends a Thai fund's fee with a US ETF's, both in percent points", () => {
    const db = freshDb();
    seedCatalog(db);
    db.marketDb
      .insert(usSecurities)
      .values({
        symbol: "EXETF",
        name: "Example ETF",
        securityType: "etf",
        assetClass: "equity",
        ter: 0.0003, // stored as a fraction: 0.03%
      })
      .run();
    const read = withUser("alice", db, () => {
      createModelPortfolio({
        id: "a1",
        name: "Mix",
        builtIn: false,
        allocation: [
          { label: "Bonds", ticker: "EXAMPLE-BOND", pct: 40, color: "#000" },
          { label: "US equity", ticker: "EXETF", pct: 60, color: "#111" },
        ],
      });
      return getModelPortfolio("a1");
    });
    expect(read?.ter).toBeCloseTo(0.14, 2); // 0.4·0.3 + 0.6·0.03 = 0.138
    expect(read?.estimate).toEqual({ terCoverage: 100, unclassifiedPct: 0 });
  });

  it("saves a cataloged ticker in the catalog's spelling", () => {
    const db = freshDb();
    seedCatalog(db);
    const mix = withUser("alice", db, () =>
      normalizeMix([
        { label: "Bonds", ticker: " example-bond ", pct: 40 },
        { label: "Stock", ticker: "exmpl", pct: 40 },
        { label: "Own", ticker: "my-asset", pct: 20 },
      ]),
    );
    expect(mix.map((s) => s.ticker)).toEqual(["EXAMPLE-BOND", "EXMPL", "my-asset"]);
  });

  it("stores the estimate on save and recomputes it when the mix changes", () => {
    const db = freshDb();
    withUser("alice", db, () => {
      const m = createModelPortfolio({
        id: "a1",
        name: "Mix",
        builtIn: false,
        expectedReturn: 42,
        allocation: [{ label: "Equity", pct: 100, color: "#000", assetClass: "equity" }],
      });
      expect(m.expectedReturn).toBe(7);
      const edited = updateModelPortfolio("a1", {
        allocation: [{ label: "Cash", pct: 100, color: "#000", assetClass: "cash" }],
      });
      expect(edited).toMatchObject({ expectedReturn: 1.5, expectedVolatility: 0.5 });
    });
  });

  it("a built-in keeps its curated figures", () => {
    const db = freshDb();
    db.db
      .insert(modelPortfolios)
      .values({
        id: "bi",
        userId: null,
        name: "Built-in",
        builtIn: true,
        allocation: [{ label: "Equity", pct: 100, color: "#000", assetClass: "equity" }],
        expectedReturn: 6.8,
        createdAt: new Date().toISOString(),
      })
      .run();
    const read = withUser("alice", db, () => getModelPortfolio("bi"));
    expect(read?.expectedReturn).toBe(6.8);
    expect(read?.estimate).toBeUndefined();
  });

  it("single-owner mode can't edit or delete a built-in (it shares the null owner)", () => {
    const db = freshDb();
    seedBuiltIn(db, "bi");
    withUser(null, db, () => {
      expect(updateModelPortfolio("bi", { name: "Hacked" })).toBeUndefined();
      deleteModelPortfolio("bi");
      expect(getModelPortfolio("bi")?.name).toBe("Built-in");
    });
  });
});

describe("assignTarget", () => {
  function seedBucket(db: ReturnType<typeof freshDb>, id: string, userId: string) {
    db.db.insert(buckets).values({ id, userId, name: id, brokerage: "-" }).run();
  }

  it("points the plan or one of the caller's portfolios at a visible template", () => {
    const db = freshDb();
    seedBuiltIn(db, "bi");
    seedBucket(db, "b-alice", "alice");
    withUser("alice", db, () => {
      expect(assignTarget({ scope: "plan" }, "bi")).toEqual({ before: null });
      expect(getPlan()?.selectedModelId).toBe("bi");
      expect(assignTarget({ scope: "portfolio", bucketId: "b-alice" }, "bi")).toEqual({
        before: null,
      });
      expect(assignTarget({ scope: "portfolio", bucketId: "b-alice" }, null)).toEqual({
        before: "bi",
      });
    });
  });

  it("refuses another user's template or portfolio", () => {
    const db = freshDb();
    seedBucket(db, "b-bob", "bob");
    withUser("bob", db, () =>
      createModelPortfolio({ id: "m-bob", name: "Bob", builtIn: false, allocation: [] }),
    );
    withUser("alice", db, () => {
      expect(() => assignTarget({ scope: "plan" }, "m-bob")).toThrow(TargetError);
      seedBuiltIn(db, "bi");
      expect(() => assignTarget({ scope: "portfolio", bucketId: "b-bob" }, "bi")).toThrow(
        TargetError,
      );
    });
    const bobBucket = db.db.select().from(buckets).all()[0];
    expect(bobBucket.targetModelId).toBeNull();
  });
});
