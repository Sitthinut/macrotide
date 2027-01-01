// read_missing_dividends and the recording that follows it: the check suggests and never
// writes; what the user confirms is recorded once and counted once. Synthetic data.
import { randomUUID } from "node:crypto";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/market/fx", async (orig) => ({
  ...(await orig<typeof import("@/lib/market/fx")>()),
  fxRatesOn: async (pairs: { currency: string; date: string }[]) =>
    new Map(pairs.map((p) => [`${p.currency} ${p.date}`, 35])),
}));

import { POST } from "@/app/mcp/route";
import { mcpResource } from "@/lib/auth/base-url";
import { appDb, appSqlite, marketDb, marketSqlite } from "@/lib/db/client";
import { type DbContext, runWithDbContext } from "@/lib/db/context";
import { createBucket } from "@/lib/db/queries/buckets";
import { upsertSetSecurities } from "@/lib/db/queries/set-securities";
import {
  insertTransactions,
  listTransactionsByBucket,
  type TransactionInsert,
} from "@/lib/db/queries/transactions";
import { setDividends } from "@/lib/db/queries/us-dividends";
import { upsertUsSecurities } from "@/lib/db/queries/us-securities";
import { fundCatalog, fundShareClasses, user as userTable } from "@/lib/db/schema";
import { createAppKey } from "@/lib/mcp/app-keys";
import { computeTransactionAnalytics } from "@/lib/portfolio/transaction-analytics";

const asUser = <T>(userId: string, fn: () => T) =>
  runWithDbContext(
    {
      appDb,
      appSqlite,
      marketDb,
      marketSqlite,
      isDemo: false,
      sessionId: "owner",
      userId,
    } as DbContext,
    fn,
  ) as T;

let alice: string;
let bucketId: string;

function seedUser(label: string): string {
  const id = `user-${label}-${randomUUID()}`;
  const now = new Date();
  appDb
    .insert(userTable)
    .values({
      id,
      name: label,
      email: `${id}@example.invalid`,
      emailVerified: true,
      createdAt: now,
      updatedAt: now,
    })
    .run();
  asUser(id, () =>
    createBucket({
      id: `bucket-${id}`,
      name: "Core",
      typeLabel: "Free",
      icon: "○",
      color: "#3b82f6",
      brokerage: "EXAMPLE",
    }),
  );
  return id;
}

async function connect(userId: string, access: "read" | "add" | "edit" = "add") {
  const { key } = createAppKey({ userId, name: "test", access });
  const transport = new StreamableHTTPClientTransport(new URL(mcpResource()), {
    fetch: (url, init) => POST(new Request(url, init)),
    requestInit: { headers: { authorization: `Bearer ${key}` } },
  });
  const client = new Client({ name: "dividend-test", version: "1.0.0" });
  await client.connect(transport);
  return client;
}

const text = (r: unknown) =>
  ((r as { content?: { text?: string }[] }).content ?? []).map((c) => c.text ?? "").join("\n");
const failed = (r: unknown) => (r as { isError?: boolean }).isError === true;
interface Report {
  missing: number;
  unclear: number;
  recorded: number;
  dividends: Record<string, unknown>[];
  unchecked: { ticker: string }[];
}
async function report(client: Client, args: Record<string, unknown> = {}): Promise<Report> {
  const r = await client.callTool({
    name: "read_missing_dividends",
    arguments: { detail: "full", ...args },
  });
  return (r as { structuredContent: Report }).structuredContent;
}

const row = (over: Partial<TransactionInsert>): TransactionInsert => ({
  bucketId,
  ticker: "EXTH.BK",
  quoteSource: "market",
  kind: "buy",
  tradeDate: "2025-01-10",
  units: 1000,
  amount: -30_000,
  tradeCurrency: "THB",
  fxToThb: 1,
  importBatchId: "seed",
  ...over,
});
const div = (exDate: string, cashAmount: number, payableDate: string | null = null) => ({
  exDate,
  payableDate,
  recordDate: null,
  cashAmount,
  special: false,
});

beforeAll(() => {
  const now = new Date().toISOString();
  upsertSetSecurities([{ code: "EXTH", name: "Example Thailand PCL", securityType: "stock" }], now);
  upsertUsSecurities(
    [{ symbol: "EXUS", name: "Example Inc. - Common Stock", securityType: "stock" }],
    now,
  );
  setDividends("EXTH.BK", [div("2025-10-01", 0.9), div("2025-03-06", 1.3)], now, []);
  setDividends("EXUS", [div("2025-08-08", 0.25, "2025-08-15")], now, []);
});
beforeEach(() => {
  (globalThis as { __macrotideRateBuckets?: Map<string, unknown> }).__macrotideRateBuckets?.clear();
  alice = seedUser("Alice");
  bucketId = `bucket-${alice}`;
});
afterEach(() => vi.restoreAllMocks());

describe("read_missing_dividends", () => {
  it("lists what was due, with what it can't know, and writes nothing", async () => {
    asUser(alice, () =>
      insertTransactions([
        row({}),
        row({ ticker: "EXUS", units: 10, amount: -70_000, tradeCurrency: "USD", fxToThb: 35 }),
        row({ ticker: "UNLISTED", units: 5, amount: -500 }),
      ]),
    );
    const client = await connect(alice);
    const got = await report(client);
    expect(got).toMatchObject({ missing: 3, unclear: 0, recorded: 0 });
    expect(got.dividends[0]).toEqual({
      portfolio: "Core",
      ticker: "EXTH.BK",
      name: "Example Thailand PCL",
      exDate: "2025-10-01",
      paymentDate: null,
      currency: "THB",
      amountPerShare: 0.9,
      sharesHeld: 1000,
      grossAmount: 900,
      status: "missing",
      unknown: ["paymentDate", "taxWithheld"],
      toRecord: {
        kind: "dividend",
        ticker: "EXTH.BK",
        tradeDate: null,
        amount: null,
        note: "Ex-date 2025-10-01",
      },
    });
    expect(got.dividends[1]).toMatchObject({
      ticker: "EXUS",
      name: "Example Inc.",
      paymentDate: "2025-08-15",
      grossAmount: 2.5,
      unknown: ["taxWithheld", "exchangeRate"],
      toRecord: { tradeDate: "2025-08-15", tradeCurrency: "USD" },
    });
    expect(got.unchecked.map((u) => u.ticker)).toEqual(["UNLISTED"]);
    expect(asUser(alice, () => listTransactionsByBucket(bucketId))).toHaveLength(3);

    const summary = text(await client.callTool({ name: "read_missing_dividends", arguments: {} }));
    expect(summary).toContain(
      "ex-date 2025-10-01 · ฿0.90 a share × 1,000 shares = ฿900.00 before tax",
    );
    expect((await report(client, { ticker: "EXTH", since: "2025-06-01" })).missing).toBe(1);
  });

  it("never shows another user's, and offers no recording to a read-only connection", async () => {
    asUser(alice, () => insertTransactions([row({})]));
    const bob = seedUser("Bob");
    expect((await report(await connect(bob))).dividends).toEqual([]);
    const r = await (await connect(alice, "read")).callTool({
      name: "read_missing_dividends",
      arguments: {},
    });
    expect(text(r)).not.toContain("record_transactions once");
  });

  it("knows a US dividend booked in dollars, or in baht at the day's rate", async () => {
    const us = { ticker: "EXUS", units: null, kind: "dividend", tradeDate: "2025-08-15" } as const;
    for (const paid of [
      { ...us, amount: 74.38, tradeCurrency: "USD", fxToThb: 35 },
      { ...us, amount: 74.38 },
    ]) {
      const user = seedUser("Carol");
      bucketId = `bucket-${user}`;
      asUser(user, () =>
        insertTransactions([row({ ticker: "EXUS", units: 10, amount: -70_000 }), row(paid)]),
      );
      expect(await report(await connect(user))).toMatchObject({ missing: 0, recorded: 1 });
    }
  });

  it("points at the broker's sync instead of recording a synced position", async () => {
    asUser(alice, () =>
      insertTransactions([row({ externalId: "x:1:2", source: "Example Broker" })]),
    );
    const got = await report(await connect(alice));
    expect(got.dividends[0]).toMatchObject({ syncedFrom: "Example Broker" });
    expect(got.dividends[0]).not.toHaveProperty("toRecord");
  });
});

describe("when Yahoo refuses a Thai stock", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("still fetches the US ones, and doesn't ask Yahoo for the next Thai one", async () => {
    const now = new Date().toISOString();
    upsertSetSecurities(
      [
        { code: "EXRA", name: "Example Refused One PCL", securityType: "stock" },
        { code: "EXRB", name: "Example Refused Two PCL", securityType: "stock" },
      ],
      now,
    );
    upsertUsSecurities(
      [{ symbol: "EXUV", name: "Example Later Inc. - Common Stock", securityType: "stock" }],
      now,
    );
    vi.stubEnv("ALPACA_API_KEY_ID", "test");
    vi.stubEnv("ALPACA_API_SECRET_KEY", "test");
    const asked: string[] = [];
    vi.stubGlobal("fetch", async (u: URL | string) => {
      const url = new URL(String(u));
      asked.push(url.searchParams.get("symbols") ?? url.pathname.split("/").pop() ?? "");
      return url.searchParams.has("symbols")
        ? Response.json({
            corporate_actions: {
              cash_dividends: [{ symbol: "EXUV", ex_date: "2025-08-08", rate: 0.25 }],
            },
          })
        : new Response("no", { status: 429 });
    });
    asUser(alice, () =>
      insertTransactions([
        row({ ticker: "EXRA.BK" }),
        row({ ticker: "EXRB.BK" }),
        row({ ticker: "EXUV", tradeCurrency: "USD", fxToThb: 35 }),
      ]),
    );
    const r = await report(await connect(alice, "read"));
    expect(r.dividends).toMatchObject([{ ticker: "EXUV", exDate: "2025-08-08" }]);
    expect(r.unchecked.map((u) => u.ticker).sort()).toEqual(["EXRA.BK", "EXRB.BK"]);
    expect(asked.filter((a) => a.startsWith("EXR"))).not.toContain("EXRB.BK");
  });
});

describe("recording a confirmed dividend", () => {
  const confirm = (client: Client, over: Record<string, unknown> = {}) =>
    client.callTool({
      name: "record_transactions",
      arguments: {
        portfolio: "Core",
        transactions: [
          {
            kind: "dividend",
            ticker: "EXTH",
            tradeDate: "2025-10-20",
            amount: 810,
            note: "Ex-date 2025-10-01",
            ...over,
          },
        ],
      },
    });

  it("counts it once in income and return, and then it is no longer missing", async () => {
    asUser(alice, () => insertTransactions([row({})]));
    const analytics = async () => {
      const txns = asUser(alice, () => listTransactionsByBucket(bucketId));
      return asUser(alice, () => computeTransactionAnalytics(txns, { asOf: "2026-01-10" }));
    };
    const before = await analytics();
    const client = await connect(alice);
    const r = await confirm(client);
    expect(failed(r)).toBe(false);

    const after = await analytics();
    expect(before.incomeTotal).toBe(0);
    expect(after.incomeTotal).toBe(810);
    expect(after.costBasisTotal).toBe(before.costBasisTotal);
    expect(after.positions[0].units).toBe(1000);
    const got = await report(client);
    expect(got).toMatchObject({ missing: 1, recorded: 1 });
    expect(got.dividends.map((d) => d.exDate)).toEqual(["2025-03-06"]);
  });

  it("refuses the same ex-date again, even with another date or amount", async () => {
    asUser(alice, () => insertTransactions([row({})]));
    const client = await connect(alice);
    await confirm(client);
    const again = await confirm(client, { tradeDate: "2025-10-21", amount: 900 });
    expect(failed(again)).toBe(true);
    expect(text(again)).toContain("EXTH.BK, ex-date 2025-10-01");
    expect(asUser(alice, () => listTransactionsByBucket(bucketId))).toHaveLength(2);
  });
});

describe("recording a Thai stock by its plain code", () => {
  beforeEach(() => {
    upsertSetSecurities(
      [{ code: "EXUS", name: "Example Namesake PCL", securityType: "stock" }],
      new Date().toISOString(),
    );
  });

  const buy = (client: Client, over: Record<string, unknown>) =>
    client.callTool({
      name: "record_transactions",
      arguments: {
        portfolio: "Core",
        transactions: [{ kind: "buy", tradeDate: "2025-06-02", units: 10, amount: 500, ...over }],
      },
    });

  it("asks which security a shared code is, and finds the stock by its code after", async () => {
    const client = await connect(alice, "edit");
    const refused = await buy(client, { ticker: "EXUS" });
    expect(failed(refused)).toBe(true);
    expect(text(refused)).toContain("Example Namesake PCL (EXUS.BK, Stock Exchange of Thailand)");
    expect(text(refused)).toContain("Example Inc. (US-listed EXUS)");
    expect(text(refused)).toContain("Nothing was recorded");

    expect(text(refused)).toContain('give EXUS.BK for the Thai stock, or listedOn "US"');

    const done = await buy(client, { ticker: "EXUS", listedOn: "SET" });
    expect(text(done)).toContain("EXUS was recorded as EXUS.BK");
    const read = await client.callTool({
      name: "read_transactions",
      arguments: { ticker: "EXUS", detail: "full" },
    });
    const { transactions } = (read as { structuredContent: { transactions: { id: number }[] } })
      .structuredContent;
    expect(transactions).toMatchObject([{ ticker: "EXUS.BK", currency: "THB" }]);

    const edited = await client.callTool({
      name: "edit_transactions",
      arguments: { edits: [{ id: transactions[0].id, ticker: "EXTH" }] },
    });
    expect(failed(edited)).toBe(false);
    const ledger = () => asUser(alice, () => listTransactionsByBucket(bucketId))[0];
    expect(ledger().ticker).toBe("EXTH.BK");

    const move = (over: Record<string, unknown>) =>
      client.callTool({
        name: "edit_transactions",
        arguments: { edits: [{ id: transactions[0].id, ticker: "EXUS", ...over }] },
      });
    const unclear = await move({});
    expect(failed(unclear)).toBe(true);
    expect(text(unclear)).toContain('listedOn "US"');
    expect(failed(await move({ listedOn: "US" }))).toBe(false);
    expect(ledger()).toMatchObject({ ticker: "EXUS", quoteSource: "market" });
  });

  it("corrects which security a row means while its code stays the same", async () => {
    const client = await connect(alice, "edit");
    await buy(client, { ticker: "EXUS", listedOn: "US" });
    const ledger = () => asUser(alice, () => listTransactionsByBucket(bucketId))[0];
    const edit = (over: Record<string, unknown>) =>
      client.callTool({
        name: "edit_transactions",
        arguments: { edits: [{ id: ledger().id, ...over }] },
      });
    expect(ledger().ticker).toBe("EXUS");
    expect(failed(await edit({ ticker: "EXUS", listedOn: "SET" }))).toBe(false);
    expect(ledger()).toMatchObject({ ticker: "EXUS.BK", quoteSource: "market" });
    expect(failed(await edit({ listedOn: "US" }))).toBe(false);
    expect(ledger().ticker).toBe("EXUS");

    const notAFund = await edit({ listedOn: "fund" });
    expect(failed(notAFund)).toBe(true);
    expect(text(notAFund)).toContain("EXUS is not listed there");
    expect(ledger().ticker).toBe("EXUS");
  });

  it("says so instead of ignoring a US to Thai fund switch under one code", async () => {
    upsertUsSecurities(
      [{ symbol: "EXFU", name: "Example Shared Inc. - Common Stock", securityType: "stock" }],
      new Date().toISOString(),
    );
    marketDb
      .insert(fundCatalog)
      .values({ projId: "PXFU", abbrName: "EXFU", englishName: "Example Shared Fund" })
      .onConflictDoNothing()
      .run();
    marketDb
      .insert(fundShareClasses)
      .values({ projId: "PXFU", className: "main", ticker: "EXFU" })
      .onConflictDoNothing()
      .run();
    asUser(alice, () => insertTransactions([row({ ticker: "EXFU" }), row({ ticker: "EXUV2" })]));
    const client = await connect(alice, "edit");
    const rows = asUser(alice, () => listTransactionsByBucket(bucketId));
    const toFund = (ticker: string) =>
      client.callTool({
        name: "edit_transactions",
        arguments: {
          edits: [{ id: rows.find((r) => r.ticker === ticker)?.id, listedOn: "fund" }],
        },
      });
    const shared = await toFund("EXFU");
    expect(failed(shared)).toBe(true);
    expect(text(shared)).toContain("Delete it and record it again with listedOn");
    const unknown = await toFund("EXUV2");
    expect(failed(unknown)).toBe(true);
    expect(text(unknown)).toContain("isn't a Thai fund Macrotide knows");
    expect(asUser(alice, () => listTransactionsByBucket(bucketId))).toEqual(rows);
  });

  it("looks up a code no catalog has when a row moves to it, and warns if it stays unknown", async () => {
    const client = await connect(alice, "edit");
    await buy(client, { ticker: "EXTH" });
    const ledger = () => asUser(alice, () => listTransactionsByBucket(bucketId))[0];
    const move = (ticker: string) =>
      client.callTool({
        name: "edit_transactions",
        arguments: { edits: [{ id: ledger().id, ticker }] },
      });
    vi.stubGlobal("fetch", async (u: URL | string) =>
      String(u).includes("EXINF.BK")
        ? Response.json({
            chart: {
              result: [
                {
                  meta: {
                    currency: "THB",
                    exchangeName: "SET",
                    longName: "Example Infrastructure Fund",
                  },
                  indicators: { quote: [{}] },
                },
              ],
            },
          })
        : new Response("no", { status: 404 }),
    );
    try {
      const found = await move("EXINF");
      expect(failed(found), text(found)).toBe(false);
      expect(text(found)).not.toContain("doesn't know");
      expect(ledger().ticker).toBe("EXINF.BK");

      const unknown = await move("ZZQX");
      expect(failed(unknown)).toBe(false);
      expect(text(unknown)).toContain(`Macrotide doesn't know "ZZQX"`);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("takes an app's own dollar currency as meaning the US one, and says so", async () => {
    const r = await buy(await connect(alice), {
      ticker: "EXUS",
      tradeCurrency: "USD",
      fxToThb: 35,
    });
    expect(text(r)).toContain("EXUS was recorded as EXUS: Example Inc.");
    expect(text(r)).toContain("The code is also Example Namesake PCL");
  });

  it("warns about a code no catalog knows", async () => {
    const r = await buy(await connect(alice), { ticker: "ZZQQ" });
    expect(text(r)).toContain(`Macrotide doesn't know "ZZQQ"`);
  });
});
