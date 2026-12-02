// Broker orders are recognized by an id built from the broker's own account and
// order numbers. One user's rows must never decide what another can import.

import { describe, expect, it } from "vitest";
import { runWithDbContext } from "@/lib/db/context";
import { insertTransactionsDeduped, type TransactionInsert } from "@/lib/db/queries/transactions";
import { makeTestDbContext } from "@/tests/db-helpers";

function setup() {
  const base = makeTestDbContext();
  for (const id of ["alice", "bob"]) {
    base.appSqlite
      .prepare(
        "INSERT INTO user (id, name, email, email_verified, created_at, updated_at) VALUES (?,?,?,1,0,0)",
      )
      .run(id, id, `${id}@example.com`);
    for (const n of [1, 2]) {
      base.appSqlite
        .prepare("INSERT INTO buckets (id, name, brokerage, user_id) VALUES (?,?,?,?)")
        .run(`${id}-${n}`, `${id} ${n}`, "#000", id);
    }
  }
  return (userId: string) => (rows: TransactionInsert[]) =>
    runWithDbContext({ ...base, userId }, () => insertTransactionsDeduped(rows)) as ReturnType<
      typeof insertTransactionsDeduped
    >;
}

const order = (bucketId: string, externalId = "example:000000000001:r1"): TransactionInsert => ({
  bucketId,
  ticker: "EXAMPLE-FUND-A",
  kind: "buy",
  tradeDate: "2024-01-10",
  units: 10,
  amount: 100,
  externalId,
});

describe("broker duplicate detection", () => {
  it("is per user, so the same order id imports for both", () => {
    const as = setup();
    expect(as("alice")([order("alice-1")]).inserted).toHaveLength(1);
    expect(as("bob")([order("bob-1")])).toMatchObject({
      skipped: 0,
    });
  });

  it("covers all of one user's portfolios, so a moved order isn't imported again", () => {
    const as = setup();
    as("alice")([order("alice-1")]);
    const again = as("alice")([order("alice-2"), order("alice-2")]);
    expect(again).toMatchObject({ inserted: [], skipped: 2 });
  });
});
