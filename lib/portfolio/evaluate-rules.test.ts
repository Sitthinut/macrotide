import { describe, expect, it } from "vitest";
import { evaluateRules, type RuleHolding, type RuleResult } from "./evaluate-rules";
import {
  breachText,
  limitsShort,
  limitsText,
  missingText,
  nowText,
  openText,
  rulesHeadline,
  rulesTitle,
  shareText,
} from "./rules-text";
import {
  completeRules,
  placeHolding,
  type TargetRules,
  type TargetRulesInput,
} from "./target-rules";

let n = 0;
const rules = (r: TargetRulesInput): TargetRules => completeRules(r, () => `id${++n}`);

const held = (ticker: string, value: number, over: Partial<RuleHolding> = {}): RuleHolding => ({
  ticker,
  name: ticker,
  class: "equity",
  value,
  bucketId: "main",
  quoteSource: "market",
  ...over,
});
const cash = (ticker: string, value: number, over: Partial<RuleHolding> = {}) =>
  held(ticker, value, { class: "cash", quoteSource: "cash", ...over });
const tracks = (index: string): Partial<RuleHolding> => ({
  indexFacts: { tracks: index, family: index, region: null },
});

/** World 75 / US 25 give or take 5, a small satellite, 70% stocks and a reserve. */
const PLAN: TargetRulesInput = {
  mix: { stocks: 70, min: 65, max: 75 },
  parts: [
    {
      id: "core",
      name: "Index core",
      band: 5,
      groups: [
        { id: "world", name: "World", pct: 75, indexes: ["MSCI World", "MSCI ACWI"] },
        { id: "us", name: "US", pct: 25, indexes: ["S&P 500"] },
      ],
    },
    {
      id: "sat",
      name: "Satellite",
      max: 10,
      maxHolding: 4,
      groups: [{ id: "bets", name: "Bets", funds: [{ code: "BET-A" }, { code: "BET-B" }] }],
    },
  ],
  reserve: { min: 10_000 },
};
const ON_PLAN: RuleHolding[] = [
  held("WORLD-FUND", 48_000, tracks("MSCI World")),
  held("US-FUND", 16_000, tracks("S&P 500")),
  held("BET-A", 3_000),
  held("BET-B", 3_000),
  held("BOND", 25_000, { class: "bond" }),
  cash("Savings", 15_000, { reservedValue: 10_000 }),
];
const rule = (rs: readonly RuleResult[], id: string) => {
  const r = rs.find((x) => x.id === id);
  if (!r) throw new Error(`no rule ${id}`);
  return r;
};

describe("what each rule is a share of", () => {
  it("is on plan when every rule is worked out and inside", () => {
    const r = evaluateRules(rules(PLAN), ON_PLAN);
    expect(r).toMatchObject({ state: "inside", toSort: [], unpriced: [], base: 100_000 });
    expect(rulesHeadline(r)).toBe("On plan");
    expect(rule(r.rules, "mix").now).toBe(70);
    expect(rule(r.rules, "core:split")).toMatchObject({
      base: 64_000,
      groups: [
        { now: 75, min: 70, max: 80 },
        { now: 25, min: 20, max: 30 },
      ],
    });
    expect(rule(r.rules, "sat:share").now).toBe(6);
    expect(rule(r.rules, "sat:holding")).toMatchObject({ now: 3, largest: { code: "BET-A" } });
    expect(rule(r.rules, "reserve")).toMatchObject({ now: 10_000, base: null });
  });

  it("counts a mixed fund by its own stocks share", () => {
    const mix = rules({
      mix: { stocks: 68, min: 67, max: 69 },
      countAs: [{ fund: { code: "BALANCED" }, stocks: 60 }],
    });
    const r = evaluateRules(mix, [
      held("STOCKS", 50_000),
      held("BALANCED", 30_000, { class: "mixed" }),
      cash("Savings", 20_000),
    ]);
    expect(rule(r.rules, "mix")).toMatchObject({ now: 68, state: "inside" });
  });

  it("takes reserved cash out first, then counts a no-target portfolio once", () => {
    const managed = { bucketId: "managed", noTargetBy: "portfolio" as const };
    const holdings = [
      held("STOCKS", 50_000),
      held("BOND", 35_000, { class: "bond" }),
      held("MANAGED-A", 15_000, { ...managed, class: "mixed" }),
      cash("Managed cash", 5_000, { ...managed, reservedValue: 5_000 }),
    ];
    const target = rules({
      mix: { stocks: 60, min: 55 },
      parts: [{ id: "p", name: "Bets", max: 50, groups: [{ name: "B", funds: [] }] }],
      reserve: { min: 5_000 },
      countAs: [
        { portfolioId: "managed", stocks: 60 },
        // Dormant while the whole portfolio is marked.
        { portfolioId: "managed", fund: { code: "MANAGED-A" }, stocks: 0 },
      ],
      outside: [{ code: "STOCKS" }],
    });
    const r = evaluateRules(target, holdings);
    expect(r.base).toBe(100_000);
    expect(rule(r.rules, "mix").now).toBe(59);
    expect(rule(r.rules, "reserve").now).toBe(5_000);
    expect(r.toSort).toEqual([]);

    const leftOut = evaluateRules(rules({ mix: { stocks: 60, min: 55 } }), holdings);
    expect(leftOut.base).toBe(85_000);
    expect(leftOut.toSort).toEqual([]);
  });

  it("counts a no-target holding only in the portfolio it was set for, and never in a part", () => {
    const target = rules({
      mix: { stocks: 50, max: 60 },
      parts: [
        { id: "p", name: "Bets", max: 5, groups: [{ name: "B", funds: [{ code: "SAME" }] }] },
      ],
      countAs: [{ portfolioId: "a", fund: { code: "SAME" }, stocks: 100 }],
    });
    const r = evaluateRules(target, [
      held("SAME", 50, { bucketId: "a", noTargetBy: "holding" }),
      held("SAME", 30, { bucketId: "b", noTargetBy: "holding" }),
      held("BOND", 50, { class: "bond" }),
    ]);
    expect(r.base).toBe(100);
    expect(rule(r.rules, "mix").now).toBe(50);
    expect(rule(r.rules, "p:share")).toMatchObject({ now: 0, state: "inside" });
  });
});

describe("one place for each holding", () => {
  it("puts a fund the user named in its group, whatever index it tracks", () => {
    const holdings = [
      held("BET-A", 3_000, tracks("MSCI World")),
      held("WORLD-FUND", 72_000, tracks("MSCI World")),
      held("US-FUND", 25_000, tracks("S&P 500")),
    ];
    const r = evaluateRules(rules(PLAN), holdings);
    expect(r.assigned.map((a) => [a.code, a.groupId, a.by])).toEqual([
      ["WORLD-FUND", "world", "index"],
      ["US-FUND", "us", "index"],
      ["BET-A", "bets", "fund"],
    ]);
    const core = rule(r.rules, "core:split");
    expect(core.value + rule(r.rules, "sat:share").value).toBe(100_000);
  });

  it("only suggests a group for a fund that compares itself with an index", () => {
    const r = evaluateRules(rules(PLAN), [
      ...ON_PLAN,
      held("ACTIVE", 20_000, { indexFacts: { tracks: null, family: "MSCI World", region: null } }),
      held("FACTOR", 20_000, {
        indexFacts: { tracks: "S&P 500 Momentum", family: null, region: "us" },
      }),
      held("THEME", 20_000),
    ]);
    expect(r.toSort.map((t) => [t.code, t.needsGroup, t.suggestion?.groupId ?? null])).toEqual([
      ["ACTIVE", true, "world"],
      ["FACTOR", true, "us"],
      ["THEME", true, null],
    ]);
  });

  it("asks when two groups claim one fund", () => {
    const target = rules({
      parts: [
        {
          name: "Core",
          band: 5,
          groups: [
            { id: "a", name: "A", pct: 50, funds: [{ code: "NEW" }] },
            { id: "b", name: "B", pct: 50, funds: [{ code: "OLD" }] },
          ],
        },
      ],
    });
    const r = evaluateRules(target, [held("NEW", 100, { ledgerTicker: "OLD" })]);
    expect(r.toSort).toMatchObject([{ code: "NEW", candidates: ["a", "b"] }]);
    expect(r.state).toBe("unknown");
  });

  it("adds one fund up across portfolios for the single-holding limit", () => {
    const r = evaluateRules(rules(PLAN), [
      held("BET-A", 3_000, { bucketId: "one" }),
      held("bet-a", 3_000, { bucketId: "two" }),
      held("BOND", 94_000, { class: "bond" }),
    ]);
    expect(rule(r.rules, "sat:holding")).toMatchObject({
      now: 6,
      state: "outside",
      over: [{ code: "BET-A", value: 6_000 }],
    });
  });

  it("keeps a renamed fund, and doesn't follow a code another fund took", () => {
    const target = rules({
      parts: [
        {
          name: "Bets",
          max: 50,
          groups: [{ id: "g", name: "G", funds: [{ code: "CODE", projId: "P1" }] }],
        },
      ],
    });
    const of = (h: Partial<RuleHolding>, ticker = "CODE") =>
      evaluateRules(target, [held(ticker, 10, { quoteSource: "thai_mutual_fund", ...h })]).assigned
        .length;
    expect(of({ catalogProjId: "P1" })).toBe(1);
    expect(of({ catalogProjId: "P1", ledgerTicker: "CODE" }, "NEWCODE")).toBe(1);
    expect(of({ catalogProjId: "P1", positionKey: "@P1/main" })).toBe(1);
    expect(of({ catalogProjId: "P2" })).toBe(0);
  });

  it("keeps cash accounts of one name apart by portfolio", () => {
    const target = rules({
      parts: [
        {
          id: "p",
          name: "Ready money",
          max: 50,
          groups: [{ name: "Cash", funds: [{ code: "Savings", bucketId: "one" }] }],
        },
      ],
    });
    const r = evaluateRules(target, [
      cash("Savings", 40, { bucketId: "one" }),
      cash("Savings", 60, { bucketId: "two" }),
    ]);
    expect(rule(r.rules, "p:share").value).toBe(40);
    // Cash is in a part, so the other account could belong there too: ask.
    expect(r.toSort).toMatchObject([{ ref: { code: "Savings", bucketId: "two" } }]);
  });
});

describe("what isn't known", () => {
  const mix = rules({ mix: { stocks: 70, min: 65, max: 75 } });

  it("doesn't call a mix on plan while a holding has no price", () => {
    const r = evaluateRules(mix, [
      held("STOCKS", 70_000),
      held("BOND", 30_000, { class: "bond" }),
      held("NEW", 0, { valueMissing: "price" }),
    ]);
    expect(rule(r.rules, "mix")).toMatchObject({ state: "unknown", why: ["price"], now: null });
    expect(rulesHeadline(r)).toBe("1 holding without a price");
    expect(nowText(rule(r.rules, "mix"))).toBe("70% to 100%");
    expect(openText(rule(r.rules, "mix"))).toBe("A range until 1 holding has a price.");
    expect(missingText(rule(r.rules, "mix"))).toBe("1 holding has no price.");
  });

  it("names what would settle a range, counting a fund held twice once", () => {
    const text = (...extra: RuleHolding[]) =>
      openText(rule(evaluateRules(mix, [held("STOCKS", 70_000), ...extra]).rules, "mix"));
    expect(text(held("BOND", 30_000, { class: "bond" }))).toBeNull();
    const mixed = (code: string, bucketId: string) =>
      held(code, 10_000, { class: "mixed" as RuleHolding["class"], bucketId });
    expect(text(mixed("MIXED", "one"), mixed("MIXED", "two"))).toBe(
      "A range until 1 holding has a stocks %.",
    );
    expect(
      text(mixed("MIXED", "one"), mixed("OTHER", "one"), held("USD", 0, { valueMissing: "fx" })),
    ).toBe("A range until 2 holdings have a stocks % and 1 holding has an exchange rate.");
  });

  it("still calls a rule crossed when nothing unknown could uncross it", () => {
    const r = evaluateRules(mix, [
      held("STOCKS", 80_000),
      held("BOND", 20_000, { class: "bond" }),
      held("NEW", 0, { valueMissing: "fx" }),
    ]);
    expect(rule(r.rules, "mix").state).toBe("outside");
  });

  it("asks for a stocks share only when a mix rule needs it", () => {
    const gold = held("GOLD", 10_000, { class: "alternative" });
    const r = evaluateRules(mix, [
      held("STOCKS", 70_000),
      held("BOND", 20_000, { class: "bond" }),
      gold,
    ]);
    expect(rule(r.rules, "mix")).toMatchObject({ low: 70, high: 80, state: "unknown" });
    expect(r.toSort).toMatchObject([{ code: "GOLD", needsGroup: false, needsStocks: true }]);
    expect(rulesHeadline(r)).toBe("1 holding to sort");
    expect(evaluateRules(rules({ reserve: { min: 1 } }), [gold]).toSort).toEqual([]);
  });

  it("stays on plan when an unsorted holding is too small to change any answer", () => {
    const r = evaluateRules(rules(PLAN), [...ON_PLAN, held("TINY", 100)]);
    expect(r.toSort).toHaveLength(1);
    expect(r.state).toBe("inside");
  });

  it("has no split to measure in an empty part, while its lower limit still fails", () => {
    const [core] = PLAN.parts ?? [];
    const r = evaluateRules(rules({ parts: [{ ...core, min: 40 }] }), [
      held("BOND", 100, { class: "bond" }),
    ]);
    expect(rule(r.rules, "core:split")).toMatchObject({ state: "unknown", why: ["empty"] });
    expect(rule(r.rules, "core:share")).toMatchObject({ state: "outside", now: 0 });
  });

  it("is never on plan with nothing to measure", () => {
    for (const holdings of [[], [held("X", 100, { noTargetBy: "portfolio" })]])
      expect(evaluateRules(mix, holdings).state).toBe("unknown");
  });

  it("can't tell a reserve is short while an account has no exchange rate", () => {
    const reserve = rules({ reserve: { min: 100 } });
    const missing = cash("USD", 0, { valueMissing: "fx", reservedShare: 0.5 });
    expect(evaluateRules(reserve, [missing]).state).toBe("unknown");
    expect(evaluateRules(reserve, [missing, cash("THB", 100, { reservedValue: 100 })]).state).toBe(
      "inside",
    );
  });
});

it("leaves holdings to sort out of what the card says under a rule", () => {
  const mix = rules({ mix: { stocks: 50, min: 40 } });
  const mixed = held("MIXED", 20_000, { class: "mixed" });
  const of = (...more: RuleHolding[]) =>
    missingText(rule(evaluateRules(mix, [held("S", 50_000), mixed, ...more]).rules, "mix"));
  expect(of()).toBeNull();
  expect(of(cash("USD", 0, { valueMissing: "fx" }))).toBe("1 holding has no exchange rate.");
});

describe("an account with no exchange rate", () => {
  const usd = (reservedShare?: number) => cash("USD", 0, { valueMissing: "fx", reservedShare });
  const of = (target: TargetRulesInput, ...holdings: RuleHolding[]) =>
    evaluateRules(rules(target), holdings).state;

  it("is out of the mix when all of it is reserved", () => {
    const mix = { mix: { stocks: 95, min: 90 } };
    expect(of(mix, held("STOCKS", 100), usd(1))).toBe("inside");
    expect(of(mix, held("STOCKS", 100), usd())).toBe("unknown");
  });

  it("can't make up a reserve when none of it is reserved", () => {
    const reserve = { reserve: { min: 100 } };
    const some = cash("THB", 20, { reservedValue: 20 });
    expect(of(reserve, some, usd())).toBe("outside");
    expect(of(reserve, some, usd(0.5))).toBe("unknown");
  });

  it("is named when a reserve waits for it", () => {
    const r = evaluateRules(rules({ reserve: { min: 100 } }), [usd(1)]);
    expect(r.unpriced.map((u) => u.code)).toEqual(["USD"]);
    expect(rulesHeadline(r)).toBe("1 holding without a price");
  });

  it("leaves a large reserve no room to be a few satang short", () => {
    const short = cash("THB", 99_999_999.95, { reservedValue: 99_999_999.95 });
    expect(of({ reserve: { min: 100_000_000 } }, short)).toBe("outside");
  });
});

describe("limits", () => {
  const bets = (value: number) =>
    evaluateRules(rules(PLAN), [
      held("BET-A", value),
      held("BOND", 100_000 - value, { class: "bond" }),
    ]);

  it("are inclusive, and tested before rounding", () => {
    expect(rule(bets(4_000).rules, "sat:holding").state).toBe("inside");
    const over = rule(bets(4_010).rules, "sat:holding");
    expect(over.state).toBe("outside");
    expect(breachText(over)).toBe("Over the 4% limit for one holding in Satellite: BET-A (4.01%).");
    for (let v = 1; v < 100; v++) {
      const exact = evaluateRules(rules({ mix: { stocks: v, min: v, max: v } }), [
        held("S", v * 0.1),
        held("B", (100 - v) * 0.1, { class: "bond" }),
      ]);
      expect(exact.state).toBe("inside");
    }
  });

  it("don't hold cash waiting in a part to the limit for one holding", () => {
    const waiting = (bet: number) =>
      evaluateRules(
        rules({
          parts: [
            {
              name: "Bets",
              max: 10,
              maxHolding: 4,
              groups: [{ name: "B", funds: [{ code: "USD", bucketId: "main" }, { code: "BET" }] }],
            },
          ],
          outside: [{ code: "REST" }],
        }),
        [cash("USD", 8_000), held("BET", bet), held("REST", 92_000 - bet)],
      );
    const calm = waiting(1_000);
    expect(calm.state).toBe("inside");
    // Still part of the whole part's share.
    expect(calm.rules[0].now).toBeCloseTo(9);
    expect(calm.rules[1]).toMatchObject({ largest: { code: "BET" }, state: "inside" });
    expect(waiting(5_000).rules[1]).toMatchObject({ over: [{ code: "BET" }], state: "outside" });
  });

  it("never prints a share as equal to the limit it is past", () => {
    expect(shareText(4.01, [4])).toBe("4.01%");
    expect(shareText(3.9996, [4])).toBe("3.9996%");
    expect(shareText(4.000001, [4])).toBe("just over 4%");
    expect(shareText(4, [4])).toBe("4%");
    expect(shareText(72.04, [75])).toBe("72%");
  });

  it("gives a limit as many decimals as the share past it", () => {
    const r = evaluateRules(
      rules({
        parts: [{ name: "Bets", max: 4.048, groups: [{ name: "B", funds: [{ code: "B" }] }] }],
      }),
      [held("B", 4_049), held("BOND", 95_951, { class: "bond" })],
    );
    expect(breachText(r.rules[0])).toBe("Bets is 4.049%, over the 4.048% limit.");
  });

  it("says what a holding is at the least when nothing has a price", () => {
    const r = evaluateRules(
      rules({
        parts: [{ name: "Bets", maxHolding: 40, groups: [{ name: "B", funds: [{ code: "B" }] }] }],
      }),
      [held("B", 0, { valueMissing: "price" })],
    );
    expect(breachText(r.rules[0])).toBe("Over the 40% limit for one holding in Bets: B (100%).");
  });

  it("never prints a reserve as reaching what it is short of", () => {
    const text = (value: number, min = 100) => {
      const r = evaluateRules(rules({ reserve: { min } }), [
        cash("THB", value, { reservedValue: value }),
      ]).rules[0];
      return breachText(r) ?? nowText(r);
    };
    expect(text(99.8)).toBe("Reserved cash is ฿99.80, ฿0.20 short of ฿100.");
    expect(text(99.996)).toBe("Reserved cash is ฿99.99, ฿0.01 short of ฿100.");
    expect(text(60_000, 100_000)).toBe("Reserved cash is ฿60,000, ฿40,000 short of ฿100,000.");
    expect(text(100)).toBe("฿100");
  });

  it("counts both sides of one imbalance as one rule", () => {
    const r = evaluateRules(rules(PLAN), [
      held("WORLD-FUND", 52_500, tracks("MSCI World")),
      held("US-FUND", 17_500 * 3, tracks("S&P 500")),
      held("BOND", 45_000, { class: "bond" }),
      cash("Savings", 10_000, { reservedValue: 10_000 }),
    ]);
    expect(rulesHeadline(r)).toBe("World is under its limit");
    const split = rule(r.rules, "core:split");
    expect(breachText(split)).toBe("World is 50% of Index core, under its 70% limit.");
    expect(limitsText(split)).toBe("World 75%, US 25%, give or take 5%");
  });
});

// Whatever the unknowns turn out to be, the answer has to have been in the span that was
// shown, and a state given as certain has to be the one they lead to.
it("gives a span that holds whatever the unknowns turn out to be", () => {
  let seed = 7;
  const rnd = () => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648;
  };
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)];
  const [core, sat] = PLAN.parts ?? [];
  let certainSeen = 0;
  for (let round = 0; round < 3000; round++) {
    const holdings = Array.from({ length: 1 + Math.floor(rnd() * 6) }, (_, i) => {
      // One fund has one class, wherever it is held.
      const code = pick(["BET-A", "BET-B", `F${i}`, `F${i}`]);
      const cls = { "BET-A": "equity", "BET-B": "alternative" } as const;
      return held(code, Math.round(rnd() * 1000) + 1, {
        class:
          cls[code as keyof typeof cls] ??
          pick(["equity", "equity", "bond", "mixed", "alternative"] as const),
        bucketId: `b${i}`,
        ...pick([{}, tracks("MSCI World"), tracks("S&P 500")]),
        ...(rnd() < 0.15 ? { valueMissing: "price" as const } : {}),
      });
    });
    const base: TargetRulesInput = {
      ...PLAN,
      reserve: undefined,
      parts: [{ ...core, min: 20 }, sat],
    };
    const before = evaluateRules(rules(base), holdings);
    // Settle every unknown at random: a price, a group or none, a stocks share.
    const groups = ["world", "us", "bets", null];
    const chosen = new Map(
      before.toSort.filter((t) => t.needsGroup).map((t) => [t.code, pick(groups)]),
    );
    const named = (id: string) =>
      [...chosen].filter(([, g]) => g === id).map(([code]) => ({ code }));
    const settled = rules({
      ...base,
      parts: base.parts?.map((p) => ({
        ...p,
        groups: p.groups.map((g) => ({
          ...g,
          funds: [
            ...(g.funds ?? []),
            ...named(g.id ?? "").filter((f) => !g.funds?.some((x) => x.code === f.code)),
          ],
        })),
      })),
      outside: [...chosen].flatMap(([code, g]) => (g ? [] : [{ code }])),
      countAs: before.toSort
        .filter((t) => t.needsStocks)
        .map((t) => ({ fund: { code: t.code }, stocks: Math.round(rnd() * 100) })),
    });
    const after = evaluateRules(
      settled,
      holdings.map(({ valueMissing, ...h }) =>
        valueMissing ? { ...h, value: rnd() < 0.5 ? rnd() * 10 : rnd() * 1e6 } : h,
      ),
    );
    for (const a of after.rules) {
      const b = rule(before.rules, a.id);
      if (a.why.includes("empty")) continue;
      if (b.state !== "unknown") {
        certainSeen++;
        expect(a.state).toBe(b.state);
      }
      const spans =
        a.kind === "split" && b.kind === "split"
          ? a.groups.map((g, i) => [g, b.groups[i]] as const)
          : [[a, b] as const];
      for (const [x, y] of spans) {
        if (x.now == null || b.why.includes("empty")) continue;
        expect(x.now).toBeGreaterThanOrEqual(y.low - 1e-6);
        expect(x.now).toBeLessThanOrEqual(y.high + 1e-6);
      }
    }
  }
  expect(certainSeen).toBeGreaterThan(1000);
});

it("sorts a stock and a Thai fund with one code apart", () => {
  const stock = held("TWIN", 100);
  const fund = held("TWIN", 300, { quoteSource: "thai_mutual_fund" });
  const groups = [
    { id: "x", name: "X", pct: 50 },
    { id: "y", name: "Y", pct: 50 },
  ];
  const first = placeHolding(rules({ parts: [{ name: "P", band: 5, groups }] }), stock, "x");
  expect(evaluateRules(first, [stock, fund]).toSort).toMatchObject([{ value: 300 }]);
  const both = evaluateRules(placeHolding(first, fund, "y"), [stock, fund]);
  expect(both.toSort).toEqual([]);
  expect(both.assigned.map((a) => [a.groupId, a.value])).toEqual([
    ["y", 300],
    ["x", 100],
  ]);
});

it("names the one rule past its limits, and counts them when there are more", () => {
  const limits = rules({
    mix: { stocks: 80, min: 70, max: 90 },
    outside: [{ code: "W" }, { code: "B" }],
    parts: [
      { name: "Themes", max: 12, maxHolding: 10, groups: [{ name: "T", funds: [{ code: "T" }] }] },
    ],
  });
  const at = (theme: number, other: number) =>
    rulesHeadline(
      evaluateRules(limits, [
        held("T", theme),
        held("W", other),
        held("B", 100 - theme - other, { class: "bond" }),
      ]),
    );
  const past = evaluateRules(limits, [
    held("T", 11),
    held("W", 69),
    held("B", 20, { class: "bond" }),
  ]);
  expect(rulesTitle(past, (c) => c)).toBe("T is 11%, over its 10% limit.");
  expect(past.rules.map(limitsShort)).toEqual(["70–90%", "Up to 12%", "Up to 10%"]);
  expect(at(11, 69)).toBe("Largest in Themes is over its limit");
  expect(at(5, 45)).toBe("Stocks are under their limit");
  expect(at(13, 67)).toBe("2 rules to look at");
});
