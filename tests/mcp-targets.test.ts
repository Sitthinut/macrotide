// MCP target tools: reading templates, creating the caller's own, editing one,
// and pointing the plan's or a portfolio's target at one. Built-in templates and
// other users' templates and portfolios are never touched; every change is
// undoable from Connected apps, exactly or not at all.
import { randomUUID } from "node:crypto";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { POST } from "@/app/mcp/route";
import { auth } from "@/lib/auth";
import { mcpResource } from "@/lib/auth/base-url";
import { appDb, appSqlite, marketDb, marketSqlite } from "@/lib/db/client";
import { type DbContext, runWithDbContext } from "@/lib/db/context";
import { createBucket, getBucket } from "@/lib/db/queries/buckets";
import { listHoldings } from "@/lib/db/queries/holdings";
import {
  createModelPortfolio,
  getModelPortfolio,
  getOwnModelRow,
  updateModelPortfolio,
} from "@/lib/db/queries/models";
import { getPlan, upsertPlan } from "@/lib/db/queries/plan";
import { createHoldingViaLedger } from "@/lib/db/queries/project-holdings";
import { oauthClient, oauthConsent, user as userTable } from "@/lib/db/schema";
import { listChanges, undoChange } from "@/lib/mcp/changes";
import { MCP_EDIT_SCOPE, MCP_READ_SCOPE, MCP_WRITE_SCOPE } from "@/lib/mcp/scopes";

const CLIENT_ID = "https://client.example/oauth/targets-test.json";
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
  const client = new Client({ name: "targets-test", version: "1.0.0" });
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
let builtInId: string;
const MIX = [
  { label: "Global equity", ticker: "EXAMPLE-FUND-A", pct: 60, assetClass: "equity" },
  { label: "Bonds", ticker: "EXAMPLE-FUND-B", pct: 40, assetClass: "bond" },
];

beforeAll(() => {
  const now = new Date();
  appDb
    .insert(oauthClient)
    .values({
      id: randomUUID(),
      clientId: CLIENT_ID,
      redirectUris: "[]",
      name: "Targets Test App",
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
  builtInId = `builtin-${randomUUID()}`;
  // A built-in is null-owned and shared; insert it outside any user's scope.
  runWithDbContext({ ...ownerCtx(alice), userId: null }, () =>
    createModelPortfolio({
      id: builtInId,
      name: `Example Built-in ${builtInId.slice(-6)}`,
      builtIn: true,
      allocation: [{ label: "Equity", pct: 100, color: "var(--accent)" }],
      expectedReturn: 6.8,
      expectedVolatility: 11.5,
      ter: 0.45,
    }),
  );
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

const sortOne = (userId: string, { model, ...item }: Record<string, unknown>) =>
  call(userId, "sort_target_holdings", { ...(model ? { model } : {}), sorts: [item] });

function ownModel(userId: string, name = "Alice mix"): string {
  return asUser(userId, () =>
    createModelPortfolio({
      id: `m-${randomUUID()}`,
      name,
      builtIn: false,
      allocation: [{ label: "Equity", pct: 100, color: "#000", assetClass: "equity" }],
    }),
  ).id;
}

const latestChange = (userId: string) =>
  asUser(userId, () => listChanges(userId, { limit: 1 })).changes[0];

describe("who gets the target tools", () => {
  it("read lists read_target_models; write adds create; edit adds edit and set_target", async () => {
    const names = async (scope: string) => {
      const c = await connect(await accessToken(alice, scope));
      const list = (await c.listTools()).tools.map((t) => t.name);
      await c.close();
      return list;
    };
    const read = await names(`offline_access ${MCP_READ_SCOPE}`);
    expect(read).toContain("read_target_models");
    expect(read).not.toContain("create_target_model");
    expect(read).not.toContain("set_no_target");
    const write = await names(READ_WRITE);
    expect(write).toContain("create_target_model");
    expect(write).not.toContain("set_no_target");
    expect(write).not.toContain("set_target");
    expect(write).not.toContain("edit_target_model");
    const edit = await names(READ_EDIT);
    expect(edit).toEqual(
      expect.arrayContaining(["set_target", "edit_target_model", "set_no_target"]),
    );
  });
});

describe("read_target_models", () => {
  it("lists built-ins and the caller's own templates, never another user's, with their targets", async () => {
    const mine = ownModel(alice, "Alice only");
    ownModel(bob, "Bob only");
    asUser(alice, () => upsertPlan({ markdown: "", selectedModelId: mine }));
    const res = await call(alice, "read_target_models", { detail: "full" });
    const models = data(res).models as {
      id: string;
      name: string;
      targetOf: string[];
      figures: { estimated: boolean };
    }[];
    const names = models.map((m) => m.name);
    expect(names).toContain("Alice only");
    expect(names).not.toContain("Bob only");
    const own = models.find((m) => m.id === mine);
    expect(own?.targetOf).toEqual(["plan"]);
    expect(own?.figures.estimated).toBe(true);
    expect(models.find((m) => m.id === builtInId)?.figures.estimated).toBe(false);
  });
});

describe("create_target_model", () => {
  it("creates the caller's own template from a mix, with estimated figures, and undo removes it", async () => {
    const res = await call(
      alice,
      "create_target_model",
      { name: "My 60/40", mix: MIX },
      READ_WRITE,
    );
    expect(isError(res)).toBe(false);
    const id = data(res).id as string;
    const row = asUser(alice, () => getOwnModelRow(id));
    expect(row).toMatchObject({ name: "My 60/40", builtIn: false, userId: alice });
    // 60% equity, 40% bonds under the per-class assumptions.
    expect(row?.expectedReturn).toBe(5.4);
    expect(asUser(bob, () => getModelPortfolio(id))).toBeUndefined();
    expect(asUser(alice, () => undoChange(alice, latestChange(alice).id))).toEqual({ ok: true });
    expect(asUser(alice, () => getOwnModelRow(id))).toBeUndefined();
  });

  it("copies a built-in with basedOn, leaving the built-in as it was", async () => {
    const res = await call(
      alice,
      "create_target_model",
      { name: "My copy", basedOn: builtInId },
      READ_WRITE,
    );
    const id = data(res).id as string;
    expect(asUser(alice, () => getOwnModelRow(id))?.allocation).toEqual([
      { label: "Equity", pct: 100, color: "var(--accent)" },
    ]);
    expect(asUser(alice, () => getModelPortfolio(builtInId))?.expectedReturn).toBe(6.8);
  });

  it("refuses a mix that doesn't add up to 100% and saves nothing", async () => {
    const res = await call(
      alice,
      "create_target_model",
      { name: "Short", mix: [{ ticker: "EXAMPLE-FUND-A", pct: 70 }] },
      READ_WRITE,
    );
    expect(isError(res)).toBe(true);
    expect(text(res)).toContain("add up to 70%");
    expect(latestChange(alice)).toBeUndefined();
  });
});

describe("edit_target_model", () => {
  it("refuses a built-in and another user's template", async () => {
    const builtIn = await call(alice, "edit_target_model", { model: builtInId, mix: MIX });
    expect(isError(builtIn)).toBe(true);
    expect(text(builtIn)).toContain("read-only");
    const theirs = ownModel(bob, "Bob only");
    const other = await call(alice, "edit_target_model", { model: theirs, name: "Taken" });
    expect(isError(other)).toBe(true);
    expect(asUser(bob, () => getOwnModelRow(theirs))?.name).toBe("Bob only");
  });

  it("re-estimates the figures, and undo puts the earlier row back exactly", async () => {
    const id = ownModel(alice);
    const before = asUser(alice, () => getOwnModelRow(id));
    const res = await call(alice, "edit_target_model", { model: id, mix: MIX });
    expect(isError(res)).toBe(false);
    expect(asUser(alice, () => getOwnModelRow(id))?.expectedReturn).toBe(5.4);
    expect(asUser(alice, () => undoChange(alice, latestChange(alice).id))).toEqual({ ok: true });
    expect(asUser(alice, () => getOwnModelRow(id))).toEqual(before);
  });

  it("refuses to undo once the template was edited again", async () => {
    const id = ownModel(alice);
    await call(alice, "edit_target_model", { model: id, mix: MIX });
    const change = latestChange(alice);
    asUser(alice, () => updateModelPortfolio(id, { name: "Changed by hand" }));
    const undo = asUser(alice, () => undoChange(alice, change.id));
    expect(undo).toMatchObject({ ok: false, error: "changed_since" });
    expect(asUser(alice, () => getOwnModelRow(id))?.name).toBe("Changed by hand");
  });
});

describe("set_target", () => {
  it("sets the plan's target and a portfolio's, and undo restores each", async () => {
    const id = ownModel(alice);
    const plan = await call(alice, "set_target", { model: id });
    expect(isError(plan)).toBe(false);
    expect(asUser(alice, () => getPlan()?.selectedModelId)).toBe(id);
    const planChange = latestChange(alice);

    const pf = await call(alice, "set_target", { model: builtInId, portfolio: "Alice-Portfolio" });
    expect(isError(pf)).toBe(false);
    expect(asUser(alice, () => getBucket(bucketOf(alice))?.targetModelId)).toBe(builtInId);

    expect(asUser(alice, () => undoChange(alice, latestChange(alice).id))).toEqual({ ok: true });
    expect(asUser(alice, () => getBucket(bucketOf(alice))?.targetModelId)).toBeNull();
    expect(asUser(alice, () => undoChange(alice, planChange.id))).toEqual({ ok: true });
    expect(asUser(alice, () => getPlan()?.selectedModelId)).toBeNull();
  });

  it("never reaches another user's template or portfolio", async () => {
    const theirs = ownModel(bob, "Bob only");
    const model = await call(alice, "set_target", { model: theirs });
    expect(isError(model)).toBe(true);
    const portfolio = await call(alice, "set_target", {
      model: builtInId,
      portfolio: bucketOf(bob),
    });
    expect(isError(portfolio)).toBe(true);
    expect(asUser(bob, () => getBucket(bucketOf(bob))?.targetModelId)).toBeNull();
  });

  it("refuses to undo a template's creation while a target uses it", async () => {
    const created = await call(alice, "create_target_model", { name: "Fresh", mix: MIX });
    const createChange = latestChange(alice);
    await call(alice, "set_target", { model: data(created).id as string });
    const undo = asUser(alice, () => undoChange(alice, createChange.id));
    expect(undo).toMatchObject({ ok: false, error: "changed_since" });
    expect(asUser(alice, () => getOwnModelRow(data(created).id as string))).toBeDefined();
  });

  it("refuses to undo once the target was changed since", async () => {
    const id = ownModel(alice);
    await call(alice, "set_target", { model: id });
    const change = latestChange(alice);
    asUser(alice, () => upsertPlan({ markdown: "", selectedModelId: builtInId }));
    expect(asUser(alice, () => undoChange(alice, change.id))).toMatchObject({
      ok: false,
      error: "changed_since",
    });
    expect(asUser(alice, () => getPlan()?.selectedModelId)).toBe(builtInId);
  });
});

const RULES = {
  mix: { stocks: 80, min: 70, max: 90 },
  parts: [
    {
      name: "World",
      band: 5,
      groups: [
        { name: "US", pct: 60, funds: ["EXAMPLE-US"], indexes: ["S&P 500"] },
        { name: "Rest", pct: 40, funds: ["EXAMPLE-REST"] },
      ],
    },
  ],
  reserve: { min: 1000 },
};

describe("a target made of rules", () => {
  const hold = (ticker: string, units = 10, quoteSource = "market") =>
    createHoldingViaLedger({
      bucketId: bucketOf(alice),
      ticker,
      englishName: ticker,
      quoteSource,
      units,
      avgCost: 10,
      assetClass: quoteSource === "cash" ? "cash" : "equity",
    });
  const rulesOf = (id: string) => asUser(alice, () => getModelPortfolio(id))?.rules;
  const undo = () => asUser(alice, () => undoChange(alice, latestChange(alice).id));
  async function create(): Promise<string> {
    const res = await call(alice, "create_target_model", { name: "My rules", rules: RULES });
    expect(text(res)).toContain('Created the template "My rules": rules: Stocks 80%, from 70%');
    expect(isError(res)).toBe(false);
    return data(res).id as string;
  }
  /** As read, so it can be changed and sent back. */
  async function readRules(id: string) {
    const res = await call(alice, "read_target_models", { detail: "full" });
    const models = data(res).models as { id: string; kind?: string; rules?: typeof RULES }[];
    return models.find((m) => m.id === id);
  }

  it("is created, read without figures, and sent back unchanged", async () => {
    const id = await create();
    const stored = rulesOf(id);
    const read = await readRules(id);
    expect(read).toMatchObject({ kind: "rules", mix: [], figures: null });
    expect(read?.rules?.parts[0].groups[0].funds).toEqual(["EXAMPLE-US"]);
    const summary = text(await call(alice, "read_target_models", {}));
    expect(summary).toContain("any fund tracking S&P 500");
    expect(summary).not.toContain("vol ?%");
    const res = await call(alice, "edit_target_model", { model: id, rules: read?.rules });
    expect(isError(res)).toBe(false);
    expect(rulesOf(id)).toEqual(stored);
  });

  it("takes a fund with the portfolio that holds it, and refuses one not held there", async () => {
    asUser(alice, () => hold("EXAMPLE-HELD"));
    const portfolio = "alice-Portfolio";
    const rules = (code: string) => ({
      parts: [{ name: "W", max: 50, groups: [{ name: "W", funds: [{ code, portfolio }] }] }],
    });
    const made = await call(alice, "create_target_model", {
      name: "Held",
      rules: rules("EXAMPLE-HELD"),
    });
    expect(rulesOf(data(made).id as string)?.parts[0].groups[0].funds).toEqual([
      { code: "EXAMPLE-HELD", kind: "listed" },
    ]);
    const args = { name: "Not held", rules: rules("EXAMPLE-NOWHERE") };
    expect(isError(await call(alice, "create_target_model", args))).toBe(true);
  });

  it("is copied with its rules", async () => {
    const id = await create();
    const res = await call(alice, "create_target_model", { name: "Copy", basedOn: id });
    expect(rulesOf(data(res).id as string)).toEqual(rulesOf(id));
  });

  it("keeps its kind, and refuses what it can't check or doesn't know", async () => {
    const id = await create();
    const list = ownModel(alice);
    const before = [rulesOf(id), asUser(alice, () => getOwnModelRow(list))];
    for (const args of [
      { model: id, mix: MIX },
      { model: list, rules: RULES },
      { model: id, rules: { mix: { stocks: 80 } } },
      { model: id, rules: { mix: { stocks: 80, maximum: 90 } } },
      { model: id, rules: { ...RULES, countAs: [{ portfolio: "nowhere", stocks: 50 }] } },
    ])
      expect(isError(await call(alice, "edit_target_model", args))).toBe(true);
    expect([rulesOf(id), asUser(alice, () => getOwnModelRow(list))]).toEqual(before);
    const both = { name: "Both", mix: MIX, rules: RULES };
    expect(isError(await call(alice, "create_target_model", both))).toBe(true);
  });

  it("puts the earlier rules back whole, and only when nothing changed since", async () => {
    const id = await create();
    const before = rulesOf(id);
    const edit = (min: number) =>
      call(alice, "edit_target_model", { model: id, rules: { ...RULES, reserve: { min } } });
    await edit(2000);
    expect(latestChange(alice).detail?.items[0].fields).toMatchObject([
      { name: "Rules", after: expect.stringContaining("Reserved cash: at least ฿2,000") },
    ]);
    expect(undo()).toEqual({ ok: true });
    expect(rulesOf(id)).toEqual(before);
    await edit(3000);
    asUser(alice, () => updateModelPortfolio(id, { name: "Renamed since" }));
    expect(undo()).toMatchObject({ ok: false });
    expect(rulesOf(id)?.reserve).toEqual({ min: 3000 });
  });

  it("undoes an edit logged before targets could have rules", async () => {
    const id = ownModel(alice);
    await call(alice, "edit_target_model", { model: id, name: "New name" });
    const change = latestChange(alice).id;
    appSqlite
      .prepare(
        "UPDATE mcp_change SET undo = json_remove(undo, '$.before.rules', '$.after.rules') WHERE id = ?",
      )
      .run(change);
    expect(asUser(alice, () => undoChange(alice, change))).toEqual({ ok: true });
    expect(asUser(alice, () => getOwnModelRow(id))).toMatchObject({ name: "Alice mix" });
  });

  it("sorts a holding in one step, leaving every other rule, and undoes it", async () => {
    const id = await create();
    asUser(alice, () => {
      upsertPlan({ markdown: "", selectedModelId: id });
      hold("EXAMPLE-NEW");
      hold("Savings", 100, "cash");
    });
    const before = rulesOf(id);
    const res = await sortOne(alice, {
      holding: "example-new",
      group: "World / Rest",
      stocks: 60,
    });
    expect(text(res)).toContain(
      'Sorted EXAMPLE-NEW in the target "My rules": in World / Rest, as 60% stocks',
    );
    const after = rulesOf(id);
    expect(after?.parts[0].groups[1].funds.map((f) => f.code)).toEqual([
      "EXAMPLE-REST",
      "EXAMPLE-NEW",
    ]);
    expect(after?.countAs).toEqual([{ fund: { code: "EXAMPLE-NEW", kind: "listed" }, stocks: 60 }]);
    expect({ ...after, parts: null, countAs: null }).toEqual({
      ...before,
      parts: null,
      countAs: null,
    });
    expect(undo()).toEqual({ ok: true });
    expect(rulesOf(id)).toEqual(before);

    await sortOne(alice, { holding: "Savings", group: null });
    expect(rulesOf(id)?.outside).toEqual([{ code: "Savings", bucketId: bucketOf(alice) }]);
    const asStocks = { holding: "Savings", stocks: 60 };
    expect(text(await sortOne(alice, asStocks))).toContain("is cash");
    await sortOne(alice, { holding: "Savings", group: "US" });
    expect(rulesOf(id)?.outside).toEqual([]);
  });

  it("sorts several holdings as one change with one undo, or none of them", async () => {
    const id = await create();
    asUser(alice, () => {
      upsertPlan({ markdown: "", selectedModelId: id });
      hold("EXAMPLE-NEW");
      hold("EXAMPLE-OLD");
      hold("EXAMPLE-MIX");
      hold("Savings", 100, "cash");
    });
    const before = rulesOf(id);
    const logged = latestChange(alice).id;
    const sorts = [
      { holding: "EXAMPLE-OLD", group: null },
      { holding: "EXAMPLE-NEW", group: "World / Rest" },
      { holding: "Savings", group: null },
      { holding: "EXAMPLE-MIX", stocks: 60 },
    ];
    for (const bad of [
      { holding: "EXAMPLE-NOT-HELD", group: null },
      { holding: "Savings", stocks: 50 },
      { holding: "example-new", group: "US" },
    ]) {
      const refused = await call(alice, "sort_target_holdings", { sorts: [...sorts, bad] });
      expect(isError(refused)).toBe(true);
      expect(rulesOf(id)).toEqual(before);
    }
    expect(latestChange(alice).id).toBe(logged);

    const res = await call(alice, "sort_target_holdings", { sorts });
    expect(text(res)).toContain(
      'Sorted 4 holdings in the target "My rules": EXAMPLE-OLD, Savings: not in a group; ' +
        "EXAMPLE-NEW: in World / Rest; EXAMPLE-MIX: as 60% stocks",
    );
    const after = rulesOf(id);
    expect(after?.outside.map((f) => f.code)).toEqual(["EXAMPLE-OLD", "Savings"]);
    expect(after?.parts[0].groups[1].funds.map((f) => f.code)).toContain("EXAMPLE-NEW");
    expect(after?.countAs).toMatchObject([{ fund: { code: "EXAMPLE-MIX" }, stocks: 60 }]);
    expect(undo()).toEqual({ ok: true });
    expect(rulesOf(id)).toEqual(before);
  });

  it("asks which one when two portfolios share a name", async () => {
    const id = await create();
    const twin = randomUUID();
    asUser(alice, () => {
      const own = getBucket(bucketOf(alice));
      createBucket({ ...own, id: twin, name: "alice-portfolio" } as Parameters<
        typeof createBucket
      >[0]);
    });
    const counted = (portfolio: string) => ({
      model: id,
      rules: { ...RULES, countAs: [{ portfolio, stocks: 50 }] },
    });
    const res = await call(alice, "edit_target_model", counted("Alice-Portfolio"));
    expect(text(res)).toContain("More than one portfolio");
    await call(alice, "edit_target_model", counted(twin));
    expect(rulesOf(id)?.countAs).toEqual([{ portfolioId: twin, stocks: 50 }]);
  });

  it("takes a code for the security held now, not a cash account of that name", async () => {
    const id = await create();
    asUser(alice, () => {
      upsertPlan({ markdown: "", selectedModelId: id });
      hold("EXAMPLE-X", 100, "cash");
    });
    await sortOne(alice, { holding: "EXAMPLE-X", group: null });
    asUser(alice, () => {
      createBucket({
        ...getBucket(bucketOf(alice)),
        id: "second",
        name: "Second",
      } as Parameters<typeof createBucket>[0]);
      createHoldingViaLedger({
        bucketId: "second",
        ticker: "EXAMPLE-X",
        englishName: "A fund",
        quoteSource: "market",
        units: 1,
        avgCost: 1,
      });
    });
    const res = await sortOne(alice, {
      holding: "EXAMPLE-X",
      portfolio: "Second",
      group: "US",
    });
    expect(isError(res)).toBe(false);
    expect(rulesOf(id)?.parts[0].groups[0].funds).toContainEqual({
      code: "EXAMPLE-X",
      kind: "listed",
    });
    expect(rulesOf(id)?.outside).toEqual([{ code: "EXAMPLE-X", bucketId: bucketOf(alice) }]);
  });

  it("counts a no-target portfolio as the share given, and puts nothing of it in a group", async () => {
    const id = await create();
    asUser(alice, () => {
      upsertPlan({ markdown: "", selectedModelId: id });
      hold("EXAMPLE-KEPT");
    });
    const count = { portfolio: "Alice-Portfolio", stocks: 60 };
    expect(isError(await sortOne(alice, count))).toBe(true);
    await call(alice, "set_no_target", { portfolio: "Alice-Portfolio", noTarget: true });
    const marked = rulesOf(id);
    const grouped = { holding: "EXAMPLE-KEPT", group: "US" };
    expect(isError(await sortOne(alice, grouped))).toBe(true);
    expect(rulesOf(id)).toEqual(marked);
    // The same fund may count in another portfolio, where "not in a group" would take its group away.
    const none = { holding: "EXAMPLE-KEPT", group: null };
    expect(isError(await sortOne(alice, none))).toBe(true);
    expect(rulesOf(id)).toEqual(marked);
    expect(isError(await sortOne(alice, count))).toBe(false);
    expect(rulesOf(id)?.countAs).toEqual([{ portfolioId: bucketOf(alice), stocks: 60 }]);
    await sortOne(alice, { ...count, stocks: null });
    expect(rulesOf(id)?.countAs).toEqual([]);
  });

  it("never reaches another user's target or holdings", async () => {
    const id = await create();
    const sort = { model: id, holding: "EXAMPLE-NEW", group: "US" };
    expect(isError(await sortOne(bob, sort))).toBe(true);
    expect(isError(await call(bob, "edit_target_model", { model: id, rules: RULES }))).toBe(true);
    asUser(bob, () =>
      createHoldingViaLedger({
        bucketId: bucketOf(bob),
        ticker: "EXAMPLE-BOB",
        englishName: "Bob fund",
        quoteSource: "market",
        units: 1,
        avgCost: 1,
      }),
    );
    const theirs = { model: id, holding: "EXAMPLE-BOB", group: "US" };
    expect(isError(await sortOne(alice, theirs))).toBe(true);
    const counted = { ...RULES, countAs: [{ portfolio: bucketOf(bob), stocks: 50 }] };
    expect(isError(await call(alice, "edit_target_model", { model: id, rules: counted }))).toBe(
      true,
    );
  });
});

describe("set_no_target", () => {
  const hold = (ticker: string, quoteSource: string) =>
    asUser(alice, () =>
      createHoldingViaLedger({
        bucketId: bucketOf(alice),
        ticker,
        englishName: ticker,
        quoteSource,
        units: 100,
        avgCost: 1,
        assetClass: quoteSource === "cash" ? "cash" : "equity",
      }),
    );
  const marks = () =>
    asUser(alice, () => ({
      portfolio: getBucket(bucketOf(alice))?.noTarget,
      holdings: listHoldings(bucketOf(alice))
        .filter((h) => h.noTarget)
        .map((h) => h.ticker),
    }));

  it("marks a portfolio, keeps its target, and undo clears the mark", async () => {
    const id = ownModel(alice);
    await call(alice, "set_target", { model: id, portfolio: "Alice-Portfolio" });
    const res = await call(alice, "set_no_target", {
      portfolio: "Alice-Portfolio",
      noTarget: true,
    });
    expect(isError(res)).toBe(false);
    expect(marks().portfolio).toBe(true);
    expect(asUser(alice, () => getBucket(bucketOf(alice))?.targetModelId)).toBe(id);

    const read = await call(alice, "read_target_models", {});
    expect(text(read)).toContain('Marked "no target": the "Alice-Portfolio" portfolio.');
    expect(text(read)).toContain('ignored while it is marked "no target"');

    const change = latestChange(alice);
    const other = await call(alice, "set_target", { model: null, portfolio: "Alice-Portfolio" });
    expect(text(other)).not.toContain("ignored");
    const again = await call(alice, "set_target", { model: id, portfolio: "Alice-Portfolio" });
    expect(text(again)).toContain("ignored until that mark is cleared");

    expect(change.detail?.items[0].fields?.[0]).toMatchObject({
      before: "Counts toward the target",
      after: "No target",
    });
    expect(asUser(alice, () => undoChange(alice, change.id))).toEqual({ ok: true });
    expect(marks().portfolio).toBe(false);
  });

  it("marks one holding, refuses a repeat, and won't undo once it was changed again", async () => {
    hold("EXAMPLE-FUND-A", "market");
    hold("EXAMPLE-FUND-B", "market");
    const args = { portfolio: "Alice-Portfolio", holding: "example-fund-a", noTarget: true };
    expect(isError(await call(alice, "set_no_target", args))).toBe(false);
    expect(marks().holdings).toEqual(["EXAMPLE-FUND-A"]);
    const marked = latestChange(alice);

    const again = await call(alice, "set_no_target", args);
    expect(isError(again)).toBe(true);
    expect(text(again)).toContain('marked "no target" already');

    await call(alice, "set_no_target", { ...args, noTarget: false });
    expect(asUser(alice, () => undoChange(alice, marked.id))).toMatchObject({
      ok: false,
      error: "changed_since",
    });
    expect(marks().holdings).toEqual([]);
  });

  it.each([undefined, "EXAMPLE-FUND-A"])(
    "undoes newest first after on, off, on (holding: %s)",
    async (holding) => {
      hold("EXAMPLE-FUND-A", "market");
      hold("EXAMPLE-FUND-B", "market");
      const on = () => (holding ? marks().holdings.length === 1 : marks().portfolio);
      const set = async (noTarget: boolean) => {
        await call(alice, "set_no_target", { portfolio: "Alice-Portfolio", holding, noTarget });
        return latestChange(alice).id;
      };
      const undo = (id: string) => asUser(alice, () => undoChange(alice, id));
      const ids = [await set(true), await set(false), await set(true)];
      expect(undo(ids[0])).toMatchObject({ ok: false, error: "changed_since" });
      expect(on()).toBe(true);
      for (const [i, after] of [
        [2, false],
        [1, true],
        [0, false],
      ] as const) {
        expect(undo(ids[i])).toEqual({ ok: true });
        expect(on()).toBe(after);
      }
    },
  );

  it("refuses a cash account and names the tool for it", async () => {
    hold("EXAMPLE-SAVINGS", "cash");
    const res = await call(alice, "set_no_target", {
      portfolio: "Alice-Portfolio",
      holding: "EXAMPLE-SAVINGS",
      noTarget: true,
    });
    expect(isError(res)).toBe(true);
    expect(text(res)).toContain("set_cash_purpose");
    expect(marks().holdings).toEqual([]);
  });

  it("refuses an unknown holding, and another user's portfolio", async () => {
    hold("EXAMPLE-FUND-A", "market");
    const unknown = await call(alice, "set_no_target", {
      portfolio: "Alice-Portfolio",
      holding: "EXAMPLE-NOPE",
      noTarget: true,
    });
    expect(text(unknown)).toContain("It holds: EXAMPLE-FUND-A");
    const theirs = await call(alice, "set_no_target", { portfolio: bucketOf(bob), noTarget: true });
    expect(isError(theirs)).toBe(true);
    expect(asUser(bob, () => getBucket(bucketOf(bob))?.noTarget)).toBe(false);
  });
});
