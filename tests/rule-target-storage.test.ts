// A target made of rules, from the routes to the database and back: it never holds a list of
// funds as well, a version this app can't read is refused rather than guessed at, and undo
// puts the whole of it back or nothing.

import { beforeEach, describe, expect, it, vi } from "vitest";
import { PATCH } from "@/app/api/models/[id]/route";
import { POST } from "@/app/api/models/route";
import { runWithDbContext } from "@/lib/db/context";
import { createBucket, deleteBucket } from "@/lib/db/queries/buckets";
import {
  createCustomModel,
  getModelPortfolio,
  getOwnModelRow,
  prepareRules,
  restoreModelRow,
  updateModelPortfolio,
} from "@/lib/db/queries/models";
import { createHoldingViaLedger } from "@/lib/db/queries/project-holdings";
import type { TargetRulesInput } from "@/lib/portfolio/target-rules";
import { makeTestDbContext } from "@/tests/db-helpers";

const h = vi.hoisted(() => ({ ctx: null as ReturnType<typeof makeTestDbContext> | null }));
function ctx() {
  if (!h.ctx) throw new Error("test DB context not set");
  return h.ctx;
}
vi.mock("@/lib/api/with-db", () => ({
  withDb: async <T>(fn: () => T | Promise<T>) => {
    const { runWithDbContext } = await import("@/lib/db/context");
    return runWithDbContext(ctx(), fn);
  },
}));
const inDb = <T>(fn: () => T): T => runWithDbContext(ctx(), fn) as T;

const RULES: TargetRulesInput = {
  mix: { stocks: 80, min: 70, max: 90 },
  parts: [
    {
      name: "World",
      band: 5,
      maxHolding: 30,
      groups: [
        { name: "US", pct: 60, funds: [{ code: "example-us" }] },
        { name: "Rest", pct: 40, indexes: ["msci acwi ex usa"] },
      ],
    },
  ],
};
const MIX = [{ label: "World", pct: 100, ticker: "EXAMPLE-WORLD", color: "" }];

const send = (method: "POST" | "PATCH", body: unknown, id = "") => {
  const req = new Request(`http://localhost/api/models/${id}`, {
    method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return method === "POST" ? POST(req) : PATCH(req, { params: Promise.resolve({ id }) });
};
const raw = (id: string) =>
  ctx()
    .appSqlite.prepare("SELECT allocation, rules, ter FROM model_portfolios WHERE id = ?")
    .get(id) as { allocation: string; rules: string | null; ter: number | null };
const setRaw = (id: string, rules: string, allocation = "[]") =>
  ctx()
    .appSqlite.prepare("UPDATE model_portfolios SET rules = ?, allocation = ? WHERE id = ?")
    .run(rules, allocation, id);

beforeEach(() => {
  h.ctx = makeTestDbContext();
  inDb(() => {
    for (const id of ["Core", "Side"])
      createBucket({ id, name: id, typeLabel: "Free", icon: "wallet", color: "", brokerage: "X" });
    createHoldingViaLedger({
      bucketId: "Core",
      ticker: "EXAMPLE-US",
      englishName: "US fund",
      quoteSource: "market",
      units: 10,
      avgCost: 10,
    });
  });
});

describe("saving rules", () => {
  it("stores them without a list of funds or figures, spelled as held", async () => {
    const res = await send("POST", { name: "Plan", rules: RULES });
    expect(res.status).toBe(201);
    const model = await res.json();
    expect(model).toMatchObject({ kind: "rules", allocation: [], ter: null, expectedReturn: null });
    expect(model.rules).toMatchObject({ version: 1, mix: { stocks: 80 } });
    expect(model.rules.parts[0].groups[0].funds).toEqual([{ code: "EXAMPLE-US", kind: "listed" }]);
    expect(model.rules.parts[0].groups[1].indexes).toEqual(["MSCI ACWI ex USA"]);
    expect(raw(model.id)).toMatchObject({ allocation: "[]", ter: null });
  });

  it("keeps each group's id when the rules are saved again without ids", async () => {
    const made = await (await send("POST", { name: "Plan", rules: RULES })).json();
    const ids = made.rules.parts[0].groups.map((g: { id: string }) => g.id);
    const res = await send("PATCH", { rules: { ...RULES, mix: undefined } }, made.id);
    const after = await res.json();
    expect(after.rules.mix).toBeUndefined();
    expect(after.rules.parts[0].groups.map((g: { id: string }) => g.id)).toEqual(ids);
  });

  it.each([
    ["both kinds", { name: "X", rules: RULES, allocation: MIX }],
    ["neither kind", { name: "X" }],
    ["a version it doesn't know", { name: "X", rules: { ...RULES, version: 2 } }],
    ["no rule at all", { name: "X", rules: {} }],
    [
      "someone else's portfolio",
      { name: "X", rules: { ...RULES, countAs: [{ portfolioId: "nope", stocks: 50 }] } },
    ],
  ])("refuses %s", async (_what, body) => {
    expect((await send("POST", body)).status).toBe(400);
  });

  it("drops a portfolio deleted since, and nothing else, when saved again", () => {
    inDb(() => {
      const row = createCustomModel({
        name: "Plan",
        rules: prepareRules({ ...RULES, countAs: [{ portfolioId: "Side", stocks: 60 }] }),
      });
      deleteBucket("Side");
      const was = getModelPortfolio(row.id)?.rules;
      expect(was?.countAs).toHaveLength(1);
      if (!was) return;
      expect(prepareRules(was, was)).toEqual({ ...was, countAs: [] });
    });
  });

  it("tells a cash account by its portfolio, and asks which when two share a name", () => {
    inDb(() => {
      const cash = (bucketId: string) =>
        createHoldingViaLedger({
          bucketId,
          ticker: "Savings",
          englishName: "Savings",
          quoteSource: "cash",
          units: 100,
          avgCost: 1,
          assetClass: "cash",
        });
      cash("Core");
      const withCash = { ...RULES, outside: [{ code: "savings" }] };
      expect(prepareRules(withCash).outside).toEqual([{ code: "Savings", bucketId: "Core" }]);
      cash("Side");
      expect(() => prepareRules(withCash)).toThrow("More than one cash account");
    });
  });
});

describe("one kind of target for good", () => {
  it("refuses a list of funds on rules, and rules on a list of funds", async () => {
    const rules = await (await send("POST", { name: "Plan", rules: RULES })).json();
    const list = await (await send("POST", { name: "List", allocation: MIX })).json();
    expect(list).toMatchObject({ kind: "allocation", rules: null });
    const before = [raw(rules.id), raw(list.id)];
    for (const [id, body] of [
      [rules.id, { allocation: MIX }],
      [list.id, { rules: RULES }],
    ] as const) {
      const res = await send("PATCH", body, id);
      expect(res.status).toBe(400);
      expect((await res.json()).error).toBe("target_refused");
    }
    expect([raw(rules.id), raw(list.id)]).toEqual(before);
  });

  it("doesn't read, or write over, rules from a newer version", async () => {
    const made = await (await send("POST", { name: "Plan", rules: RULES })).json();
    setRaw(made.id, JSON.stringify({ version: 2, anything: true }));
    const read = inDb(() => getModelPortfolio(made.id));
    expect(read).toMatchObject({ kind: "unreadable", rules: null, allocation: [] });
    for (const body of [{ rules: RULES }, { allocation: MIX }])
      expect((await send("PATCH", body, made.id)).status).toBe(400);
    expect((await send("PATCH", { name: "Renamed" }, made.id)).status).toBe(200);
    expect(JSON.parse(raw(made.id).rules ?? "")).toEqual({ version: 2, anything: true });
  });

  it("takes a list of funds an older version of the app wrote over the rules", async () => {
    const made = await (await send("POST", { name: "Plan", rules: RULES })).json();
    setRaw(made.id, raw(made.id).rules ?? "", JSON.stringify(MIX));
    expect(inDb(() => getModelPortfolio(made.id))).toMatchObject({
      kind: "allocation",
      rules: null,
      allocation: MIX,
    });
    expect((await send("PATCH", { allocation: MIX }, made.id)).status).toBe(200);
    expect(raw(made.id).rules).toBeNull();
  });
});

describe("putting a target back", () => {
  it("restores the earlier rules whole", () => {
    inDb(() => {
      const row = createCustomModel({ name: "Plan", rules: prepareRules(RULES) });
      updateModelPortfolio(row.id, { rules: prepareRules({ ...RULES, parts: [] }, row.rules) });
      expect(restoreModelRow(row)).toBe(true);
      expect(getOwnModelRow(row.id)).toEqual(row);
    });
  });

  it("restores a snapshot taken before targets had rules", () => {
    inDb(() => {
      const { rules: _, ...old } = createCustomModel({ name: "List", allocation: MIX });
      updateModelPortfolio(old.id, { name: "Renamed" });
      expect(restoreModelRow(old as Parameters<typeof restoreModelRow>[0])).toBe(true);
      expect(getOwnModelRow(old.id)).toMatchObject({ name: "List", rules: null });
    });
  });
});

describe("sorting one holding", () => {
  it("writes to the rules as they are now, and only to what it names", async () => {
    const made = await (await send("POST", { name: "Plan", rules: RULES })).json();
    const [us, rest] = made.rules.parts[0].groups.map((g: { id: string }) => g.id);
    const place = (groupId: string | null) =>
      send("PATCH", { sort: [{ place: { fund: { code: "EXAMPLE-US" }, groupId } }] }, made.id);
    const groups = async (res: Promise<Response>) => {
      const { rules } = await (await res).json();
      return [
        ...rules.parts[0].groups.map((g: { funds: unknown[] }) => g.funds.length),
        rules.outside.length,
      ];
    };
    expect(await groups(place(rest))).toEqual([0, 1, 0]);
    expect(await groups(place(null))).toEqual([0, 0, 1]);
    expect(await groups(place(us))).toEqual([1, 0, 0]);
    expect((await place("gone")).status).toBe(400);
    const mixed = { name: "Renamed", sort: [{ place: { fund: { code: "X" }, groupId: null } }] };
    expect((await send("PATCH", mixed, made.id)).status).toBe(400);
    const list = await (await send("POST", { name: "List", allocation: MIX })).json();
    const sort = [{ place: { fund: { code: "X" }, groupId: null } }];
    expect((await send("PATCH", { sort }, list.id)).status).toBe(400);
    expect((await send("PATCH", { sort }, "someone-elses")).status).toBe(404);
  });

  it("saves several together, or none when one is refused", async () => {
    const made = await (await send("POST", { name: "Plan", rules: RULES })).json();
    const place = (code: string, groupId: string | null) => ({
      place: { fund: { code }, groupId },
    });
    const count = { count: { fund: { code: "EXAMPLE-MIX" }, stocks: 60 } };
    const two = [place("EXAMPLE-A", null), place("EXAMPLE-B", null), count];
    const refused = await send("PATCH", { sort: [...two, place("EXAMPLE-C", "gone")] }, made.id);
    expect(refused.status).toBe(400);
    expect(inDb(() => getOwnModelRow(made.id))?.rules).toEqual(
      expect.objectContaining({ outside: made.rules.outside, countAs: made.rules.countAs }),
    );
    const { rules } = await (await send("PATCH", { sort: two }, made.id)).json();
    expect(rules.outside.map((f: { code: string }) => f.code)).toEqual(["EXAMPLE-A", "EXAMPLE-B"]);
    expect(rules.countAs).toMatchObject([{ stocks: 60 }]);
  });
});

describe("naming a fund", () => {
  const hold = (ticker: string, quoteSource = "market", bucketId = "Core") =>
    createHoldingViaLedger({
      bucketId,
      ticker,
      englishName: ticker,
      quoteSource,
      units: 10,
      avgCost: 10,
    });
  const one = (fund: object): TargetRulesInput => ({
    parts: [{ name: "W", max: 50, groups: [{ name: "W", funds: [fund as { code: string }] }] }],
  });
  const settled = (fund: object) => inDb(() => prepareRules(one(fund))).parts[0].groups[0].funds[0];

  it("settles a Thai stock's plain code to the one held", () => {
    inDb(() => hold("EXAMPLE.BK"));
    expect(settled({ code: "example" })).toEqual({ code: "EXAMPLE.BK", kind: "listed" });
  });

  it("asks when a stock and a Thai fund held share the code, unless told which", () => {
    inDb(() => {
      hold("TWIN");
      hold("TWIN", "thai_mutual_fund", "Side");
    });
    expect(() => settled({ code: "TWIN" })).toThrow(/both/);
    expect(settled({ code: "TWIN", kind: "listed" })).toMatchObject({ kind: "listed" });
  });

  it("is copied without what it said about a portfolio deleted since", async () => {
    const countAs = [{ portfolioId: "Side", stocks: 60 }];
    const made = await (await send("POST", { name: "P", rules: { ...RULES, countAs } })).json();
    inDb(() => deleteBucket("Side"));
    const { rules } = made;
    expect((await send("POST", { name: "Copy", rules })).status).toBe(400);
    const res = await send("POST", { name: "Copy", rules, copyOf: made.id });
    expect(res.status).toBe(201);
    expect((await res.json()).rules).toEqual({ ...rules, countAs: [] });
  });
});
