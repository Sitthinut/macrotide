// check_account and save_account_check over MCP: who gets each, a missed buy found,
// fixed and matched end to end, what read_portfolio then says, and exact undo.
// Synthetic figures only.
import { randomUUID } from "node:crypto";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { POST } from "@/app/mcp/route";
import type { PortfolioOutput } from "@/lib/advisor/shape";
import { auth } from "@/lib/auth";
import { mcpResource } from "@/lib/auth/base-url";
import { appDb, appSqlite, marketDb, marketSqlite } from "@/lib/db/client";
import { type DbContext, runWithDbContext } from "@/lib/db/context";
import { accountCheckStatuses } from "@/lib/db/queries/account-checks";
import { createBucket } from "@/lib/db/queries/buckets";
import { insertTransactions, listTransactionsByBucket } from "@/lib/db/queries/transactions";
import { oauthClient, oauthConsent, user as userTable } from "@/lib/db/schema";
import { listChanges, undoChange } from "@/lib/mcp/changes";
import { MCP_EDIT_SCOPE, MCP_READ_SCOPE, MCP_WRITE_SCOPE } from "@/lib/mcp/scopes";
import type { CheckResult, PortfolioCheck } from "@/lib/portfolio/account-check";

const CLIENT_ID = "https://client.example/oauth/account-check-test.json";
const READ = `offline_access ${MCP_READ_SCOPE}`;
const READ_WRITE = `${READ} ${MCP_WRITE_SCOPE}`;
const A = "EXAMPLE-FUND-A";
const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);
const TODAY = daysAgo(0);

function ownerCtx(userId: string): DbContext {
  return { appDb, appSqlite, marketDb, marketSqlite, isDemo: false, sessionId: "owner", userId };
}
const asUser = <T>(userId: string, fn: () => T) => runWithDbContext(ownerCtx(userId), fn) as T;
const bucketOf = (userId: string) => `bucket-${userId}`;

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
      id: bucketOf(id),
      name: `${label}-Portfolio`,
      typeLabel: "Free",
      icon: "○",
      color: "#3b82f6",
      brokerage: "EXAMPLE",
    });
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
  const client = new Client({ name: "account-check-test", version: "1.0.0" });
  await client.connect(transport);
  return client;
}

const text = (r: unknown) =>
  ((r as { content?: { text?: string }[] }).content ?? []).map((c) => c.text ?? "").join("\n");
const data = <T = Record<string, unknown>>(r: unknown) =>
  (r as { structuredContent?: unknown }).structuredContent as T;
const isError = (r: unknown) => Boolean((r as { isError?: boolean }).isError);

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
      name: "Account Check Test App",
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
  for (const id of [alice, bob])
    grant(id, ["offline_access", MCP_READ_SCOPE, MCP_WRITE_SCOPE, MCP_EDIT_SCOPE]);
  asUser(alice, () =>
    insertTransactions([
      {
        bucketId: bucketOf(alice),
        ticker: A,
        kind: "buy",
        tradeDate: daysAgo(90),
        units: 100,
        amount: -1000,
        quoteSource: "market",
      },
    ]),
  );
});

async function call(
  userId: string,
  name: string,
  args: Record<string, unknown>,
  scope = READ_WRITE,
) {
  const client = await connect(await accessToken(userId, scope));
  const res = await client.callTool({ name, arguments: args });
  await client.close();
  return res;
}
const figures = (units: number, over: Record<string, unknown> = {}) => ({
  portfolio: "Alice-Portfolio",
  asOf: TODAY,
  complete: true,
  holdings: [{ code: A, units }],
  ...over,
});
const save = (units: number, over: Record<string, unknown> = {}) =>
  call(alice, "save_account_check", { ...figures(units), figuresFrom: "screenshot", ...over });
const statusOf = async () =>
  data<PortfolioOutput>(await call(alice, "read_portfolio", { detail: "full" })).accountChecks?.[0];
const changes = () => asUser(alice, () => listChanges(alice).changes);

describe("account checks over MCP", () => {
  it("lets a read-only connection compare, and only one that can add save", async () => {
    const client = await connect(await accessToken(alice, READ));
    const names = (await client.listTools()).tools.map((t) => t.name);
    await client.close();
    expect(names).toContain("check_account");
    expect(names).not.toContain("save_account_check");
    const res = await call(alice, "check_account", { ...figures(100), detail: "full" }, READ);
    expect(data<CheckResult>(res).matched).toMatchObject([{ name: A }]);
    expect(text(res)).not.toContain("save_account_check");
    expect(changes()).toEqual([]);
  });

  it("finds a missed buy, and matches once it is recorded", async () => {
    expect(text(await call(alice, "read_portfolio", {}))).toContain(
      "Alice-Portfolio: never matched",
    );

    const first = await call(alice, "check_account", figures(125));
    expect(text(first)).toContain("the record has 100 units, the broker or bank shows 125 units");
    expect(text(first)).toContain("A buy or a switch in of 25 units");
    expect(changes()).toEqual([]);
    expect(asUser(alice, () => listTransactionsByBucket(bucketOf(alice)))).toHaveLength(1);

    const fixed = await call(alice, "record_transactions", {
      portfolio: "Alice-Portfolio",
      transactions: [
        {
          tradeDate: daysAgo(20),
          kind: "buy",
          ticker: A,
          units: 25,
          amount: 300,
          quoteSource: "market",
        },
      ],
    });
    expect(isError(fixed)).toBe(false);

    const saved = await save(125);
    expect(isError(saved)).toBe(false);
    expect(data<{ status: PortfolioCheck }>(saved).status).toMatchObject({
      status: "matched",
      lastMatched: TODAY,
    });
    expect(text(await call(alice, "read_portfolio", {}))).toContain(
      `Alice-Portfolio: matched, figures from ${TODAY}`,
    );
  });

  it("lets a bank balance be updated to match, and saves it", async () => {
    const cash = (units: number, tradeDate: string) =>
      call(alice, "record_transactions", {
        portfolio: "Alice-Portfolio",
        transactions: [{ tradeDate, kind: "cash_balance", ticker: "Savings", units, amount: 0 }],
      });
    const balance = {
      ...figures(0, { holdings: [], complete: false }),
      cash: [{ account: "Savings", balance: 5600 }],
    };
    await cash(5000, daysAgo(40));
    expect(text(await call(alice, "check_account", balance))).toContain(
      "A bank account is kept by its balance",
    );
    await cash(5600, TODAY);
    const saved = await call(alice, "save_account_check", { ...balance, figuresFrom: "typed" });
    expect(data<{ status: PortfolioCheck }>(saved).status.parts).toContainEqual(
      expect.objectContaining({ name: "Savings", status: "matched", figuresFrom: "typed" }),
    );
  });

  it("logs a saved check and undoes it exactly", async () => {
    await save(100);
    const [change] = changes();
    expect(change).toMatchObject({
      tool: "save_account_check",
      summary: `Checked "Alice-Portfolio" against figures from ${TODAY}: 1 matched`,
      detail: { action: "add", items: [{ label: `${A} · Matched · ${TODAY}` }] },
    });
    expect((await statusOf())?.status).toBe("matched");
    expect(asUser(bob, () => undoChange(bob, change.id)).ok).toBe(false);
    expect(asUser(alice, () => undoChange(alice, change.id))).toEqual({ ok: true });
    expect((await statusOf())?.status).toBe("never");
    expect(asUser(alice, () => listTransactionsByBucket(bucketOf(alice)))).toHaveLength(1);
  });

  it("loses the match when the entry behind it is undone", async () => {
    await call(alice, "record_transactions", {
      portfolio: "Alice-Portfolio",
      transactions: [{ tradeDate: daysAgo(20), kind: "buy", ticker: A, units: 25, amount: 300 }],
    });
    await save(125);
    const recorded = changes().find((c) => c.tool === "record_transactions");
    expect(asUser(alice, () => undoChange(alice, recorded?.id ?? ""))).toEqual({ ok: true });
    expect(await statusOf()).toMatchObject({ status: "changed", lastMatched: null });
  });

  it("treats a repeated save as a retry, but not one after a fix", async () => {
    await save(125);
    expect(data(await save(125))).toMatchObject({ duplicate: true });
    expect(changes()).toHaveLength(1);
    asUser(alice, () =>
      insertTransactions([
        {
          bucketId: bucketOf(alice),
          ticker: A,
          kind: "buy",
          tradeDate: daysAgo(15),
          units: 25,
          amount: -300,
          quoteSource: "market",
        },
      ]),
    );
    expect(data<{ status: PortfolioCheck }>(await save(125)).status.status).toBe("matched");
    expect(changes()).toHaveLength(2);
  });

  it("asks which portfolio when two share a name, and takes the id", async () => {
    asUser(alice, () =>
      createBucket({
        id: `second-${alice}`,
        name: "alice-portfolio",
        typeLabel: "Free",
        icon: "○",
        color: "#3b82f6",
        brokerage: "EXAMPLE",
      }),
    );
    const res = await call(alice, "check_account", figures(100));
    expect(isError(res)).toBe(true);
    expect(text(res)).toContain(bucketOf(alice));
    const byId = await call(alice, "check_account", figures(100, { portfolio: bucketOf(alice) }));
    expect(isError(byId)).toBe(false);
  });

  it("refuses a future date, an impossible one, no figures, and another user's portfolio", async () => {
    for (const bad of [
      figures(100, { asOf: daysAgo(-3) }),
      figures(100, { asOf: "2026-02-31" }),
      figures(100, { complete: false, holdings: [] }),
      figures(100, { portfolio: bucketOf(bob) }),
    ])
      expect(isError(await call(alice, "check_account", bad)), JSON.stringify(bad)).toBe(true);
    const theirs = await call(bob, "save_account_check", {
      ...figures(100, { portfolio: bucketOf(alice) }),
      figuresFrom: "typed",
    });
    expect(isError(theirs)).toBe(true);
    expect(
      asUser(alice, () => accountCheckStatuses([{ id: bucketOf(alice), name: "x" }]))[0].status,
    ).toBe("never");
  });

  it("saves nothing when nothing could be compared", async () => {
    const res = await save(0, {
      holdings: [],
      complete: false,
      cash: [{ account: "Not here", balance: 10 }],
    });
    expect(isError(res)).toBe(true);
    expect(text(res)).toContain("No cash account has this name here");
    expect(changes()).toEqual([]);
  });
});
