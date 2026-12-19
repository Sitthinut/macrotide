// A broker without order refs is deduped by a hash of each order's content, so a
// broker that changes how it reports a switch changes every id. One sync got a
// switch as a sell on the order day plus a buy on the allotment day; a later one
// got the same switch as one "switch" order. Each switch must still land once.

import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/api/with-db", () => ({
  withDb: <T>(fn: () => T | Promise<T>) => fn(),
}));
vi.mock("@/lib/portfolio/connector", () => ({
  getConnectors: async () => [
    {
      id: "example",
      sourceTag: "example-broker",
      displayName: "Example Broker",
      host: "broker.example.test",
      planPath: "/plan",
      historyPath: "/history",
    },
  ],
}));

import { POST } from "@/app/api/import/broker/ingest/route";
import { runWithDbContext } from "@/lib/db/context";
import { makeTestDbContext } from "@/tests/db-helpers";

const order = (o: Record<string, unknown>) => ({ status: "SUCCESS", ...o });

// One switch of ฿1,234.56 from fund A to fund B, ordered 2025-02-03 and allotted
// 2025-02-10, as the two shapes report it.
const asLegs = [
  order({
    order_type: "sell",
    fund_name: "EXAMPLE-FUND-A",
    trade_date: "2025-02-03",
    net_transaction_amount: 1234.56,
    net_transaction_unit: 98.7654,
  }),
  order({
    order_type: "buy",
    fund_name: "EXAMPLE-FUND-B",
    trade_date: "2025-02-10",
    net_transaction_amount: 1234.56,
    net_transaction_unit: 143.2109,
  }),
];
const asSwitch = order({
  order_type: "switch",
  fund_name: "EXAMPLE-FUND-A",
  trade_date: "2025-02-03",
  net_transaction_amount: 1234.56,
  net_transaction_unit: 98.7654,
  sw_to_fund: "EXAMPLE-FUND-B",
  sw_in_net_transaction_amount: 1234.56,
  sw_in_net_transaction_unit: 143.2109,
});
// New money, in both syncs, in the same shape.
const deposit = order({
  order_type: "buy",
  fund_name: "EXAMPLE-FUND-C",
  trade_date: "2025-02-06",
  net_transaction_amount: 1000,
  net_transaction_unit: 100,
});
// A switch only the later sync has.
const laterSwitch = order({
  order_type: "switch",
  fund_name: "EXAMPLE-FUND-B",
  trade_date: "2025-05-06",
  net_transaction_amount: 1500,
  net_transaction_unit: 180.1,
  sw_to_fund: "EXAMPLE-FUND-C",
  sw_in_net_transaction_amount: 1500,
  sw_in_net_transaction_unit: 149.2,
});

const exportOf = (history: unknown[]) => ({
  source: "example-broker",
  accounts: [{ account_code: "000000000001", name: "Growth", history }],
});

function sync(history: unknown[]): Promise<Response> {
  return POST(
    new Request("http://localhost/api/import/broker/ingest", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(exportOf(history)),
    }),
  );
}

function aliceContext() {
  const ctx = makeTestDbContext({ userId: "alice" });
  ctx.appSqlite
    .prepare(
      "INSERT INTO user (id, name, email, email_verified, created_at, updated_at) VALUES ('alice', 'Alice', 'alice@example.test', 0, 0, 0)",
    )
    .run();
  return ctx;
}

type Row = { kind: string; ticker: string; trade_date: string; amount: number };
const ledger = (ctx: ReturnType<typeof aliceContext>) =>
  ctx.appSqlite
    .prepare("SELECT kind, ticker, trade_date, amount FROM transactions ORDER BY trade_date, id")
    .all() as Row[];

describe("a re-sync in another shape", () => {
  it("skips a switch first synced as a sell and an allotment-day buy", async () => {
    const ctx = aliceContext();
    await runWithDbContext(ctx, async () => {
      expect((await sync([...asLegs, deposit])).status).toBe(201);
      const res = await sync([asSwitch, deposit, laterSwitch]);
      expect(await res.json()).toMatchObject({ inserted: 2, skipped: 3 });
    });
    expect(ledger(ctx).map((r) => [r.kind, r.ticker, r.trade_date])).toEqual([
      ["sell", "EXAMPLE-FUND-A", "2025-02-03"],
      ["buy", "EXAMPLE-FUND-C", "2025-02-06"],
      ["buy", "EXAMPLE-FUND-B", "2025-02-10"],
      ["sell", "EXAMPLE-FUND-B", "2025-05-06"],
      ["buy", "EXAMPLE-FUND-C", "2025-05-06"],
    ]);
  });

  it("skips the sell and the buy when the switch came first", async () => {
    const ctx = aliceContext();
    await runWithDbContext(ctx, async () => {
      await sync([asSwitch]);
      expect(await (await sync(asLegs)).json()).toMatchObject({ inserted: 0, skipped: 2 });
    });
    expect(ledger(ctx)).toHaveLength(2);
  });

  it("still records a second identical order the ledger has only once", async () => {
    const ctx = aliceContext();
    await runWithDbContext(ctx, async () => {
      await sync([deposit]);
      const again = { ...deposit, trade_date: "2025-02-07" };
      expect(await (await sync([deposit, again])).json()).toMatchObject({
        inserted: 1,
        skipped: 1,
      });
    });
    expect(ledger(ctx)).toHaveLength(2);
  });
});
