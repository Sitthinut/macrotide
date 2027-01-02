// set_cash_purpose over MCP: a connected app switches a cash account between
// investable and reserved, the same store as the app's Purpose control. Covers who
// gets it, what it refuses, exact undo, and splitting one account into two end to end.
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
import { createBucket, updateBucket } from "@/lib/db/queries/buckets";
import { type Earmark, listEarmarks, setAccountEarmark } from "@/lib/db/queries/earmarks";
import { createModelPortfolio } from "@/lib/db/queries/models";
import { upsertPlan } from "@/lib/db/queries/plan";
import { createHoldingViaLedger } from "@/lib/db/queries/project-holdings";
import { getPortfolioSeries } from "@/lib/db/queries/series";
import { insertTransactions, listTransactionsByBucket } from "@/lib/db/queries/transactions";
import { oauthClient, oauthConsent, user as userTable } from "@/lib/db/schema";
import { listChanges, undoChange } from "@/lib/mcp/changes";
import { MCP_EDIT_SCOPE, MCP_READ_SCOPE, MCP_WRITE_SCOPE } from "@/lib/mcp/scopes";
import { reservedAccountKeys } from "@/lib/portfolio/earmarks";

const CLIENT_ID = "https://client.example/oauth/cash-purpose-test.json";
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
  const client = new Client({ name: "cash-purpose-test", version: "1.0.0" });
  await client.connect(transport);
  return client;
}

const text = (r: unknown) =>
  ((r as { content?: { text?: string }[] }).content ?? []).map((c) => c.text ?? "").join("\n");
const data = (r: unknown) =>
  (r as { structuredContent?: Record<string, unknown> }).structuredContent ?? {};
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
      name: "Cash Purpose Test App",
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
  for (const id of [alice, bob]) {
    grant(id, ["offline_access", MCP_READ_SCOPE, MCP_WRITE_SCOPE, MCP_EDIT_SCOPE]);
  }
});

async function call(
  userId: string,
  name: string,
  args: Record<string, unknown>,
  scope = READ_EDIT,
) {
  const client = await connect(await accessToken(userId, scope));
  const res = await client.callTool({ name, arguments: args });
  await client.close();
  return res;
}
const purpose = (args: Record<string, unknown>) => call(alice, "set_cash_purpose", args);
const readBook = async () =>
  data(await call(alice, "read_portfolio", { detail: "full" })) as unknown as PortfolioOutput;
const undoLatest = () =>
  asUser(alice, () => {
    const change = listChanges(alice, { limit: 20 }).changes.find((c) => !c.undoneAt);
    return undoChange(alice, change?.id ?? "");
  });
const marksOf = (userId: string) => asUser(userId, () => listEarmarks());
const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);

function hold(ticker: string, units: number, quoteSource = "cash", bucketId = bucketOf(alice)) {
  asUser(alice, () =>
    createHoldingViaLedger({
      bucketId,
      ticker,
      englishName: ticker,
      quoteSource,
      units,
      avgCost: 1,
      assetClass: quoteSource === "cash" ? "cash" : "equity",
    }),
  );
}

describe("who gets set_cash_purpose", () => {
  it("is listed with edit access only", async () => {
    const names = async (scope: string) => {
      const c = await connect(await accessToken(alice, scope));
      const list = (await c.listTools()).tools.map((t) => t.name);
      const note = c.getInstructions() ?? "";
      await c.close();
      return { list, note };
    };
    const read = await names(`offline_access ${MCP_READ_SCOPE}`);
    expect(read.list).not.toContain("set_cash_purpose");
    expect(read.note).not.toContain("set_cash_purpose");
    const add = await names(READ_WRITE);
    expect(add.list).not.toContain("set_cash_purpose");
    expect(add.note).not.toContain("set_cash_purpose");
    const edit = await names(READ_EDIT);
    expect(edit.list).toContain("set_cash_purpose");
    expect(edit.note).toContain("set_cash_purpose");
  });
});

describe("set_cash_purpose", () => {
  beforeEach(() => {
    asUser(alice, () => {
      const model = createModelPortfolio({
        id: `m-${randomUUID()}`,
        name: "One fund",
        builtIn: false,
        allocation: [{ label: "Fund", pct: 100, ticker: "EXAMPLE-FUND-A", color: "" }],
      });
      upsertPlan({ markdown: "", selectedModelId: model.id });
    });
    hold("EXAMPLE-FUND-A", 600, "market");
    hold("Savings", 400);
  });

  it("reserves an account and switches it back, and drift follows at once", async () => {
    const before = await readBook();
    expect(before.cashAccounts).toEqual([
      {
        account: "Savings",
        portfolio: "Alice-Portfolio",
        value: 400,
        role: "investable",
        label: null,
      },
    ]);
    expect(before.trackingGapPp).toBe(40);

    const res = await purpose({ account: "savings", role: "reserved", label: "Emergency fund" });
    expect(isError(res)).toBe(false);
    expect(data(res)).toMatchObject({
      account: "Savings",
      role: "reserved",
      label: "Emergency fund",
      before: { role: "investable", label: null },
    });
    const reserved = await readBook();
    expect(reserved.totalValue).toBe(before.totalValue);
    expect(reserved.trackingGapPp).toBe(0);
    expect(reserved.reservedCash).toEqual({ value: 400, pct: 40 });
    expect(reserved.cashAccounts?.[0]).toMatchObject({ role: "reserved", label: "Emergency fund" });
    expect(text(await call(alice, "read_portfolio", {}))).toContain(
      'Cash accounts: Savings in "Alice-Portfolio" ฿400, reserved ("Emergency fund").',
    );

    // Omitting the label keeps it.
    await purpose({ account: "Savings", role: "investable" });
    const back = await readBook();
    expect(back.trackingGapPp).toBe(40);
    expect(back.reservedCash).toBeUndefined();
    expect(back.cashAccounts?.[0]).toMatchObject({ role: "investable", label: "Emergency fund" });
  });

  it("changes only the label, and clears it with null", async () => {
    await purpose({ account: "Savings", role: "reserved", label: "House" });
    await purpose({ account: "Savings", role: "reserved", label: "Car" });
    expect(marksOf(alice)[0]).toMatchObject({ role: "reserved", purpose: "Car" });
    await purpose({ account: "Savings", role: "reserved", label: null });
    expect(marksOf(alice)[0]).toMatchObject({ role: "reserved", purpose: null });
  });

  it("undoes back to no purpose at all", async () => {
    await purpose({ account: "Savings", role: "reserved" });
    const change = asUser(alice, () => listChanges(alice, { limit: 1 })).changes[0];
    expect(change.detail).toEqual({
      action: "edit",
      items: [
        {
          label: "Savings in Alice-Portfolio",
          fields: [{ name: "Role", before: "Investable", after: "Reserved" }],
        },
      ],
    });
    expect(undoLatest()).toEqual({ ok: true });
    expect(marksOf(alice)).toEqual([]);
  });

  it("keeps a stored partial amount, and undoes back to the exact earlier purpose", async () => {
    const earlier = asUser(alice, () =>
      setAccountEarmark({
        bucketId: bucketOf(alice),
        ticker: "Savings",
        role: "reserved",
        amount: 150,
        currency: "THB",
        purpose: "House",
      }),
    );
    expect((await readBook()).cashAccounts?.[0]).toMatchObject({
      role: "reserved",
      reservedPart: 150,
    });
    await purpose({ account: "Savings", role: "investable", label: "Later" });
    expect(marksOf(alice)[0]).toMatchObject({ role: "investable", amount: 150, currency: "THB" });
    const again = await purpose({ account: "Savings", role: "reserved" });
    expect(text(again)).toContain("Only 150 THB of it is set aside");
    expect((await readBook()).reservedCash?.value).toBe(150);

    expect(undoLatest()).toEqual({ ok: true });
    expect(undoLatest()).toEqual({ ok: true });
    expect(marksOf(alice)).toEqual([earlier] satisfies Earmark[]);
  });

  it("won't undo once the purpose was changed again", async () => {
    await purpose({ account: "Savings", role: "reserved" });
    asUser(alice, () =>
      setAccountEarmark({
        bucketId: bucketOf(alice),
        ticker: "Savings",
        role: "reserved",
        amount: null,
        purpose: "Set in the app",
      }),
    );
    expect(undoLatest()).toMatchObject({ ok: false, error: "changed_since" });
    expect(marksOf(alice)[0].purpose).toBe("Set in the app");
  });

  it("undoes newest first after reserved, investable, reserved", async () => {
    const ids: string[] = [];
    for (const role of ["reserved", "investable", "reserved"]) {
      ids.push(data(await purpose({ account: "Savings", role })).changeId as string);
    }
    const undo = (id: string) => asUser(alice, () => undoChange(alice, id));
    expect(undo(ids[0])).toMatchObject({ ok: false, error: "changed_since" });
    expect(marksOf(alice)[0].role).toBe("reserved");
    for (const id of ids.reverse()) expect(undo(id)).toEqual({ ok: true });
    expect(marksOf(alice)).toEqual([]);
  });

  it("won't undo once the user changed it in the app, even back to the same", async () => {
    await purpose({ account: "Savings", role: "reserved" });
    const inApp = (role: "investable" | "reserved") =>
      asUser(alice, () =>
        setAccountEarmark({ bucketId: bucketOf(alice), ticker: "Savings", role, amount: null }),
      );
    // The account form sends the purpose with every save; unchanged, it isn't a change.
    const { updatedAt } = inApp("reserved");
    await new Promise((r) => setTimeout(r, 3));
    expect(inApp("reserved").updatedAt).toBe(updatedAt);
    inApp("investable");
    inApp("reserved");
    expect(undoLatest()).toMatchObject({ ok: false, error: "changed_since" });
    expect(marksOf(alice)[0].role).toBe("reserved");
  });

  it("goes with the account's last row, and undoing that delete brings it back", async () => {
    await purpose({ account: "Savings", role: "reserved", label: "House" });
    const [before] = marksOf(alice);
    const rowId = () =>
      asUser(alice, () => listTransactionsByBucket(bucketOf(alice))).find(
        (t) => t.ticker === "Savings",
      )?.id;
    const remove = async () => {
      const res = await call(alice, "delete_transactions", { ids: [rowId()] });
      expect(isError(res), text(res)).toBe(false);
      return data(res).changeId as string;
    };
    await remove();
    expect(marksOf(alice)).toEqual([]);
    expect(undoLatest()).toEqual({ ok: true });
    expect(marksOf(alice)).toEqual([before]);

    // A new account of that name, given its own purpose since, keeps it.
    const deleted = await remove();
    hold("Savings", 50);
    expect(marksOf(alice)).toEqual([]);
    await purpose({ account: "Savings", role: "investable", label: "New" });
    asUser(alice, () => undoChange(alice, deleted));
    expect(marksOf(alice).map((e) => e.purpose)).toEqual(["New"]);
  });

  it("refuses what isn't cash, what doesn't exist, and what changes nothing", async () => {
    const refusals = [
      [{ account: "EXAMPLE-FUND-A", role: "reserved" }, "isn't a cash account"],
      [{ account: "Nope", role: "reserved" }, 'Cash accounts: "Savings" in "Alice-Portfolio"'],
      [{ account: "Savings", role: "investable" }, "investable already; nothing changed"],
    ] as const;
    for (const [args, message] of refusals) {
      const res = await purpose(args);
      expect(isError(res)).toBe(true);
      expect(text(res)).toContain(message);
    }
    expect(marksOf(alice)).toEqual([]);
    expect(asUser(alice, () => listChanges(alice, { limit: 5 })).changes).toEqual([]);
  });

  it("asks for the portfolio when two have an account of that name", async () => {
    const second = `second-${alice}`;
    asUser(alice, () =>
      createBucket({
        id: second,
        name: "Home",
        typeLabel: "Free",
        icon: "○",
        color: "#3b82f6",
        brokerage: "EXAMPLE",
      }),
    );
    hold("SAVINGS", 100, "cash", second);
    const res = await purpose({ account: "Savings", role: "reserved" });
    expect(isError(res)).toBe(true);
    expect(text(res)).toContain('"SAVINGS" in "Home"');
    expect(marksOf(alice)).toEqual([]);

    await purpose({ account: "Savings", portfolio: "Home", role: "reserved" });
    expect(marksOf(alice).map((e) => e.bucketId)).toEqual([second]);
    expect((await readBook()).reservedCash?.value).toBe(100);
  });

  it("can't reach another user's account", async () => {
    hold("Alice only", 50);
    for (const args of [
      { account: "Alice only", role: "reserved" },
      { account: "Savings", portfolio: bucketOf(alice), role: "reserved" },
    ]) {
      const res = await call(bob, "set_cash_purpose", args);
      expect(isError(res)).toBe(true);
      expect(text(res)).not.toContain("Alice-Portfolio");
    }
    expect(marksOf(alice)).toEqual([]);
  });

  it("says so when the whole portfolio has no target, and set_no_target points here for cash", async () => {
    const refused = await call(alice, "set_no_target", {
      portfolio: "Alice-Portfolio",
      holding: "Savings",
      noTarget: true,
    });
    expect(text(refused)).toContain("set_cash_purpose");
    asUser(alice, () => updateBucket(bucketOf(alice), { noTarget: true }));
    const res = await purpose({ account: "Savings", role: "reserved" });
    expect(text(res)).toContain("drift leaves this account out either way");
  });
});

// One account of 5,000 becomes 3,000 that stays investable and 2,000 set aside.
describe("splitting a cash account over MCP", () => {
  /** A fund bought at 10 and now 12, beside the account; optionally 1,200 of it sold. */
  function seedLedger(saleDaysAgo?: number) {
    const row = {
      bucketId: bucketOf(alice),
      tradeCurrency: "THB",
      fxToThb: 1,
      importBatchId: "seed",
    };
    const fund = {
      ...row,
      ticker: "EXAMPLE-FUND-A",
      englishName: "EXAMPLE-FUND-A",
      quoteSource: "manual",
    };
    const buy = { ...fund, kind: "buy" };
    asUser(alice, () => {
      insertTransactions([
        { ...buy, tradeDate: daysAgo(700), units: 1000, pricePerUnit: 10, amount: -10_000 },
        {
          ...buy,
          tradeDate: daysAgo(100),
          units: 10,
          pricePerUnit: 12,
          amount: -120,
          marketPrice: 12,
        },
        ...(saleDaysAgo === undefined
          ? []
          : [
              {
                ...fund,
                kind: "sell",
                tradeDate: daysAgo(saleDaysAgo),
                units: 100,
                pricePerUnit: 12,
                amount: 1200,
              },
            ]),
        {
          ...row,
          ticker: "Main",
          englishName: "Main",
          quoteSource: "cash",
          kind: "cash_balance",
          tradeDate: daysAgo(400),
          units: 5000,
          amount: 0,
        },
      ]);
      const model = createModelPortfolio({
        id: `m-${randomUUID()}`,
        name: "One fund",
        builtIn: false,
        allocation: [{ label: "Fund", pct: 100, ticker: "EXAMPLE-FUND-A", color: "" }],
      });
      upsertPlan({ markdown: "", selectedModelId: model.id });
    });
  }

  const record = (date: string, rows: { ticker: string; kind: string; units: number }[]) =>
    call(alice, "record_transactions", {
      portfolio: "Alice-Portfolio",
      transactions: rows.map((r) => ({
        ...r,
        tradeDate: date,
        amount: r.kind === "cash_balance" ? 0 : r.units,
        quoteSource: "cash",
      })),
    });
  const splitDate = daysAgo(10);
  /** The advised way: 2,000 leaves the account and lands in a new one, the same day. */
  const split = (date = splitDate) =>
    record(date, [
      { ticker: "Main", kind: "withdraw", units: 2000 },
      { ticker: "Emergency", kind: "deposit", units: 2000 },
    ]);
  const splitByBalances = (date = splitDate) =>
    record(date, [
      { ticker: "Main", kind: "cash_balance", units: 3000 },
      { ticker: "Emergency", kind: "cash_balance", units: 2000 },
    ]);
  const reserve = () => purpose({ account: "Emergency", role: "reserved" });

  /** What the readout and the value chart say now. */
  async function figures() {
    const book = await readBook();
    const s = await asUser(alice, () =>
      getPortfolioSeries("max", { reservedAccounts: reservedAccountKeys(listEarmarks()) }),
    );
    // The levels each line passes through. The axis gains the split's date, so the points
    // can't be compared one by one, but a split that moves money adds a level.
    const levels = (values: number[]) => [...new Set(values.map(Math.round))];
    const idle = book.drift.find((d) => d.ticker === "Main")?.current;
    return {
      total: book.totalValue,
      held: book.totalValue - (book.recentSales ?? 0),
      costBasis: book.ledger?.invested,
      irr: book.ledger?.irrPct,
      chart: levels(s.aggregate.map((p) => p.value)),
      netInvested: levels(s.netInvested.map((p) => p.value)),
      // The gain the chart's return view shows: value less money in, without the reserve.
      returnGain: levels(
        s.aggregate.map(
          (p, i) =>
            p.value -
            s.cashDecomp.reservedCashValue[i].value -
            (s.netInvestedForReturn[i].value - s.cashDecomp.reservedCashContrib[i].value),
        ),
      ),
      idle,
      reserved: book.reservedCash?.value ?? 0,
      accounts: book.cashAccounts?.map((a) => [a.account, a.value, a.role]),
    };
  }
  const money = ({ total, costBasis, irr, chart, netInvested, returnGain }: Figures) => ({
    total,
    costBasis,
    irr,
    chart,
    netInvested,
    returnGain,
  });
  type Figures = Awaited<ReturnType<typeof figures>>;

  it.each([
    ["without a recent sale", undefined, 3],
    ["with a fund sold in the 30 days before", 20, 4],
  ])(
    "moves no money, scores only what stays, and undoes step by step, %s",
    async (_, sale, rows) => {
      seedLedger(sale);
      const before = await figures();
      expect(before.irr).toBeGreaterThan(0);

      expect(isError(await split())).toBe(false);
      const halves = await figures();
      expect(money(halves)).toEqual(money(before));
      expect(halves.reserved).toBe(0);
      expect(halves.accounts).toEqual([
        ["Emergency", 2000, "investable"],
        ["Main", 3000, "investable"],
      ]);

      expect(isError(await reserve())).toBe(false);
      const done = await figures();
      expect(money(done)).toEqual(money(before));
      expect(done.reserved).toBe(2000);
      // 3,000 over what is held without the reserve.
      expect(done.idle).toBeCloseTo((3000 / (before.held - 2000)) * 100, 1);
      expect(done.accounts).toEqual([
        ["Emergency", 2000, "reserved"],
        ["Main", 3000, "investable"],
      ]);

      expect(undoLatest()).toEqual({ ok: true });
      expect(await figures()).toEqual(halves);
      expect(undoLatest()).toEqual({ ok: true });
      expect(await figures()).toEqual(before);
      expect(marksOf(alice)).toEqual([]);
      expect(asUser(alice, () => listTransactionsByBucket(bucketOf(alice)))).toHaveLength(rows);
    },
  );

  it("says read_performance leaves the reserve out, and only when there is one", async () => {
    seedLedger();
    await split();
    const read = async (args: Record<string, unknown> = {}) => ({
      summary: text(await call(alice, "read_performance", { range: "1y", ...args })),
      full: data(await call(alice, "read_performance", { range: "1y", detail: "full", ...args })),
    });
    const before = await read();
    expect(before.summary).not.toContain("Reserved cash");
    expect(before.full).not.toHaveProperty("reservedCashLeftOut");

    await reserve();
    for (const args of [{}, { portfolio: "Alice-Portfolio" }]) {
      const after = await read(args);
      expect(after.summary).toContain("Reserved cash is left out of the return");
      expect(after.full.reservedCashLeftOut).toEqual({ startValue: 0, endValue: 2000 });
      expect(after.full.periodReturnPct).toBe(before.full.periodReturnPct);
    }
  });

  it("drops the purpose with the account when the split is undone first", async () => {
    seedLedger();
    await purpose({ account: "Main", role: "investable", label: "Idle" });
    await split();
    await reserve();
    const batch = asUser(alice, () => listChanges(alice, { limit: 5 })).changes[1];
    expect(asUser(alice, () => undoChange(alice, batch.id))).toEqual({ ok: true });
    expect(marksOf(alice).map((e) => e.ticker)).toEqual(["Main"]);

    await split();
    expect((await figures()).accounts).toEqual([
      ["Emergency", 2000, "investable"],
      ["Main", 3000, "investable"],
    ]);
  });

  it("moves no money by two balances on a day that already has one", async () => {
    seedLedger();
    await record(splitDate, [{ ticker: "Main", kind: "cash_balance", units: 5000 }]);
    const before = await figures();
    await splitByBalances();
    expect(money(await figures())).toEqual(money(before));
    await reserve();
    const done = await figures();
    expect(money(done)).toEqual(money(before));
    expect(done.reserved).toBe(2000);
  });

  it("moves the money when a baht move gives only its amount", async () => {
    seedLedger(20);
    const before = await figures();
    const res = await call(alice, "record_transactions", {
      portfolio: "Alice-Portfolio",
      transactions: [
        { ticker: "Main", kind: "withdraw", tradeDate: splitDate, amount: 2000 },
        { ticker: "Emergency", kind: "deposit", tradeDate: splitDate, amount: 2000 },
      ],
    });
    expect(isError(res)).toBe(false);
    const after = await figures();
    expect(money(after)).toEqual(money(before));
    expect(after.accounts).toEqual([
      ["Emergency", 2000, "investable"],
      ["Main", 3000, "investable"],
    ]);
  });

  it("takes a move on its own date when a later balance already includes it", async () => {
    seedLedger();
    const before = await figures();
    await record(daysAgo(5), [{ ticker: "Main", kind: "cash_balance", units: 3000 }]);
    await split();
    const after = await figures();
    expect([after.total, after.irr, after.returnGain]).toEqual([
      before.total,
      before.irr,
      before.returnGain,
    ]);
    expect(after.netInvested.at(-1)).toBe(before.netInvested.at(-1));
    expect(after.accounts).toEqual([
      ["Emergency", 2000, "investable"],
      ["Main", 3000, "investable"],
    ]);
  });

  // Known limits, both in docs/explanation/cash.md ("Moving money between accounts").
  // The new account's raise absorbs the sale's proceeds as if they had landed there,
  // while the old account's drop reads as money out.
  it.fails("with a recent sale, two balances move no money", async () => {
    seedLedger(20);
    const before = await figures();
    await splitByBalances();
    expect(money(await figures())).toEqual(money(before));
  });

  // The day's balance is counted after the withdrawal, so it reads as money put back in.
  it.fails("a withdraw on the date of a balance moves no money", async () => {
    seedLedger();
    await record(splitDate, [{ ticker: "Main", kind: "cash_balance", units: 5000 }]);
    const before = await figures();
    await split();
    expect(money(await figures())).toEqual(money(before));
  });
});
