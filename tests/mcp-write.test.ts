// MCP writes: only connections granted macrotide:write get the write tools;
// each write lands in the caller's own data with a change-log row; undo is
// exact or refused.
import { randomUUID } from "node:crypto";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { eq } from "drizzle-orm";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// The day's rate a connector call is filled with: 34.5 for USD, 37 for EUR, 43 for
// GBP; any other currency reads as "no rate found". Synthetic. Each lookup is
// logged as the list of currencies it asked for.
const fxLookups = vi.hoisted(() => [] as string[][]);
vi.mock("@/lib/market/fx", async (orig) => ({
  ...(await orig<typeof import("@/lib/market/fx")>()),
  fxRatesOn: async (pairs: { currency: string; date: string }[]) => {
    fxLookups.push([...new Set(pairs.map((p) => p.currency))]);
    const rates: Record<string, number> = { USD: 34.5, EUR: 37, GBP: 43 };
    return new Map(
      pairs
        .filter((p) => rates[p.currency])
        .map((p) => [`${p.currency} ${p.date}`, rates[p.currency]]),
    );
  },
}));

import { POST } from "@/app/mcp/route";
import { auth } from "@/lib/auth";
import { mcpResource } from "@/lib/auth/base-url";
import { appDb, appSqlite, marketDb, marketSqlite } from "@/lib/db/client";
import { type DbContext, runWithDbContext } from "@/lib/db/context";
import { createBucket } from "@/lib/db/queries/buckets";
import { listHoldings } from "@/lib/db/queries/holdings";
import { getJournalEntry, updateJournalEntry } from "@/lib/db/queries/journal";
import { getPlan, upsertPlan } from "@/lib/db/queries/plan";
import {
  insertTransactions,
  listTransactionsByBucket,
  updateTransaction,
} from "@/lib/db/queries/transactions";
import {
  fundCatalog,
  fundShareClasses,
  oauthClient,
  oauthConsent,
  user as userTable,
  usSecurities,
} from "@/lib/db/schema";
import { createAppKey } from "@/lib/mcp/app-keys";
import { listChanges, undoChange } from "@/lib/mcp/changes";
import { MCP_READ_SCOPE, MCP_WRITE_SCOPE } from "@/lib/mcp/scopes";
import { MCP_WRITE_RATE_LIMIT } from "@/lib/mcp/write-tools";

const CLIENT_ID = "https://client.example/oauth/write-test.json";
const WRITE_TOOLS = ["add_journal_entry", "add_to_plan", "record_transactions"];

function ownerCtx(userId: string): DbContext {
  return { appDb, appSqlite, marketDb, marketSqlite, isDemo: false, sessionId: "owner", userId };
}
const asUser = <T>(userId: string, fn: () => T) => runWithDbContext(ownerCtx(userId), fn) as T;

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
  asUser(id, () => {
    createBucket({
      id: `bucket-${id}`,
      name: `${label}-Portfolio`,
      typeLabel: "Free",
      icon: "○",
      color: "#3b82f6",
      brokerage: "EXAMPLE",
    });
    upsertPlan({ markdown: "## Principles\n- Stay the course\n" });
  });
  return id;
}

function grant(userId: string, scopes: string[]) {
  const now = new Date();
  appDb
    .insert(oauthConsent)
    .values({
      id: randomUUID(),
      clientId: CLIENT_ID,
      userId,
      scopes: JSON.stringify(scopes),
      createdAt: now,
      updatedAt: now,
    })
    .run();
}

async function accessToken(userId: string, scope: string): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const { token } = await auth.api.signJWT({
    body: {
      payload: {
        sub: userId,
        aud: mcpResource(),
        azp: CLIENT_ID,
        client_id: CLIENT_ID,
        scope,
        iss: (await auth.$context).baseURL,
        iat: now,
        exp: now + 600,
      },
    },
  });
  return token;
}

async function connect(bearer: string): Promise<Client> {
  const transport = new StreamableHTTPClientTransport(new URL(mcpResource()), {
    fetch: (url, init) => POST(new Request(url, init)),
    requestInit: { headers: { authorization: `Bearer ${bearer}` } },
  });
  const client = new Client({ name: "write-test", version: "1.0.0" });
  await client.connect(transport);
  return client;
}

const text = (r: unknown) =>
  ((r as { content?: { text?: string }[] }).content ?? []).map((c) => c.text ?? "").join("\n");
const data = (r: unknown) =>
  (r as { structuredContent?: Record<string, unknown> }).structuredContent ?? {};

const READ_WRITE = `offline_access ${MCP_READ_SCOPE} ${MCP_WRITE_SCOPE}`;
let alice: string;
let bob: string;

beforeAll(() => {
  const now = new Date();
  appDb
    .insert(oauthClient)
    .values({
      id: randomUUID(),
      clientId: CLIENT_ID,
      redirectUris: "[]",
      name: "Write Test App",
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoNothing()
    .run();
});

beforeEach(() => {
  (globalThis as { __macrotideRateBuckets?: Map<string, unknown> }).__macrotideRateBuckets?.clear();
  alice = seedUser("Alice");
  bob = seedUser("Bob");
  grant(alice, ["offline_access", MCP_READ_SCOPE, MCP_WRITE_SCOPE]);
  grant(bob, ["offline_access", MCP_READ_SCOPE, MCP_WRITE_SCOPE]);
});

describe("who gets the write tools", () => {
  it("a read-only token sees no write tools", async () => {
    const client = await connect(await accessToken(alice, `offline_access ${MCP_READ_SCOPE}`));
    const names = (await client.listTools()).tools.map((t) => t.name);
    for (const w of WRITE_TOOLS) expect(names).not.toContain(w);
    await client.close();
  });

  it("a write token sees them, marked as not read-only", async () => {
    const client = await connect(await accessToken(alice, READ_WRITE));
    const tools = (await client.listTools()).tools;
    for (const w of WRITE_TOOLS) {
      const t = tools.find((x) => x.name === w);
      expect(t, w).toBeDefined();
      expect(t?.annotations?.readOnlyHint).toBe(false);
    }
    await client.close();
  });

  it("a write token is cut to read when the user granted read only", async () => {
    const carol = seedUser("Carol");
    grant(carol, ["offline_access", MCP_READ_SCOPE]);
    const client = await connect(await accessToken(carol, READ_WRITE));
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).not.toContain("add_journal_entry");
    await client.close();
  });

  it("an API key gets write tools only when created with write access", async () => {
    const readKey = createAppKey({ userId: alice, name: "read" }).key;
    const writeKey = createAppKey({ userId: alice, name: "write", write: true }).key;
    const r = await connect(readKey);
    expect((await r.listTools()).tools.map((t) => t.name)).not.toContain("add_to_plan");
    await r.close();
    const w = await connect(writeKey);
    expect((await w.listTools()).tools.map((t) => t.name)).toContain("add_to_plan");
    await w.close();
  });
});

describe("journal writes", () => {
  it("adds to the caller's journal, logs it, and undoes it exactly once", async () => {
    const client = await connect(await accessToken(alice, READ_WRITE));
    const res = await client.callTool({
      name: "add_journal_entry",
      arguments: { kind: "decision", title: "Rebalance", body: "Move 5% to bonds." },
    });
    expect(res.isError).toBeFalsy();
    expect(text(res)).toContain("undo");
    const { id, changeId } = data(res) as { id: number; changeId: string };
    expect(asUser(alice, () => getJournalEntry(id))?.title).toBe("Rebalance");
    expect(asUser(bob, () => getJournalEntry(id))).toBeUndefined();

    const changes = asUser(alice, () => listChanges(alice).changes);
    expect(changes[0]).toMatchObject({
      id: changeId,
      clientLabel: "Write Test App",
      tool: "add_journal_entry",
    });
    expect(asUser(bob, () => listChanges(bob).changes)).toHaveLength(0);

    expect(asUser(bob, () => undoChange(bob, changeId))).toMatchObject({
      ok: false,
      error: "not_found",
    });
    expect(asUser(alice, () => undoChange(alice, changeId))).toEqual({ ok: true });
    expect(asUser(alice, () => getJournalEntry(id))).toBeUndefined();
    expect(asUser(alice, () => undoChange(alice, changeId))).toMatchObject({
      error: "already_undone",
    });
    await client.close();
  });

  it("refuses to undo an entry the user pinned since", async () => {
    const client = await connect(await accessToken(alice, READ_WRITE));
    const res = await client.callTool({
      name: "add_journal_entry",
      arguments: { kind: "note", body: "keep" },
    });
    const { id, changeId } = data(res) as { id: number; changeId: string };
    asUser(alice, () => updateJournalEntry(id, { pinned: true }));
    expect(asUser(alice, () => undoChange(alice, changeId))).toMatchObject({
      error: "changed_since",
    });
    expect(asUser(alice, () => getJournalEntry(id))).toBeDefined();
    await client.close();
  });

  it("refuses to undo an entry the user edited since", async () => {
    const client = await connect(await accessToken(alice, READ_WRITE));
    const res = await client.callTool({
      name: "add_journal_entry",
      arguments: { kind: "note", body: "draft" },
    });
    const { id, changeId } = data(res) as { id: number; changeId: string };
    asUser(alice, () => updateJournalEntry(id, { body: "my own words" }));
    expect(asUser(alice, () => undoChange(alice, changeId))).toMatchObject({
      error: "changed_since",
    });
    expect(asUser(alice, () => getJournalEntry(id))?.body).toBe("my own words");
    await client.close();
  });
});

describe("plan writes", () => {
  it("adds a line and undoes in reverse order only", async () => {
    const client = await connect(await accessToken(alice, READ_WRITE));
    const first = data(
      await client.callTool({
        name: "add_to_plan",
        arguments: { section: "Principles", line: "Fees under 0.5%" },
      }),
    ).changeId as string;
    const second = data(
      await client.callTool({
        name: "add_to_plan",
        arguments: { section: "Risk", line: "Max 10% in one fund" },
      }),
    ).changeId as string;
    const plan = asUser(alice, () => getPlan()?.markdown ?? "");
    expect(plan).toContain("- Fees under 0.5%");
    expect(plan).toContain("## Risk\n- Max 10% in one fund");
    expect(asUser(bob, () => getPlan()?.markdown)).not.toContain("Fees under");

    expect(asUser(alice, () => undoChange(alice, first))).toMatchObject({ error: "changed_since" });
    expect(asUser(alice, () => undoChange(alice, second))).toEqual({ ok: true });
    expect(asUser(alice, () => undoChange(alice, first))).toEqual({ ok: true });
    expect(asUser(alice, () => getPlan()?.markdown)).toBe("## Principles\n- Stay the course\n");
    await client.close();
  });
});

describe("transaction writes", () => {
  const buy = {
    tradeDate: "2026-11-02",
    kind: "buy",
    ticker: "EXAMPLE-FUND-A",
    amount: 1000,
    units: 10,
  };

  it("records a batch in the caller's portfolio and undoes the whole batch", async () => {
    const client = await connect(await accessToken(alice, READ_WRITE));
    const res = await client.callTool({
      name: "record_transactions",
      arguments: {
        portfolio: "Alice-Portfolio",
        transactions: [buy, { ...buy, tradeDate: "2026-11-03" }],
      },
    });
    expect(res.isError, text(res)).toBeFalsy();
    const { changeId, count } = data(res) as { changeId: string; count: number };
    expect(count).toBe(2);
    const bucket = `bucket-${alice}`;
    expect(asUser(alice, () => listTransactionsByBucket(bucket))).toHaveLength(2);
    expect(asUser(alice, () => undoChange(alice, changeId))).toEqual({ ok: true });
    expect(asUser(alice, () => listTransactionsByBucket(bucket))).toHaveLength(0);
    await client.close();
  });

  it("can't write into another user's portfolio, and doesn't reveal theirs", async () => {
    const client = await connect(await accessToken(alice, READ_WRITE));
    const res = await client.callTool({
      name: "record_transactions",
      arguments: { portfolio: `bucket-${bob}`, transactions: [buy] },
    });
    expect(res.isError).toBe(true);
    expect(text(res)).toContain("Alice-Portfolio");
    expect(text(res)).not.toContain("Bob-Portfolio");
    expect(asUser(bob, () => listTransactionsByBucket(`bucket-${bob}`))).toHaveLength(0);
    await client.close();
  });

  it("refuses tickers a broker connection already syncs into that portfolio", async () => {
    const bucket = `bucket-${alice}`;
    asUser(alice, () =>
      insertTransactions([
        {
          bucketId: bucket,
          ticker: "EXAMPLE-FUND-A",
          kind: "buy",
          tradeDate: "2026-10-01",
          units: 5,
          amount: -500,
          source: "Example Broker",
          externalId: `ext-${randomUUID()}`,
          quoteSource: "market",
          tradeCurrency: "THB",
          fxToThb: 1,
        },
      ]),
    );
    const client = await connect(await accessToken(alice, READ_WRITE));
    const res = await client.callTool({
      name: "record_transactions",
      arguments: { portfolio: "Alice", transactions: [buy] },
    });
    expect(res.isError).toBe(true);
    expect(text(res)).toContain("Example Broker");
    expect(asUser(alice, () => listTransactionsByBucket(bucket))).toHaveLength(1);
    await client.close();
  });

  /** A security held under `old` in alice's portfolio, since renamed to a new symbol. */
  function renamedSecurity(broker?: string) {
    const id = randomUUID().slice(0, 8).toUpperCase();
    const old = `EXOLD${id}`;
    const renamed = `EXNEW${id}`;
    const figi = `BBG-EXAMPLE-${id}`;
    const security = { name: "Example Renamed Corp", securityType: "stock" as const, figi };
    marketDb
      .insert(usSecurities)
      .values({ symbol: old, ...security })
      .run();
    asUser(alice, () =>
      insertTransactions([
        {
          bucketId: `bucket-${alice}`,
          ticker: old,
          kind: "buy",
          tradeDate: "2026-10-01",
          units: 10,
          amount: -1000,
          quoteSource: "market",
          tradeCurrency: "THB",
          fxToThb: 1,
          ...(broker ? { source: broker, externalId: `ext-${randomUUID()}` } : {}),
        },
      ]),
    );
    marketDb
      .update(usSecurities)
      .set({ status: "delisted" })
      .where(eq(usSecurities.symbol, old))
      .run();
    marketDb
      .insert(usSecurities)
      .values({ symbol: renamed, ...security })
      .run();
    return { old, renamed };
  }

  it("records a renamed security under the code the portfolio holds it under, and says so", async () => {
    const { old, renamed } = renamedSecurity();
    const client = await connect(await accessToken(alice, READ_WRITE));
    const res = await client.callTool({
      name: "record_transactions",
      arguments: {
        portfolio: "Alice",
        transactions: [{ ...buy, kind: "sell", ticker: renamed, amount: 400, units: 4 }],
      },
    });
    expect(res.isError, text(res)).toBeFalsy();
    expect(data(res).recordedUnder).toEqual([{ ticker: renamed, recordedAs: old }]);
    expect(text(res)).toContain(`${renamed} under ${old}`);
    const bucket = `bucket-${alice}`;
    expect(asUser(alice, () => listTransactionsByBucket(bucket)).map((t) => t.ticker)).toEqual([
      old,
      old,
    ]);
    const [held] = asUser(alice, () => listHoldings(bucket));
    expect(held).toMatchObject({ ticker: renamed, ledgerTicker: old, units: 6 });
    await client.close();
  });

  it("refuses a renamed security's new symbol when a broker syncs it under the old one", async () => {
    const { renamed } = renamedSecurity("Example Broker");
    const client = await connect(await accessToken(alice, READ_WRITE));
    const res = await client.callTool({
      name: "record_transactions",
      arguments: { portfolio: "Alice", transactions: [{ ...buy, ticker: renamed }] },
    });
    expect(res.isError).toBe(true);
    expect(text(res)).toContain(`${renamed} (synced from Example Broker)`);
    expect(asUser(alice, () => listTransactionsByBucket(`bucket-${alice}`))).toHaveLength(1);
    await client.close();
  });

  /** A code a closed fund used until 2024-09-30 and a live fund has used since. */
  function reusedCode() {
    const id = randomUUID().slice(0, 8).toUpperCase();
    const code = `EXAMPLE-RE${id}`;
    const [closed, live] = [`P-CLOSED-${id}`, `P-LIVE-${id}`];
    marketDb
      .insert(fundCatalog)
      .values([
        {
          projId: closed,
          abbrName: code,
          englishName: "Example Closed Fund",
          status: "inactive",
          initDate: "2020-01-01",
          cancelDate: "2024-09-30",
        },
        {
          projId: live,
          abbrName: code,
          englishName: "Example Live Fund",
          status: "active",
          initDate: "2024-11-01",
        },
      ])
      .run();
    marketDb
      .insert(fundShareClasses)
      .values([{ projId: live, className: "main", ticker: code }])
      .run();
    return { code, closed, live };
  }

  it("links a past trade under a reused code to the closed fund and says so", async () => {
    const { code, closed, live } = reusedCode();
    const client = await connect(await accessToken(alice, READ_WRITE));
    const res = await client.callTool({
      name: "record_transactions",
      arguments: {
        portfolio: "Alice",
        transactions: [{ ...buy, ticker: code, tradeDate: "2022-03-01" }],
      },
    });
    expect(res.isError, text(res)).toBeFalsy();
    expect(data(res).linkedTo).toMatchObject([
      { ticker: code, projId: closed, by: "date", otherFunds: [{ projId: live }] },
    ]);
    expect(text(res)).toContain(
      `${code} is linked to Example Closed Fund (Closed Sep 30, 2024), by the trade dates.`,
    );
    await client.close();
  });

  it("refuses a picked fund that never used the code, recording nothing", async () => {
    const { code } = reusedCode();
    const client = await connect(await accessToken(alice, READ_WRITE));
    const res = await client.callTool({
      name: "record_transactions",
      arguments: {
        portfolio: "Alice",
        transactions: [{ ...buy, ticker: code, fundProjId: "P-NOT-THIS-CODE" }],
      },
    });
    expect(res.isError).toBe(true);
    expect(text(res)).toContain("Nothing was recorded.");
    expect(
      asUser(alice, () => listTransactionsByBucket(`bucket-${alice}`)).filter(
        (t) => t.ticker === code,
      ),
    ).toEqual([]);
    await client.close();
  });

  it("says why a pick the data rules out was refused, recording nothing", async () => {
    const { code, closed, live } = reusedCode();
    const client = await connect(await accessToken(alice, READ_WRITE));
    const first = await client.callTool({
      name: "record_transactions",
      arguments: { portfolio: "Alice", transactions: [{ ...buy, ticker: code }] },
    });
    expect(first.isError, text(first)).toBeFalsy();
    // The live fund opened after this date.
    const res = await client.callTool({
      name: "record_transactions",
      arguments: {
        portfolio: "Alice",
        transactions: [{ ...buy, ticker: code, tradeDate: "2022-03-01", fundProjId: live }],
      },
    });
    expect(res.isError).toBe(true);
    expect(text(res)).toContain(`so it can't be the fund of ${code}`);
    expect(text(res)).toContain("Nothing was recorded.");
    // The closed fund was open then: its own position beside the live one.
    const second = await client.callTool({
      name: "record_transactions",
      arguments: {
        portfolio: "Alice",
        transactions: [{ ...buy, ticker: code, tradeDate: "2022-03-01", fundProjId: closed }],
      },
    });
    expect(second.isError, text(second)).toBeFalsy();
    expect(
      asUser(alice, () => listTransactionsByBucket(`bucket-${alice}`)).filter(
        (t) => t.ticker === code,
      ),
    ).toHaveLength(2);
    await client.close();
  });

  it("refuses to undo a batch after one of its rows was edited", async () => {
    const client = await connect(await accessToken(alice, READ_WRITE));
    const res = await client.callTool({
      name: "record_transactions",
      arguments: { portfolio: "Alice", transactions: [buy] },
    });
    const { changeId, ids } = data(res) as { changeId: string; ids: number[] };
    const bucket = `bucket-${alice}`;
    asUser(alice, () => updateTransaction(ids[0], [bucket], { amount: -2000 }));
    expect(asUser(alice, () => undoChange(alice, changeId))).toMatchObject({
      error: "changed_since",
    });
    expect(asUser(alice, () => listTransactionsByBucket(bucket))).toHaveLength(1);
    await client.close();
  });
});

describe("recording a cash account", () => {
  // Synthetic: a made-up listed symbol that a careless cash row could collide with,
  // and a listed symbol that is also a currency code (XTS is ISO's test code).
  const LISTED = "EXCASHX";
  const LISTED_CODE = "XTS";
  beforeAll(() => {
    marketDb
      .insert(usSecurities)
      .values([
        { symbol: LISTED, name: "Example Leveraged ETF", securityType: "etf" },
        { symbol: LISTED_CODE, name: "Example Test Corp", securityType: "stock" },
      ])
      .onConflictDoNothing()
      .run();
  });
  beforeEach(() => {
    fxLookups.length = 0;
  });
  const usdBalance = {
    tradeDate: "2026-11-02",
    kind: "cash_balance",
    tradeCurrency: "usd",
    units: 1000,
    fxToThb: 34,
    value: 34_000,
    amount: 0,
  };

  it("records a cash event as cash, named as typed, even when a listed symbol shares the name", async () => {
    const client = await connect(await accessToken(alice, READ_WRITE));
    const res = await client.callTool({
      name: "record_transactions",
      // No quoteSource: a cash event defaults to a cash account, never a security.
      arguments: { portfolio: "Alice", transactions: [{ ...usdBalance, ticker: LISTED }] },
    });
    expect(res.isError, text(res)).toBeFalsy();
    expect((data(res).warnings as string[]).join(" ")).toContain(LISTED);
    expect(text(res)).toContain("Check:");
    const bucket = `bucket-${alice}`;
    const [row] = asUser(alice, () => listTransactionsByBucket(bucket));
    expect(row).toMatchObject({ ticker: LISTED, quoteSource: "cash", tradeCurrency: "USD" });
    // A rate the call gave is kept as given; nothing is filled in.
    expect(row.fxToThb).toBe(34);
    expect(data(res).filledRates).toBeUndefined();
    const [held] = asUser(alice, () => listHoldings(bucket));
    expect(held).toMatchObject({ ticker: LISTED, quoteSource: "cash", assetClass: "cash" });
    expect(held.englishName).not.toContain("Leveraged");
    await client.close();
  });

  it("refuses a cash event routed to a market source", async () => {
    const client = await connect(await accessToken(alice, READ_WRITE));
    const res = await client.callTool({
      name: "record_transactions",
      arguments: {
        portfolio: "Alice",
        transactions: [{ ...usdBalance, ticker: "Example USD account", quoteSource: "market" }],
      },
    });
    expect(res.isError).toBe(true);
    expect(text(res)).toContain("quoteSource");
    expect(asUser(alice, () => listTransactionsByBucket(`bucket-${alice}`))).toHaveLength(0);
    await client.close();
  });

  it("fills in the day's rate, and a cash row's baht figure, when the row gives none", async () => {
    const client = await connect(await accessToken(alice, READ_WRITE));
    const res = await client.callTool({
      name: "record_transactions",
      arguments: {
        portfolio: "Alice",
        transactions: [
          {
            tradeDate: "2026-11-02",
            kind: "cash_balance",
            ticker: "Example USD account",
            tradeCurrency: "USD",
            units: 1000,
            amount: 0,
          },
          {
            tradeDate: "2026-11-02",
            kind: "deposit",
            ticker: "Example USD account",
            tradeCurrency: "USD",
            units: 200,
            amount: 0,
          },
          // A trade keeps the baht amount it gave; only its rate is filled.
          {
            tradeDate: "2026-11-02",
            kind: "buy",
            ticker: "EXAMPLE-US-ETF",
            tradeCurrency: "USD",
            units: 2,
            amount: 7000,
          },
        ],
      },
    });
    expect(res.isError, text(res)).toBeFalsy();
    expect(text(res)).toContain("USD on 2026-11-02: ฿34.5");
    expect(data(res).filledRates).toEqual([{ currency: "USD", date: "2026-11-02", rate: 34.5 }]);
    const rows = asUser(alice, () => listTransactionsByBucket(`bucket-${alice}`));
    const byKind = new Map(rows.map((r) => [r.kind, r]));
    expect(byKind.get("cash_balance")).toMatchObject({ fxToThb: 34.5, value: 34_500, units: 1000 });
    expect(byKind.get("deposit")).toMatchObject({ fxToThb: 34.5, amount: -6900, units: 200 });
    expect(byKind.get("buy")).toMatchObject({ fxToThb: 34.5, amount: -7000 });
    await client.close();
  });

  it("refuses a foreign cash event when no rate is found or its native amount is missing", async () => {
    const client = await connect(await accessToken(alice, READ_WRITE));
    const { fxToThb: _rate, ...noRate } = { ...usdBalance, tradeCurrency: "XAF" };
    const { fxToThb: _r, ...notACode } = { ...usdBalance, tradeCurrency: "NOTACODE" };
    const { units: _units, ...noUnits } = usdBalance;
    for (const row of [noRate, notACode, noUnits]) {
      const res = await client.callTool({
        name: "record_transactions",
        arguments: {
          portfolio: "Alice",
          transactions: [{ ...row, ticker: "Example USD account" }],
        },
      });
      expect(res.isError).toBe(true);
      if (row === noRate) expect(text(res)).toContain("XAF on 2026-11-02");
    }
    // Only a currency the free rate source publishes is looked up.
    expect(fxLookups.flat()).not.toContain("NOTACODE");
    expect(fxLookups.flat()).not.toContain("XAF");
    expect(asUser(alice, () => listTransactionsByBucket(`bucket-${alice}`))).toHaveLength(0);
    await client.close();
  });

  it("fills the baht figure from a rate the call gave, for a deposit and a withdrawal", async () => {
    const client = await connect(await accessToken(alice, READ_WRITE));
    const account = { ticker: "Example USD account", tradeCurrency: "USD", fxToThb: 34, amount: 0 };
    const res = await client.callTool({
      name: "record_transactions",
      arguments: {
        portfolio: "Alice",
        transactions: [
          { ...account, tradeDate: "2026-11-02", kind: "deposit", units: 1000 },
          { ...account, tradeDate: "2026-11-09", kind: "withdraw", units: 200 },
        ],
      },
    });
    expect(res.isError, text(res)).toBeFalsy();
    expect(fxLookups).toHaveLength(0);
    expect(data(res).filledRates).toBeUndefined();
    const rows = asUser(alice, () => listTransactionsByBucket(`bucket-${alice}`));
    const byKind = new Map(rows.map((r) => [r.kind, r]));
    // The deposit is new money in, the withdrawal money out: never 0, so neither
    // reads as a gain or a loss.
    expect(byKind.get("deposit")).toMatchObject({ fxToThb: 34, units: 1000, amount: -34_000 });
    expect(byKind.get("withdraw")).toMatchObject({ fxToThb: 34, units: 200, amount: 6800 });
    await client.close();
  });

  it("keeps a deposit's or withdrawal's stated baht figure, and refuses a negative one", async () => {
    const client = await connect(await accessToken(alice, READ_WRITE));
    const account = { ticker: "Example USD account", tradeCurrency: "USD", fxToThb: 34 };
    const res = await client.callTool({
      name: "record_transactions",
      arguments: {
        portfolio: "Alice",
        transactions: [
          // The baht actually paid, spread included: not units × rate.
          { ...account, tradeDate: "2026-11-02", kind: "deposit", units: 1000, amount: 34_500 },
          { ...account, tradeDate: "2026-11-09", kind: "withdraw", units: 200, amount: 6700 },
        ],
      },
    });
    expect(res.isError, text(res)).toBeFalsy();
    const rows = asUser(alice, () => listTransactionsByBucket(`bucket-${alice}`));
    const byKind = new Map(rows.map((r) => [r.kind, r]));
    expect(byKind.get("deposit")).toMatchObject({ units: 1000, amount: -34_500 });
    expect(byKind.get("withdraw")).toMatchObject({ units: 200, amount: 6700 });

    // A signed amount never reaches the builder: amounts are magnitudes.
    const negative = await client.callTool({
      name: "record_transactions",
      arguments: {
        portfolio: "Alice",
        transactions: [
          { ...account, tradeDate: "2026-11-16", kind: "deposit", units: 1000, amount: -34_500 },
        ],
      },
    });
    expect(negative.isError).toBe(true);
    expect(asUser(alice, () => listTransactionsByBucket(`bucket-${alice}`))).toHaveLength(2);
    await client.close();
  });

  it("looks up at most three currencies a call, in one lookup", async () => {
    const client = await connect(await accessToken(alice, READ_WRITE));
    const row = (tradeCurrency: string) => ({
      tradeDate: "2026-11-02",
      kind: "deposit",
      ticker: `Example ${tradeCurrency} account`,
      tradeCurrency,
      units: 100,
      amount: 0,
    });
    const res = await client.callTool({
      name: "record_transactions",
      arguments: {
        portfolio: "Alice",
        transactions: ["USD", "EUR", "GBP", "JPY"].map(row),
      },
    });
    expect(res.isError).toBe(true);
    expect(text(res)).toContain("JPY on 2026-11-02");
    expect(fxLookups).toEqual([["USD", "EUR", "GBP"]]);
    expect(asUser(alice, () => listTransactionsByBucket(`bucket-${alice}`))).toHaveLength(0);
    await client.close();
  });

  it("doesn't look a rate up for a call the write checks refuse", async () => {
    const client = await connect(await accessToken(alice, READ_WRITE));
    const call = {
      name: "record_transactions",
      arguments: {
        portfolio: "Alice",
        transactions: [
          {
            tradeDate: "2026-11-02",
            kind: "deposit",
            ticker: "Example USD account",
            tradeCurrency: "USD",
            units: 100,
            amount: 0,
          },
        ],
      },
    };
    expect((await client.callTool(call)).isError).toBeFalsy();
    expect(fxLookups).toHaveLength(1);
    // The same call again is a retry: refused before any lookup.
    const again = await client.callTool(call);
    expect(text(again)).toContain("Already done");
    expect(fxLookups).toHaveLength(1);
    await client.close();
  });

  it("closes a foreign account at a zero balance without units", async () => {
    const client = await connect(await accessToken(alice, READ_WRITE));
    const { units: _units, ...zero } = { ...usdBalance, value: 0 };
    const res = await client.callTool({
      name: "record_transactions",
      arguments: { portfolio: "Alice", transactions: [{ ...zero, ticker: "Example USD account" }] },
    });
    expect(res.isError, text(res)).toBeFalsy();
    await client.close();
  });

  it("warns when a security's ticker is a currency code", async () => {
    const client = await connect(await accessToken(alice, READ_WRITE));
    const res = await client.callTool({
      name: "record_transactions",
      arguments: {
        portfolio: "Alice",
        transactions: [{ tradeDate: "2026-11-02", kind: "buy", ticker: "USD", amount: 1000 }],
      },
    });
    expect(res.isError, text(res)).toBeFalsy();
    expect((data(res).warnings as string[]).join(" ")).toContain("currency code");
    await client.close();
  });

  it("doesn't warn about a listed security whose symbol is also a currency code", async () => {
    const client = await connect(await accessToken(alice, READ_WRITE));
    const res = await client.callTool({
      name: "record_transactions",
      arguments: {
        portfolio: "Alice",
        transactions: [{ tradeDate: "2026-11-02", kind: "buy", ticker: LISTED_CODE, amount: 1000 }],
      },
    });
    expect(res.isError, text(res)).toBeFalsy();
    expect(data(res).warnings).toBeUndefined();
    await client.close();
  });
});

describe("write limits", () => {
  it("doesn't count failed writes", async () => {
    const client = await connect(await accessToken(alice, READ_WRITE));
    for (let i = 0; i < MCP_WRITE_RATE_LIMIT.limit + 5; i++) {
      await client.callTool({
        name: "record_transactions",
        arguments: {
          portfolio: "no-such-portfolio",
          transactions: [{ tradeDate: "2026-11-02", kind: "buy", ticker: "X", amount: 1 }],
        },
      });
    }
    const ok = await client.callTool({
      name: "add_journal_entry",
      arguments: { kind: "note", body: "still allowed" },
    });
    expect(ok.isError).toBeFalsy();
    await client.close();
  });

  it("caps writes per user per minute, across all of their apps", async () => {
    // The per-app hourly budget equals the burst limit, so spread the calls
    // over two apps: the burst guard counts the user, not the app.
    const viaToken = await connect(await accessToken(alice, READ_WRITE));
    const viaKey = await connect(
      createAppKey({ userId: alice, name: "second", access: "add" }).key,
    );
    let last: unknown;
    for (let i = 0; i <= MCP_WRITE_RATE_LIMIT.limit; i++) {
      last = await (i % 2 ? viaKey : viaToken).callTool({
        name: "add_journal_entry",
        arguments: { kind: "note", body: `n${i}` },
      });
    }
    expect((last as { isError?: boolean }).isError).toBe(true);
    expect(text(last)).toContain("Write limit");
    await viaToken.close();
    await viaKey.close();
  });
});

describe("retried writes", () => {
  const buy = {
    tradeDate: "2026-11-02",
    kind: "buy",
    ticker: "EXAMPLE-FUND-A",
    amount: 1000,
    units: 10,
  };

  it("returns the first result for an identical journal entry instead of adding it twice", async () => {
    const client = await connect(await accessToken(alice, READ_WRITE));
    const args = { kind: "note", title: "Retry", body: "Only once, please." };
    const first = await client.callTool({ name: "add_journal_entry", arguments: args });
    const again = await client.callTool({ name: "add_journal_entry", arguments: { ...args } });
    expect(again.isError).toBeFalsy();
    expect(text(again)).toContain("Nothing was added again");
    expect(data(again)).toEqual({ changeId: data(first).changeId, duplicate: true });
    expect(asUser(alice, () => listChanges(alice, { limit: 10 }).changes)).toHaveLength(1);
    await client.close();
  });

  it("records an identical transaction batch twice only with allowDuplicate", async () => {
    const client = await connect(await accessToken(alice, READ_WRITE));
    const args = { portfolio: "Alice-Portfolio", transactions: [buy] };
    await client.callTool({ name: "record_transactions", arguments: args });
    const retry = await client.callTool({ name: "record_transactions", arguments: args });
    expect(text(retry)).toContain("allowDuplicate");
    const bucket = `bucket-${alice}`;
    expect(asUser(alice, () => listTransactionsByBucket(bucket))).toHaveLength(1);
    const real = await client.callTool({
      name: "record_transactions",
      arguments: { ...args, allowDuplicate: true },
    });
    expect(real.isError, text(real)).toBeFalsy();
    expect(asUser(alice, () => listTransactionsByBucket(bucket))).toHaveLength(2);
    await client.close();
  });

  it("applies a repeat once the first change was undone", async () => {
    const client = await connect(await accessToken(alice, READ_WRITE));
    const args = { section: "Principles", line: "Rebalance yearly" };
    const first = await client.callTool({ name: "add_to_plan", arguments: args });
    expect(asUser(alice, () => undoChange(alice, String(data(first).changeId)))).toEqual({
      ok: true,
    });
    const again = await client.callTool({ name: "add_to_plan", arguments: args });
    expect(data(again).duplicate).toBeUndefined();
    expect(asUser(alice, () => getPlan()?.markdown)).toContain("Rebalance yearly");
    await client.close();
  });
});

describe("write input", () => {
  it("refuses line breaks in a plan section or line", async () => {
    const client = await connect(await accessToken(alice, READ_WRITE));
    for (const args of [
      { section: "Principles\n## Injected", line: "x" },
      { section: "Principles", line: "first\r\n## Injected" },
    ]) {
      const res = await client.callTool({ name: "add_to_plan", arguments: args });
      expect(res.isError).toBe(true);
    }
    expect(asUser(alice, () => getPlan()?.markdown)).not.toContain("Injected");
    await client.close();
  });

  it("keeps known input problems and hides unexpected errors", async () => {
    const client = await connect(await accessToken(alice, READ_WRITE));
    const known = await client.callTool({
      name: "record_transactions",
      arguments: {
        portfolio: "no-such-portfolio",
        transactions: [{ tradeDate: "2026-11-02", kind: "buy", ticker: "X", amount: 1 }],
      },
    });
    expect(text(known)).toContain("No single portfolio matches");

    // Break the change log so the write itself throws an internal error.
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    appSqlite.exec("ALTER TABLE mcp_change RENAME TO mcp_change_hidden");
    try {
      const res = await client.callTool({
        name: "add_journal_entry",
        arguments: { kind: "note", body: "will fail" },
      });
      expect(res.isError).toBe(true);
      expect(text(res)).toContain("nothing was saved");
      expect(text(res)).not.toMatch(/mcp_change|SQLITE|no such table/i);
    } finally {
      appSqlite.exec("ALTER TABLE mcp_change_hidden RENAME TO mcp_change");
      error.mockRestore();
    }
    await client.close();
  });
});
