// A full account through the routes that don't simply save a form: the Advisor, a broker
// sync with only its import token, and the Account page that shows how much is used.

import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ userId: "" as string, model: null as unknown, asked: 0 }));
vi.mock("@/lib/auth/require-user", () => ({ requireUser: async () => state.userId }));
vi.mock("@/lib/ai/provider", async (original) => ({
  ...(await original<typeof import("@/lib/ai/provider")>()),
  resolveTierProvider: () => {
    state.asked += 1;
    return { ready: true, model: state.model, label: "test" };
  },
}));

import { GET as usage } from "@/app/api/account/usage/route";
import { POST as chat } from "@/app/api/chat/route";
import { PATCH as editHolding } from "@/app/api/holdings/[id]/route";
import { POST as sync } from "@/app/api/import/broker/ingest/route";
import { appDb, appSqlite, marketDb, marketSqlite } from "@/lib/db/client";
import { runWithDbContext } from "@/lib/db/context";
import { getOrCreateBrokerImportToken } from "@/lib/db/queries/broker-token";
import { createBucket } from "@/lib/db/queries/buckets";
import { listThreads } from "@/lib/db/queries/chat";
import { listHoldings } from "@/lib/db/queries/holdings";
import { insertTransactions } from "@/lib/db/queries/transactions";
import { user } from "@/lib/db/schema";
import { installStorageLimit, STORAGE_MESSAGES, storageUse } from "@/lib/db/storage-limit";
import { gate, replyAfter } from "@/tests/reply-model";

const MB = 1024 * 1024;
const mine = <T>(fn: () => T) =>
  runWithDbContext(
    {
      ...{ appDb, appSqlite, marketDb, marketSqlite },
      ...{ isDemo: false, sessionId: "owner", userId: state.userId },
    },
    fn,
  ) as T;
const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  new Request(`http://localhost${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
const say = (content: string) => chat(post("/api/chat", { messages: [{ role: "user", content }] }));
const used = () => storageUse(appSqlite, state.userId).usedBytes;

beforeEach(() => {
  (globalThis as { __macrotideRateBuckets?: Map<string, unknown> }).__macrotideRateBuckets?.clear();
  state.userId = `user-${randomUUID()}`;
  state.asked = 0;
  const { promise, open } = gate();
  open();
  state.model = replyAfter(promise);
  appDb
    .insert(user)
    .values({
      ...{ id: state.userId, name: "Ann", email: `${state.userId}@example.invalid` },
      ...{ emailVerified: true, createdAt: new Date(), updatedAt: new Date() },
    })
    .run();
  installStorageLimit(appSqlite, 50 * MB);
});
afterAll(() => installStorageLimit(appSqlite));

describe("the Advisor", () => {
  it("says so before anything is saved or a model asked", async () => {
    installStorageLimit(appSqlite, 64 * 1024);
    const res = await say("How are my fees?");
    expect(await res.text()).toContain(STORAGE_MESSAGES.storage_full);
    expect(mine(() => listThreads())).toEqual([]);
    expect(state.asked).toBe(0);
  });

  it("answers when there is room", async () => {
    await (await say("How are my fees?")).text();
    expect(mine(() => listThreads())).toHaveLength(1);
    expect(used()).toBeGreaterThan(0);
  });

  it("doesn't keep a message too long to answer", async () => {
    await (await say("fund ".repeat(200_000))).text();
    expect(mine(() => listThreads())).toEqual([]);
    expect(state.asked).toBe(0);
  });
});

describe("a broker sync with the import token", () => {
  const order = {
    ...{ ref: "r1", order_type: "buy", fund_name: "EXAMPLE-FUND-A", status: "SUCCESS" },
    ...{ trade_date: "2024-01-05", net_transaction_amount: 1000, net_transaction_unit: 50 },
  };
  const send = (token: string) =>
    sync(
      post(
        "/api/import/broker/ingest",
        { accounts: [{ account_code: "A1", name: "Plan", history: [order] }] },
        { "x-import-token": token },
      ),
    );

  it("is refused whole when the account is full, and works again with room", async () => {
    const token = mine(() => getOrCreateBrokerImportToken());
    const before = used();
    installStorageLimit(appSqlite, before + 100);
    const refused = await send(token);
    expect(refused.status).toBe(413);
    expect(await refused.json()).toMatchObject({ error: "storage_full" });
    expect(used()).toBe(before);
    installStorageLimit(appSqlite, 50 * MB);
    expect((await send(token)).status).toBe(201);
  });

  it("still finds the user by token, and nobody by a wrong one", async () => {
    mine(() => getOrCreateBrokerImportToken());
    expect((await send("0".repeat(32))).status).toBe(401);
  });
});

describe("the Account page", () => {
  it("is told how much is stored out of what may be", async () => {
    mine(() => createBucket({ id: randomUUID(), name: "Main", brokerage: "—" }));
    const res = await usage();
    expect(await res.json()).toMatchObject({
      storage: { usedBytes: used(), limitBytes: 50 * MB },
    });
    expect(used()).toBeGreaterThan(1000);
  });
});

describe("a holding's details", () => {
  it("can't be used to store long text, since they are never refused for storage", async () => {
    const bucketId = randomUUID();
    mine(() => {
      createBucket({ id: bucketId, name: "Main", brokerage: "—" });
      insertTransactions([
        {
          ...{ bucketId, ticker: "EXAMPLE-FUND-A", quoteSource: "market", kind: "buy" },
          ...{ tradeDate: "2024-01-05", units: 5, pricePerUnit: 10, amount: 50 },
        },
      ]);
    });
    const [holding] = mine(() => listHoldings(bucketId));
    const edit = (category: string) =>
      editHolding(post("/api/holdings/1", { category }), {
        params: Promise.resolve({ id: String(holding.id) }),
      });
    expect((await edit("x".repeat(501))).status).toBe(400);
    expect((await edit("Index fund")).status).toBe(200);
  });
});
