// MCP edit and delete: only connections granted macrotide:edit (with write) get
// the tools; they act on the caller's own rows, including ones the user typed
// in; each change logs the rows as they were so undo restores them exactly or
// refuses; balance rows keep their shape; per-app budgets and per-call caps hold.
import { randomUUID } from "node:crypto";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { eq } from "drizzle-orm";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { POST } from "@/app/mcp/route";
import { auth } from "@/lib/auth";
import { mcpResource } from "@/lib/auth/base-url";
import { appDb, appSqlite, marketDb, marketSqlite } from "@/lib/db/client";
import { type DbContext, runWithDbContext } from "@/lib/db/context";
import { createBucket } from "@/lib/db/queries/buckets";
import { listHoldings } from "@/lib/db/queries/holdings";
import { createJournalEntry, getJournalEntry, updateJournalEntry } from "@/lib/db/queries/journal";
import { getPlan, upsertPlan } from "@/lib/db/queries/plan";
import {
  insertTransactions,
  listTransactionsByBucket,
  type Transaction,
  type TransactionInsert,
  updateTransaction,
} from "@/lib/db/queries/transactions";
import { holdings, mcpChange, oauthClient, oauthConsent, user as userTable } from "@/lib/db/schema";
import { createAppKey } from "@/lib/mcp/app-keys";
import { checkBudget, listChanges, sameTxn, undoChange } from "@/lib/mcp/changes";
import { MCP_LIMITS } from "@/lib/mcp/limits";
import { MCP_EDIT_SCOPE, MCP_READ_SCOPE, MCP_WRITE_SCOPE } from "@/lib/mcp/scopes";

const CLIENT_ID = "https://client.example/oauth/edit-test.json";
const EDIT_TOOLS = [
  "edit_transactions",
  "delete_transactions",
  "edit_journal_entry",
  "delete_journal_entries",
  "edit_plan",
  "remove_from_plan",
  "edit_target_model",
  "sort_target_holdings",
  "set_target",
  "set_no_target",
  "set_cash_purpose",
];
const ADD_TOOLS = [
  "add_journal_entry",
  "add_to_plan",
  "record_transactions",
  "create_target_model",
  "save_account_check",
];
const READ_WRITE = `offline_access ${MCP_READ_SCOPE} ${MCP_WRITE_SCOPE}`;
const READ_EDIT = `${READ_WRITE} ${MCP_EDIT_SCOPE}`;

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
    upsertPlan({
      markdown:
        "## Principles\n- Stay the course\n- Index funds only\n\n## Risk\n- Max 25% drawdown\n",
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
  const client = new Client({ name: "edit-test", version: "1.0.0" });
  await client.connect(transport);
  return client;
}

const text = (r: unknown) =>
  ((r as { content?: { text?: string }[] }).content ?? []).map((c) => c.text ?? "").join("\n");
const data = (r: unknown) =>
  (r as { structuredContent?: Record<string, unknown> }).structuredContent ?? {};
const isError = (r: unknown) => Boolean((r as { isError?: boolean }).isError);

/** Ledger rows typed in by hand (no import batch), in the user's own bucket. */
function seedRows(userId: string, rows: Partial<TransactionInsert>[]): Transaction[] {
  return asUser(userId, () =>
    insertTransactions(
      rows.map((r) => ({
        bucketId: bucketOf(userId),
        ticker: "EXAMPLE-FUND-A",
        kind: "buy",
        tradeDate: "2026-01-05",
        amount: -1000,
        units: 10,
        ...r,
      })),
    ),
  );
}

const ledger = (userId: string) => asUser(userId, () => listTransactionsByBucket(bucketOf(userId)));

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
      name: "Edit Test App",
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
  grant(alice, ["offline_access", MCP_READ_SCOPE, MCP_WRITE_SCOPE, MCP_EDIT_SCOPE]);
  grant(bob, ["offline_access", MCP_READ_SCOPE, MCP_WRITE_SCOPE, MCP_EDIT_SCOPE]);
});

describe("who gets the edit tools", () => {
  it("a read-only connection sees neither add nor edit tools", async () => {
    const client = await connect(await accessToken(alice, `offline_access ${MCP_READ_SCOPE}`));
    const names = (await client.listTools()).tools.map((t) => t.name);
    for (const t of [...ADD_TOOLS, ...EDIT_TOOLS]) expect(names).not.toContain(t);
    expect(names).toContain("read_transactions");
    await client.close();
  });

  it("an add-only connection (granted before edit existed) gets no edit tools", async () => {
    const client = await connect(await accessToken(alice, READ_WRITE));
    const names = (await client.listTools()).tools.map((t) => t.name);
    for (const t of ADD_TOOLS) expect(names).toContain(t);
    for (const t of EDIT_TOOLS) expect(names).not.toContain(t);
    await client.close();
  });

  // What an app is told must match what it was granted: consent to add never covered
  // the settings that change drift and the return.
  it("only an edit connection is told of set_no_target and set_cash_purpose", async () => {
    const told = async (scope: string) => {
      const client = await connect(await accessToken(alice, scope));
      const all = JSON.stringify([client.getInstructions(), (await client.listTools()).tools]);
      await client.close();
      return ["set_no_target", "set_cash_purpose"].filter((t) => all.includes(t));
    };
    expect(await told(`offline_access ${MCP_READ_SCOPE}`)).toEqual([]);
    expect(await told(READ_WRITE)).toEqual([]);
    expect(await told(READ_EDIT)).toEqual(["set_no_target", "set_cash_purpose"]);
  });

  it("an add-only connection can't call them", async () => {
    seedRows(alice, [{ quoteSource: "market" }]);
    const client = await connect(await accessToken(alice, READ_WRITE));
    for (const call of [
      { name: "set_no_target", arguments: { portfolio: "Alice-Portfolio", noTarget: true } },
      { name: "set_cash_purpose", arguments: { account: "Savings", role: "reserved" } },
    ]) {
      const refused = await client.callTool(call).then(isError, () => true);
      expect(refused, call.name).toBe(true);
    }
    await client.close();
    expect(asUser(alice, () => listChanges(alice).changes)).toEqual([]);
  });

  it("an edit token is cut to add when the user granted add only", async () => {
    const carol = seedUser("Carol");
    grant(carol, ["offline_access", MCP_READ_SCOPE, MCP_WRITE_SCOPE]);
    const client = await connect(await accessToken(carol, READ_EDIT));
    const names = (await client.listTools()).tools.map((t) => t.name);
    for (const t of EDIT_TOOLS) expect(names).not.toContain(t);
    await client.close();
  });

  it("edit without add grants nothing extra", async () => {
    const dan = seedUser("Dan");
    grant(dan, ["offline_access", MCP_READ_SCOPE, MCP_EDIT_SCOPE]);
    const client = await connect(
      await accessToken(dan, `offline_access ${MCP_READ_SCOPE} ${MCP_EDIT_SCOPE}`),
    );
    const names = (await client.listTools()).tools.map((t) => t.name);
    for (const t of [...ADD_TOOLS, ...EDIT_TOOLS]) expect(names).not.toContain(t);
    await client.close();
  });

  it("an edit connection gets them, marked destructive", async () => {
    const client = await connect(await accessToken(alice, READ_EDIT));
    const tools = (await client.listTools()).tools;
    for (const name of EDIT_TOOLS) {
      const t = tools.find((x) => x.name === name);
      expect(t, name).toBeDefined();
      expect(t?.annotations?.destructiveHint).toBe(true);
    }
    await client.close();
  });

  // Clients gate on these hints (an agent may ask a person before any tool
  // that isn't read-only, and an unattended job may refuse it), so every tool
  // is pinned here: a new tool fails this test until it's added to a list.
  it("pins the annotations of every tool an edit connection sees", async () => {
    const READ_TOOLS = [
      "check_account",
      "compare_funds",
      "find_cheaper_alternatives",
      "find_funds",
      "find_us_securities",
      "read_journal",
      "read_missing_dividends",
      "read_performance",
      "read_plan",
      "read_portfolio",
      "read_target_models",
      "read_transactions",
    ];
    const client = await connect(await accessToken(alice, READ_EDIT));
    const tools = (await client.listTools()).tools;
    expect(tools.map((t) => t.name).sort()).toEqual(
      [...READ_TOOLS, ...ADD_TOOLS, ...EDIT_TOOLS].sort(),
    );
    const hints = (name: string) => {
      const a = tools.find((t) => t.name === name)?.annotations ?? {};
      return { readOnlyHint: a.readOnlyHint, destructiveHint: a.destructiveHint };
    };
    for (const name of READ_TOOLS) expect(hints(name).readOnlyHint, name).toBe(true);
    for (const name of ADD_TOOLS) {
      expect(hints(name), name).toEqual({ readOnlyHint: false, destructiveHint: false });
    }
    // Edits overwrite and deletes remove: both are destructive.
    for (const name of EDIT_TOOLS) {
      expect(hints(name), name).toEqual({ readOnlyHint: false, destructiveHint: true });
    }
    await client.close();
  });

  it("API keys: read, add and edit access map to the right tools", async () => {
    const tools = async (access: "read" | "add" | "edit") => {
      const c = await connect(createAppKey({ userId: alice, name: access, access }).key);
      const names = (await c.listTools()).tools.map((t) => t.name);
      await c.close();
      return names;
    };
    expect(await tools("read")).not.toContain("add_to_plan");
    const add = await tools("add");
    expect(add).toContain("add_to_plan");
    expect(add).not.toContain("delete_transactions");
    expect(await tools("edit")).toContain("delete_transactions");
  });
});

describe("read_transactions", () => {
  it("lists only the caller's rows, with ids", async () => {
    const [mine] = seedRows(alice, [{ note: "alice-row" }]);
    const [theirs] = seedRows(bob, [{ note: "bob-row" }]);
    const client = await connect(await accessToken(alice, READ_EDIT));
    const res = await client.callTool({ name: "read_transactions", arguments: {} });
    expect(text(res)).toContain(`#${mine.id}`);
    expect(text(res)).not.toContain(`#${theirs.id}`);
    expect(text(res)).not.toContain("bob-row");
    const full = await client.callTool({
      name: "read_transactions",
      arguments: { detail: "full" },
    });
    const rows = data(full).transactions as { id: number; amount: number }[];
    expect(rows.map((r) => r.id)).toEqual([mine.id]);
    expect(rows[0].amount).toBe(1000);
    await client.close();
  });

  it("pages with a cursor and filters by ticker and date", async () => {
    seedRows(alice, [
      { tradeDate: "2026-01-01" },
      { tradeDate: "2026-02-01" },
      { tradeDate: "2026-03-01", ticker: "EXAMPLE-FUND-B" },
    ]);
    const client = await connect(await accessToken(alice, READ_EDIT));
    const first = await client.callTool({
      name: "read_transactions",
      arguments: { limit: 2, detail: "full" },
    });
    expect((data(first).transactions as unknown[]).length).toBe(2);
    const next = await client.callTool({
      name: "read_transactions",
      arguments: { limit: 2, cursor: data(first).nextCursor, detail: "full" },
    });
    expect((data(next).transactions as { tradeDate: string }[])[0].tradeDate).toBe("2026-01-01");
    const filtered = await client.callTool({
      name: "read_transactions",
      arguments: { ticker: "example-fund-a", since: "2026-02-01", detail: "full" },
    });
    expect((data(filtered).transactions as unknown[]).length).toBe(1);
    await client.close();
  });
});

describe("edit_transactions", () => {
  it("edits a hand-entered row and undo restores it exactly", async () => {
    const [row] = seedRows(alice, [{ note: "typed by hand" }]);
    const before = ledger(alice)[0];
    const client = await connect(await accessToken(alice, READ_EDIT));
    const res = await client.callTool({
      name: "edit_transactions",
      arguments: { edits: [{ id: row.id, amount: 1500, tradeDate: "2026-01-06", note: null }] },
    });
    expect(isError(res), text(res)).toBe(false);
    const edited = ledger(alice)[0];
    expect(edited).toMatchObject({ amount: -1500, tradeDate: "2026-01-06", note: null });

    const change = asUser(alice, () => listChanges(alice).changes[0]);
    expect(change.detail).toMatchObject({ action: "edit" });
    expect(change.detail?.items[0].fields).toEqual(
      expect.arrayContaining([
        { name: "Amount (฿)", before: "1,000", after: "1,500" },
        { name: "Date", before: "2026-01-05", after: "2026-01-06" },
      ]),
    );

    expect(asUser(alice, () => undoChange(alice, data(res).changeId as string))).toEqual({
      ok: true,
    });
    expect(ledger(alice)[0]).toEqual(before);
    await client.close();
  });

  it('moves the "No target" mark with a corrected ticker, and undo puts both back', async () => {
    const [x] = seedRows(alice, [
      { quoteSource: "market" },
      { ticker: "EXAMPLE-FUND-B", quoteSource: "market" },
    ]);
    const marks = () =>
      asUser(alice, () =>
        Object.fromEntries(listHoldings(bucketOf(alice)).map((h) => [h.ticker, h.noTarget])),
      );
    const client = await connect(await accessToken(alice, READ_EDIT));
    const mark = (holding: string, noTarget: boolean) =>
      client.callTool({
        name: "set_no_target",
        arguments: { portfolio: "Alice-Portfolio", holding, noTarget },
      });
    const recode = async () => {
      const res = await client.callTool({
        name: "edit_transactions",
        arguments: { edits: [{ id: x.id, ticker: "EXAMPLE-FUND-B" }] },
      });
      expect(isError(res), text(res)).toBe(false);
      expect(marks()).toEqual({ "EXAMPLE-FUND-B": true });
      return data(res).changeId as string;
    };
    const undo = (id: string) => asUser(alice, () => undoChange(alice, id));

    await mark("EXAMPLE-FUND-A", true);
    expect(undo(await recode())).toEqual({ ok: true });
    expect(marks()).toEqual({ "EXAMPLE-FUND-A": true, "EXAMPLE-FUND-B": false });

    // Marked in its own right since: undoing the merge leaves that mark alone.
    const again = await recode();
    await mark("EXAMPLE-FUND-B", false);
    await mark("EXAMPLE-FUND-B", true);
    expect(undo(again)).toEqual({ ok: true });
    expect(marks()).toEqual({ "EXAMPLE-FUND-A": true, "EXAMPLE-FUND-B": true });
    await client.close();
  });

  it("undo takes the mark off a holding the edit started, when the user has added to it", async () => {
    const [x] = seedRows(alice, [{ quoteSource: "market" }]);
    const client = await connect(await accessToken(alice, READ_EDIT));
    await client.callTool({
      name: "set_no_target",
      arguments: { portfolio: "Alice-Portfolio", holding: "EXAMPLE-FUND-A", noTarget: true },
    });
    const res = await client.callTool({
      name: "edit_transactions",
      arguments: { edits: [{ id: x.id, ticker: "EXAMPLE-FUND-B" }] },
    });
    await client.close();
    seedRows(alice, [{ ticker: "EXAMPLE-FUND-B", quoteSource: "market" }]);
    expect(asUser(alice, () => undoChange(alice, data(res).changeId as string))).toEqual({
      ok: true,
    });
    const held = asUser(alice, () => listHoldings(bucketOf(alice)));
    expect(Object.fromEntries(held.map((h) => [h.ticker, h.noTarget]))).toEqual({
      "EXAMPLE-FUND-A": true,
      "EXAMPLE-FUND-B": false,
    });
  });

  it("reads a 0 beside a cash row's other figure as not given, as recording does", async () => {
    const cash = { ticker: "Savings", quoteSource: "cash", kind: "deposit" };
    const [row] = seedRows(alice, [{ ...cash, units: 1000, amount: 1000 }]);
    const client = await connect(await accessToken(alice, READ_EDIT));
    const edit = (fields: Record<string, unknown>) =>
      client.callTool({
        name: "edit_transactions",
        arguments: { edits: [{ id: row.id, ...fields }] },
      });
    const figures = () => {
      const { units, amount } = ledger(alice)[0];
      return { units, amount: Math.abs(amount) };
    };
    await edit({ units: 0, amount: 1500 });
    expect(figures()).toEqual({ units: 1500, amount: 1500 });
    await edit({ units: 700, amount: 0 });
    expect(figures()).toEqual({ units: 700, amount: 700 });
    for (const nothing of [{ units: 0 }, { amount: 0 }, { units: 0, amount: 0 }]) {
      expect(isError(await edit(nothing)), JSON.stringify(nothing)).toBe(true);
    }
    await edit({ units: null, amount: 900 });
    expect(figures()).toEqual({ units: 900, amount: 900 });
    await edit({ units: null });
    expect(figures()).toEqual({ units: 900, amount: 900 });
    await client.close();

    // The same call shape through record_transactions lands on the same figures.
    const adding = await connect(await accessToken(alice, READ_WRITE));
    await adding.callTool({
      name: "record_transactions",
      arguments: {
        portfolio: "Alice-Portfolio",
        transactions: [
          { ticker: "Savings", kind: "deposit", tradeDate: "2026-02-01", units: 0, amount: 1500 },
        ],
      },
    });
    await adding.close();
    expect(ledger(alice).at(-1)).toMatchObject({ units: 1500, amount: -1500 });
  });

  it("refuses a fund on a row that isn't a Thai fund, and changes nothing", async () => {
    const [row] = seedRows(alice, [{ quoteSource: "market" }]);
    const client = await connect(await accessToken(alice, READ_EDIT));
    const res = await client.callTool({
      name: "edit_transactions",
      arguments: { edits: [{ id: row.id, fundProjId: "P-EXAMPLE" }] },
    });
    expect(isError(res)).toBe(true);
    expect(text(res)).toContain("isn't a Thai fund");
    expect(ledger(alice)[0].fundProjId).toBeNull();
    await client.close();
  });

  it("refuses another user's id and changes nothing", async () => {
    const [theirs] = seedRows(bob, [{}]);
    const client = await connect(await accessToken(alice, READ_EDIT));
    const res = await client.callTool({
      name: "edit_transactions",
      arguments: { edits: [{ id: theirs.id, amount: 1 }] },
    });
    expect(isError(res)).toBe(true);
    expect(text(res)).toContain(`id ${theirs.id}`);
    expect(ledger(bob)[0].amount).toBe(-1000);
    await client.close();
  });

  it("undoes an edit logged before the ledger had fund columns", async () => {
    const [row] = seedRows(alice, [{}]);
    const before = ledger(alice)[0];
    const client = await connect(await accessToken(alice, READ_EDIT));
    const res = await client.callTool({
      name: "edit_transactions",
      arguments: { edits: [{ id: row.id, amount: 2000 }] },
    });
    const changeId = data(res).changeId as string;
    const [change] = appDb.select().from(mcpChange).where(eq(mcpChange.id, changeId)).all();
    type Snap = Record<string, unknown>;
    const spec = change.undo as { rows: { before: Snap; after: Snap }[] };
    const withoutFund = ({ fundProjId: _p, fundClassName: _c, ...rest }: Snap) => rest;
    const old = spec.rows.map((r) => ({
      before: withoutFund(r.before),
      after: withoutFund(r.after),
    }));
    expect(old[0].after).not.toHaveProperty("fundProjId");
    appDb
      .update(mcpChange)
      .set({ undo: { ...spec, rows: old } })
      .where(eq(mcpChange.id, changeId))
      .run();
    expect(asUser(alice, () => undoChange(alice, changeId))).toEqual({ ok: true });
    expect(ledger(alice)[0]).toEqual(before);
    await client.close();
  });

  it("matches a row whether a column is missing or null, but not when it holds a value", () => {
    const [row] = seedRows(alice, [{}]);
    const now = ledger(alice).find((t) => t.id === row.id);
    if (!now) throw new Error("seeded row missing");
    expect(now.fundProjId).toBeNull();
    const { fundProjId: _p, fundClassName: _c, ...older } = now;
    const logged = older as typeof now;
    expect(sameTxn(now, logged)).toBe(true);
    expect(sameTxn(logged, now)).toBe(true);
    expect(sameTxn({ ...now, fundProjId: "M0001_2566" }, logged)).toBe(false);
    expect(sameTxn(logged, { ...now, fundProjId: "M0001_2566" })).toBe(false);
  });

  it("refuses undo after the user changed the row again", async () => {
    const [row] = seedRows(alice, [{}]);
    const client = await connect(await accessToken(alice, READ_EDIT));
    const res = await client.callTool({
      name: "edit_transactions",
      arguments: { edits: [{ id: row.id, amount: 2000 }] },
    });
    asUser(alice, () => updateTransaction(row.id, [bucketOf(alice)], { amount: -3000 }));
    expect(asUser(alice, () => undoChange(alice, data(res).changeId as string))).toMatchObject({
      ok: false,
      error: "changed_since",
    });
    expect(ledger(alice)[0].amount).toBe(-3000);
    await client.close();
  });

  it("refuses broker-synced rows", async () => {
    const [row] = seedRows(alice, [{ externalId: "example:acct:1", source: "Example Broker" }]);
    const client = await connect(await accessToken(alice, READ_EDIT));
    const res = await client.callTool({
      name: "edit_transactions",
      arguments: { edits: [{ id: row.id, amount: 5 }] },
    });
    expect(isError(res)).toBe(true);
    expect(text(res)).toContain("broker");
    await client.close();
  });

  it("caps rows per call", async () => {
    const client = await connect(await accessToken(alice, READ_EDIT));
    const edits = Array.from({ length: MCP_LIMITS.maxEditRowsPerCall + 1 }, (_, i) => ({
      id: i + 1,
      note: "x",
    }));
    const res = await client.callTool({ name: "edit_transactions", arguments: { edits } });
    expect(isError(res)).toBe(true);
    await client.close();
  });
});

describe("delete_transactions", () => {
  it("deletes named rows and undo puts them back under their ids", async () => {
    const rows = seedRows(alice, [{ note: "a" }, { note: "b", tradeDate: "2026-02-01" }]);
    const before = ledger(alice);
    const client = await connect(await accessToken(alice, READ_EDIT));
    const res = await client.callTool({
      name: "delete_transactions",
      arguments: { ids: rows.map((r) => r.id) },
    });
    expect(isError(res), text(res)).toBe(false);
    expect(ledger(alice)).toHaveLength(0);
    const change = asUser(alice, () => listChanges(alice).changes[0]);
    expect(change.detail?.action).toBe("delete");
    expect(change.detail?.items).toHaveLength(2);
    expect(asUser(alice, () => undoChange(alice, data(res).changeId as string))).toEqual({
      ok: true,
    });
    expect(ledger(alice)).toEqual(before);
    await client.close();
  });

  it("refuses another user's id, all or nothing", async () => {
    const [mine] = seedRows(alice, [{}]);
    const [theirs] = seedRows(bob, [{}]);
    const client = await connect(await accessToken(alice, READ_EDIT));
    const res = await client.callTool({
      name: "delete_transactions",
      arguments: { ids: [mine.id, theirs.id] },
    });
    expect(isError(res)).toBe(true);
    expect(ledger(alice)).toHaveLength(1);
    expect(ledger(bob)).toHaveLength(1);
    await client.close();
  });

  it(`takes at most ${MCP_LIMITS.maxDeleteRowsPerCall} ids per call`, async () => {
    const rows = seedRows(
      alice,
      Array.from({ length: MCP_LIMITS.maxDeleteRowsPerCall + 1 }, () => ({})),
    );
    const client = await connect(await accessToken(alice, READ_EDIT));
    const res = await client.callTool({
      name: "delete_transactions",
      arguments: { ids: rows.map((r) => r.id) },
    });
    expect(isError(res)).toBe(true);
    expect(ledger(alice)).toHaveLength(rows.length);
    await client.close();
  });
});

describe("editing a baht deposit or withdrawal", () => {
  const cashRow = (kind: "deposit" | "withdraw") => ({
    kind,
    amount: kind === "deposit" ? -500 : 500,
    units: 500,
    ticker: "Cash",
    quoteSource: "cash",
  });
  const edit = async (edits: Record<string, unknown>[]) => {
    const client = await connect(await accessToken(alice, READ_EDIT));
    const res = await client.callTool({ name: "edit_transactions", arguments: { edits } });
    expect(isError(res), text(res)).toBe(false);
    await client.close();
  };

  it("moves the balance when only the amount is given", async () => {
    const [dep, out] = seedRows(alice, [
      { ...cashRow("deposit"), units: 900, amount: -900 },
      cashRow("withdraw"),
    ]);
    await edit([
      { id: dep.id, amount: 1000 },
      { id: out.id, amount: 300 },
    ]);
    const rows = new Map(ledger(alice).map((t) => [t.id, t]));
    expect(rows.get(dep.id)).toMatchObject({ amount: -1000, units: 1000 });
    expect(rows.get(out.id)).toMatchObject({ amount: 300, units: 300 });
    const [account] = asUser(alice, () => listHoldings(bucketOf(alice)));
    expect(account.units).toBe(700);
  });

  it("moves the money put in when only the units are given", async () => {
    const [dep] = seedRows(alice, [cashRow("deposit")]);
    await edit([{ id: dep.id, units: 800 }]);
    expect(ledger(alice)[0]).toMatchObject({ amount: -800, units: 800 });
  });

  it("keeps both figures when both are given, or neither", async () => {
    const [dep] = seedRows(alice, [cashRow("deposit")]);
    await edit([{ id: dep.id, note: "Moved" }]);
    expect(ledger(alice)[0]).toMatchObject({ amount: -500, units: 500 });
    await edit([{ id: dep.id, units: 800, amount: 805 }]);
    expect(ledger(alice)[0]).toMatchObject({ amount: -805, units: 800 });
  });

  it("leaves a fund trade's units alone when its amount changes", async () => {
    const [buy] = seedRows(alice, [{ kind: "buy", amount: -1000, units: 10 }]);
    await edit([{ id: buy.id, amount: 1200 }]);
    expect(ledger(alice)[0]).toMatchObject({ amount: -1200, units: 10 });
  });
});

describe("ledger edit refusals", () => {
  it("refuses an amount on a kind that moves no cash", async () => {
    const [snap, split, cash] = seedRows(alice, [
      { kind: "opening", amount: -1000, units: 10, tradeDate: "2026-01-01" },
      { kind: "split", amount: 0, units: 2 },
      { kind: "cash_balance", amount: 0, units: 500, ticker: "Cash", quoteSource: "cash" },
    ]);
    const [restatement] = seedRows(alice, [
      { kind: "snapshot", amount: 0, units: 12, tradeDate: "2026-06-01" },
    ]);
    const client = await connect(await accessToken(alice, READ_EDIT));
    for (const id of [restatement.id, split.id, cash.id]) {
      const res = await client.callTool({
        name: "edit_transactions",
        arguments: { edits: [{ id, amount: 99 }] },
      });
      expect(isError(res), String(id)).toBe(true);
      expect(text(res)).toContain("carries no baht amount");
    }
    // A starting balance's amount is its cost, so it can change.
    const opening = await client.callTool({
      name: "edit_transactions",
      arguments: { edits: [{ id: snap.id, amount: 1200 }] },
    });
    expect(isError(opening), text(opening)).toBe(false);
    await client.close();
  });

  it("refuses moving a cash event to another account", async () => {
    const [dep] = seedRows(alice, [
      { kind: "deposit", amount: -500, units: 500, ticker: "Cash", quoteSource: "cash" },
    ]);
    const client = await connect(await accessToken(alice, READ_EDIT));
    const res = await client.callTool({
      name: "edit_transactions",
      arguments: { edits: [{ id: dep.id, ticker: "Other cash" }] },
    });
    expect(isError(res)).toBe(true);
    expect(ledger(alice)[0]).toMatchObject({ ticker: "Cash", quoteSource: "cash" });
    await client.close();
  });

  it("drops the old fund's name when a trade moves to another ticker", async () => {
    const [row] = seedRows(alice, [{ englishName: "Example Fund A" }]);
    const client = await connect(await accessToken(alice, READ_EDIT));
    const res = await client.callTool({
      name: "edit_transactions",
      arguments: { edits: [{ id: row.id, ticker: "EXAMPLE-ETF" }] },
    });
    expect(isError(res), text(res)).toBe(false);
    expect(ledger(alice)[0]).toMatchObject({ ticker: "EXAMPLE-ETF", englishName: null });
    await client.close();
  });
});

describe("what undo puts back", () => {
  const holdingRow = (userId: string, ticker: string) =>
    appDb
      .select()
      .from(holdings)
      .where(eq(holdings.bucketId, bucketOf(userId)))
      .all()
      .find((h) => h.ticker === ticker);

  it("restores a fund's details when a delete removed its last row", async () => {
    const [row] = seedRows(alice, [{ ticker: "EXAMPLE-FUND-B" }]);
    appDb
      .update(holdings)
      .set({ assetClass: "Bonds", region: "Global", ter: 0.25 })
      .where(eq(holdings.bucketId, bucketOf(alice)))
      .run();
    const before = holdingRow(alice, "EXAMPLE-FUND-B");
    expect(before?.assetClass).toBe("Bonds");
    const client = await connect(await accessToken(alice, READ_EDIT));
    const res = await client.callTool({
      name: "delete_transactions",
      arguments: { ids: [row.id] },
    });
    expect(isError(res), text(res)).toBe(false);
    expect(holdingRow(alice, "EXAMPLE-FUND-B")).toBeUndefined();
    expect(asUser(alice, () => undoChange(alice, data(res).changeId as string)).ok).toBe(true);
    expect(holdingRow(alice, "EXAMPLE-FUND-B")).toEqual(before);
    await client.close();
  });

  it("keeps details the user set after re-adding the fund", async () => {
    const [row] = seedRows(alice, [{ ticker: "EXAMPLE-FUND-B" }]);
    appDb
      .update(holdings)
      .set({ assetClass: "Bonds" })
      .where(eq(holdings.bucketId, bucketOf(alice)))
      .run();
    const client = await connect(await accessToken(alice, READ_EDIT));
    const res = await client.callTool({
      name: "delete_transactions",
      arguments: { ids: [row.id] },
    });
    // The user records the fund again by hand and sets new details.
    seedRows(alice, [{ ticker: "EXAMPLE-FUND-B", tradeDate: "2026-07-01" }]);
    appDb
      .update(holdings)
      .set({ assetClass: "Equity" })
      .where(eq(holdings.bucketId, bucketOf(alice)))
      .run();
    expect(asUser(alice, () => undoChange(alice, data(res).changeId as string)).ok).toBe(true);
    expect(ledger(alice)).toHaveLength(2);
    expect(holdingRow(alice, "EXAMPLE-FUND-B")?.assetClass).toBe("Equity");
    await client.close();
  });

  it("refuses putting a manual row back for a ticker a broker now syncs", async () => {
    const [row] = seedRows(alice, [{ ticker: "EXAMPLE-FUND-B" }]);
    const client = await connect(await accessToken(alice, READ_EDIT));
    const res = await client.callTool({
      name: "delete_transactions",
      arguments: { ids: [row.id] },
    });
    seedRows(alice, [
      { ticker: "EXAMPLE-FUND-B", externalId: "example:acct:9", source: "Example Broker" },
    ]);
    const undo = asUser(alice, () => undoChange(alice, data(res).changeId as string));
    expect(undo).toMatchObject({ ok: false, error: "changed_since" });
    expect(undo.ok ? "" : undo.message).toContain("Example Broker");
    expect(ledger(alice)).toHaveLength(1);
    await client.close();
  });

  it("rolls back a refusal that comes after part of the undo was written", async () => {
    const [row] = seedRows(alice, [{ ticker: "EXAMPLE-FUND-B" }]);
    const client = await connect(await accessToken(alice, READ_EDIT));
    const res = await client.callTool({
      name: "delete_transactions",
      arguments: { ids: [row.id] },
    });
    const changeId = data(res).changeId as string;
    // A holding snapshot in a portfolio the caller doesn't own: the rows go
    // back first, then the holding restore refuses.
    const [change] = appDb.select().from(mcpChange).where(eq(mcpChange.id, changeId)).all();
    const spec = change.undo as { rows: unknown[]; holdings: Record<string, unknown>[] };
    const foreign = { ...(spec.holdings[0] ?? {}), bucketId: bucketOf(bob) };
    appDb
      .update(mcpChange)
      .set({ undo: { ...spec, holdings: [foreign] } })
      .where(eq(mcpChange.id, changeId))
      .run();
    const undo = asUser(alice, () => undoChange(alice, changeId));
    expect(undo.ok).toBe(false);
    expect(ledger(alice)).toHaveLength(0);
    expect(
      appDb.select().from(mcpChange).where(eq(mcpChange.id, changeId)).get()?.undoneAt,
    ).toBeNull();
    await client.close();
  });

  it("routes a trade moved off a Thai fund code to market prices", async () => {
    const [row] = seedRows(alice, [{ ticker: "EXAMPLE-FUND-A", quoteSource: "thai_mutual_fund" }]);
    const client = await connect(await accessToken(alice, READ_EDIT));
    const res = await client.callTool({
      name: "edit_transactions",
      arguments: { edits: [{ id: row.id, ticker: "EXAMPLE-ETF" }] },
    });
    expect(isError(res), text(res)).toBe(false);
    expect(ledger(alice)[0]).toMatchObject({ ticker: "EXAMPLE-ETF", quoteSource: "market" });
    expect(asUser(alice, () => undoChange(alice, data(res).changeId as string)).ok).toBe(true);
    expect(ledger(alice)[0]).toMatchObject({
      ticker: "EXAMPLE-FUND-A",
      quoteSource: "thai_mutual_fund",
    });
    await client.close();
  });

  it("applies an identical edit again after the user put the old value back", async () => {
    const [row] = seedRows(alice, [{}]);
    const client = await connect(await accessToken(alice, READ_EDIT));
    const args = { edits: [{ id: row.id, amount: 1500 }] };
    await client.callTool({ name: "edit_transactions", arguments: args });
    asUser(alice, () => updateTransaction(row.id, [bucketOf(alice)], { amount: -1000 }));
    const again = await client.callTool({ name: "edit_transactions", arguments: args });
    expect(isError(again), text(again)).toBe(false);
    expect(ledger(alice)[0].amount).toBe(-1500);
    await client.close();
  });
});

describe("balance rows", () => {
  const opening = { kind: "opening", amount: -10_000, units: 100, pricePerUnit: 100 };
  const snapshot = { kind: "snapshot", amount: 0, units: 120, tradeDate: "2026-06-01" };

  it("refuses deleting a starting balance a later balance relies on", async () => {
    const [start] = seedRows(alice, [opening, snapshot]);
    const client = await connect(await accessToken(alice, READ_EDIT));
    const res = await client.callTool({
      name: "delete_transactions",
      arguments: { ids: [start.id] },
    });
    expect(isError(res)).toBe(true);
    expect(text(res)).toContain("no starting balance");
    expect(ledger(alice)).toHaveLength(2);
    await client.close();
  });

  it("refuses changing a balance's kind or ticker, or moving the start after a later balance", async () => {
    const [start, later] = seedRows(alice, [opening, snapshot]);
    const client = await connect(await accessToken(alice, READ_EDIT));
    for (const edit of [
      { id: start.id, kind: "buy" },
      { id: start.id, ticker: "EXAMPLE-FUND-B" },
      { id: later.id, tradeDate: "2025-12-01" },
    ]) {
      const res = await client.callTool({
        name: "edit_transactions",
        arguments: { edits: [edit] },
      });
      expect(isError(res), JSON.stringify(edit)).toBe(true);
    }
    expect(ledger(alice).map((r) => r.kind)).toEqual(["opening", "snapshot"]);
    await client.close();
  });

  it("refuses undoing a delete that would make two starting balances", async () => {
    const [start] = seedRows(alice, [opening]);
    const client = await connect(await accessToken(alice, READ_EDIT));
    const res = await client.callTool({
      name: "delete_transactions",
      arguments: { ids: [start.id] },
    });
    expect(isError(res), text(res)).toBe(false);
    seedRows(alice, [{ ...opening, tradeDate: "2026-02-01" }]);
    const undo = asUser(alice, () => undoChange(alice, data(res).changeId as string));
    expect(undo).toMatchObject({ ok: false, error: "changed_since" });
    expect(undo.ok ? "" : undo.message).toContain("two starting balances");
    expect(ledger(alice)).toHaveLength(1);
    await client.close();
  });

  it("refuses undoing an app's starting balance once the user added a later balance", async () => {
    const client = await connect(await accessToken(alice, READ_EDIT));
    const res = await client.callTool({
      name: "record_transactions",
      arguments: {
        portfolio: "Alice-Portfolio",
        transactions: [
          {
            tradeDate: "2026-01-05",
            kind: "opening",
            ticker: "EXAMPLE-FUND-A",
            amount: 10_000,
            units: 100,
          },
        ],
      },
    });
    expect(isError(res), text(res)).toBe(false);
    seedRows(alice, [snapshot]);
    const undo = asUser(alice, () => undoChange(alice, data(res).changeId as string));
    expect(undo).toMatchObject({ ok: false, error: "changed_since" });
    expect(undo.ok ? "" : undo.message).toContain("no starting balance");
    expect(ledger(alice)).toHaveLength(2);
    await client.close();
  });

  it("edits a balance's units and undo restores them", async () => {
    const [start] = seedRows(alice, [opening]);
    const client = await connect(await accessToken(alice, READ_EDIT));
    const res = await client.callTool({
      name: "edit_transactions",
      arguments: { edits: [{ id: start.id, units: 110 }] },
    });
    expect(isError(res), text(res)).toBe(false);
    expect(ledger(alice)[0]).toMatchObject({ kind: "opening", units: 110, amount: -10_000 });
    expect(asUser(alice, () => undoChange(alice, data(res).changeId as string)).ok).toBe(true);
    expect(ledger(alice)[0].units).toBe(100);
    await client.close();
  });
});

describe("journal edit and delete", () => {
  const entry = (userId: string, title: string) =>
    asUser(userId, () =>
      createJournalEntry({
        kind: "note",
        title,
        body: "written by hand",
        source: "manual",
        pinned: false,
      }),
    );

  it("edits an entry the user wrote and undo restores it exactly", async () => {
    const e = entry(alice, "Original");
    const client = await connect(await accessToken(alice, READ_EDIT));
    const res = await client.callTool({
      name: "edit_journal_entry",
      arguments: { id: e.id, title: "Renamed", tags: ["bonds"] },
    });
    expect(isError(res), text(res)).toBe(false);
    expect(asUser(alice, () => getJournalEntry(e.id))).toMatchObject({
      title: "Renamed",
      tags: ["bonds"],
    });
    expect(asUser(alice, () => undoChange(alice, data(res).changeId as string)).ok).toBe(true);
    expect(asUser(alice, () => getJournalEntry(e.id))).toEqual(e);
    await client.close();
  });

  it("refuses undo after the user edited it again", async () => {
    const e = entry(alice, "Original");
    const client = await connect(await accessToken(alice, READ_EDIT));
    const res = await client.callTool({
      name: "edit_journal_entry",
      arguments: { id: e.id, title: "By app" },
    });
    asUser(alice, () => updateJournalEntry(e.id, { title: "By user" }));
    expect(asUser(alice, () => undoChange(alice, data(res).changeId as string)).ok).toBe(false);
    expect(asUser(alice, () => getJournalEntry(e.id))?.title).toBe("By user");
    await client.close();
  });

  it("deletes entries and undo puts them back under their ids", async () => {
    const a = entry(alice, "One");
    const b = entry(alice, "Two");
    const client = await connect(await accessToken(alice, READ_EDIT));
    const res = await client.callTool({
      name: "delete_journal_entries",
      arguments: { ids: [a.id, b.id] },
    });
    expect(isError(res), text(res)).toBe(false);
    expect(asUser(alice, () => getJournalEntry(a.id))).toBeUndefined();
    expect(asUser(alice, () => undoChange(alice, data(res).changeId as string)).ok).toBe(true);
    expect(asUser(alice, () => getJournalEntry(a.id))).toEqual(a);
    expect(asUser(alice, () => getJournalEntry(b.id))).toEqual(b);
    await client.close();
  });

  it("refuses another user's entry", async () => {
    const theirs = entry(bob, "Bob's");
    const client = await connect(await accessToken(alice, READ_EDIT));
    for (const call of [
      { name: "edit_journal_entry", arguments: { id: theirs.id, title: "x" } },
      { name: "delete_journal_entries", arguments: { ids: [theirs.id] } },
    ]) {
      expect(isError(await client.callTool(call))).toBe(true);
    }
    expect(asUser(bob, () => getJournalEntry(theirs.id))).toEqual(theirs);
    await client.close();
  });
});

describe("plan edit and remove", () => {
  const plan = (userId: string) => asUser(userId, () => getPlan()?.markdown);

  it("replaces a line, removes a line and a section, each undoable", async () => {
    const original = plan(alice);
    const client = await connect(await accessToken(alice, READ_EDIT));
    const edit = await client.callTool({
      name: "edit_plan",
      arguments: { section: "Principles", line: "Index funds only", newLine: "Mostly index funds" },
    });
    expect(isError(edit), text(edit)).toBe(false);
    expect(plan(alice)).toContain("- Mostly index funds");
    const rmLine = await client.callTool({
      name: "remove_from_plan",
      arguments: { section: "Principles", line: "Stay the course" },
    });
    expect(plan(alice)).not.toContain("Stay the course");
    const rmSection = await client.callTool({
      name: "remove_from_plan",
      arguments: { section: "Risk" },
    });
    expect(plan(alice)).not.toContain("## Risk");
    const changes = asUser(alice, () => listChanges(alice).changes);
    expect(changes[0].detail?.items).toEqual([
      { label: "Risk (section)", change: "removed" },
      { label: "Max 25% drawdown", change: "removed" },
    ]);
    for (const r of [rmSection, rmLine, edit]) {
      expect(asUser(alice, () => undoChange(alice, data(r).changeId as string)).ok).toBe(true);
    }
    expect(plan(alice)).toBe(original);
    await client.close();
  });

  it("names the sections and lines when it can't find one", async () => {
    const client = await connect(await accessToken(alice, READ_EDIT));
    const res = await client.callTool({
      name: "edit_plan",
      arguments: { section: "Principles", line: "Nope", newLine: "x" },
    });
    expect(isError(res)).toBe(true);
    expect(text(res)).toContain("Stay the course");
    await client.close();
  });

  it(`refuses removing a section longer than ${MCP_LIMITS.maxPlanSectionLines} lines`, async () => {
    const lines = Array.from(
      { length: MCP_LIMITS.maxPlanSectionLines + 1 },
      (_, i) => `- rule ${i}`,
    );
    asUser(alice, () => upsertPlan({ markdown: `## Long\n${lines.join("\n")}\n` }));
    const client = await connect(await accessToken(alice, READ_EDIT));
    const res = await client.callTool({ name: "remove_from_plan", arguments: { section: "Long" } });
    expect(isError(res)).toBe(true);
    expect(plan(alice)).toContain("rule 10");
    await client.close();
  });
});

describe("change budgets", () => {
  /** Log `n` changes for alice's client, `ageMs` ago, deleting `deleted` rows each. */
  function spend(n: number, ageMs: number, deleted = 0, edited = 0, clientId = CLIENT_ID) {
    const at = new Date(Date.now() - ageMs);
    for (let i = 0; i < n; i++) {
      appDb
        .insert(mcpChange)
        .values({
          id: randomUUID(),
          userId: alice,
          clientId,
          clientLabel: "Edit Test App",
          tool: "add_journal_entry",
          summary: "seeded",
          undo: { kind: "plan", before: "", after: "" },
          createdAt: at,
          deletedRows: deleted,
          editedRows: edited,
        })
        .run();
    }
  }

  it("stops an app at its hourly budget, says when it resets, and lets it go after", async () => {
    spend(MCP_LIMITS.changesPerHour, 30 * 60_000);
    const client = await connect(await accessToken(alice, READ_EDIT));
    const res = await client.callTool({
      name: "add_journal_entry",
      arguments: { kind: "note", body: "over budget" },
    });
    expect(isError(res)).toBe(true);
    expect(data(res)).toMatchObject({ error: "limit_reached" });
    const resetsAt = new Date(data(res).resetsAt as string).getTime();
    expect(resetsAt).toBeGreaterThan(Date.now() + 25 * 60_000);
    expect(resetsAt).toBeLessThan(Date.now() + 35 * 60_000);

    // Another app of the same user has its own budget.
    const other = await connect(createAppKey({ userId: alice, name: "other", access: "add" }).key);
    expect(
      isError(
        await other.callTool({
          name: "add_journal_entry",
          arguments: { kind: "note", body: "ok" },
        }),
      ),
    ).toBe(false);
    await other.close();

    // An hour on, the budget has freed up.
    appDb
      .update(mcpChange)
      .set({ createdAt: new Date(Date.now() - 61 * 60_000) })
      .where(eq(mcpChange.clientId, CLIENT_ID))
      .run();
    const later = await client.callTool({
      name: "add_journal_entry",
      arguments: { kind: "note", body: "after reset" },
    });
    expect(isError(later), text(later)).toBe(false);
    await client.close();
  });

  it("stops an app at its daily budget", () => {
    spend(MCP_LIMITS.changesPerDay, 2 * 60 * 60_000);
    const refusal = checkBudget(alice, CLIENT_ID);
    expect(refusal?.message).toContain(`${MCP_LIMITS.changesPerDay} changes a day`);
    expect(refusal?.resetsAt.getTime()).toBeCloseTo(Date.now() + 22 * 60 * 60_000, -4);
  });

  it("counts edited rows against the daily edit budget", async () => {
    // 195 rows edited earlier today, spread over a few calls.
    spend(5, 60 * 60_000 + 1, 0, 39);
    const rows = seedRows(
      alice,
      Array.from({ length: 6 }, () => ({})),
    );
    const client = await connect(await accessToken(alice, READ_EDIT));
    const edit = (n: number) =>
      client.callTool({
        name: "edit_transactions",
        arguments: { edits: rows.slice(0, n).map((r) => ({ id: r.id, note: "fixed" })) },
      });
    const tooMany = await edit(6);
    expect(isError(tooMany)).toBe(true);
    expect(text(tooMany)).toContain(`limit of ${MCP_LIMITS.editedRowsPerDay} a day`);
    expect(ledger(alice).every((r) => r.note === null)).toBe(true);
    const fits = await edit(5);
    expect(isError(fits), text(fits)).toBe(false);
    // Text edits count too: the journal and the plan each spend one row.
    const plan = await client.callTool({
      name: "edit_plan",
      arguments: { section: "Risk", line: "Max 25% drawdown", newLine: "Max 30% drawdown" },
    });
    expect(isError(plan)).toBe(true);
    expect(text(plan)).toContain("edited 200 rows");
    await client.close();
  });

  it("counts deleted rows against the daily delete budget", async () => {
    // 45 rows deleted earlier today, spread over a few calls.
    spend(5, 60 * 60_000 + 1, 9);
    const rows = seedRows(
      alice,
      Array.from({ length: 6 }, () => ({})),
    );
    const client = await connect(await accessToken(alice, READ_EDIT));
    const tooMany = await client.callTool({
      name: "delete_transactions",
      arguments: { ids: rows.map((r) => r.id) },
    });
    expect(isError(tooMany)).toBe(true);
    expect(text(tooMany)).toContain(`limit of ${MCP_LIMITS.deletedRowsPerDay} a day`);
    expect(ledger(alice)).toHaveLength(6);
    const fits = await client.callTool({
      name: "delete_transactions",
      arguments: { ids: rows.slice(0, 5).map((r) => r.id) },
    });
    expect(isError(fits), text(fits)).toBe(false);
    expect(ledger(alice)).toHaveLength(1);
    await client.close();
  });
});
