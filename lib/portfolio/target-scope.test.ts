import { describe, expect, it } from "vitest";
import type { Holding, MixSlice } from "@/lib/static/types";
import { buildNamedChecks } from "./checks";
import { computeHealth, rebalanceHint, summarizeHealth } from "./health";
import { scorePortfolio } from "./score";
import { holdingParts, targetScope, viewTargetId } from "./target-scope";

function h(ticker: string, value: number, more: Partial<Holding> = {}): Holding {
  return {
    ticker,
    name: ticker,
    category: "Fund",
    class: "equity",
    region: "Global",
    value,
    cost: value,
    units: 1,
    nav: value,
    d1: 0,
    ytd: 0,
    y1: 0,
    ter: 0.2,
    source: "",
    ...more,
  };
}
const cash = (ticker: string, value: number, reservedValue = 0, more: Partial<Holding> = {}) =>
  h(ticker, value, { class: "cash", quoteSource: "cash", ter: null, reservedValue, ...more });
const total = (hs: Holding[]) => hs.reduce((s, x) => s + x.value, 0);
const health = (hs: Holding[], mix: MixSlice[] | null) => computeHealth(hs, total(hs), mix);

const MIX: MixSlice[] = [
  { label: "World", pct: 75, ticker: "EXAMPLE-WORLD", color: "" },
  { label: "US", pct: 25, ticker: "EXAMPLE-US", color: "" },
];

describe("holdingParts", () => {
  it('counts each baht once, and "No target" wins over reserved', () => {
    expect(holdingParts(h("A", 100))).toEqual({ counted: 100, noTarget: 0, reserved: 0 });
    expect(holdingParts(cash("C", 100, 40))).toEqual({ counted: 60, noTarget: 0, reserved: 40 });
    expect(holdingParts(cash("C", 100, 100, { noTargetBy: "portfolio" }))).toEqual({
      counted: 0,
      noTarget: 100,
      reserved: 0,
    });
  });

  it("never reserves more than the balance", () => {
    expect(holdingParts(cash("C", 100, 250))).toEqual({ counted: 0, noTarget: 0, reserved: 100 });
  });
});

describe("the cash check names what it measures", () => {
  const check = (hs: Holding[]) =>
    buildNamedChecks(health(hs, null), null).find((c) => c.key === "cash");

  it("says investable cash once some cash is out of it", () => {
    expect(check([h("EXAMPLE-US", 90), cash("Idle", 10)])?.reason).toMatch(/^10.0% in cash/);
    const inside = check([h("EXAMPLE-US", 90), cash("Held", 10, 0, { noTargetBy: "portfolio" })]);
    expect(inside?.reason).toMatch(/^0.0% in investable cash.*no-target portfolio is left out/);
  });
});

describe("drift with no-target money", () => {
  it("keeps the mark on a no-target holding that has no price yet", () => {
    const unpriced = h("EXAMPLE-WORLD", 0, { noTargetBy: "holding" });
    const { drift } = health([unpriced, h("EXAMPLE-US", 400)], MIX);
    expect(drift.find((d) => d.ticker === "EXAMPLE-WORLD")?.noTarget).toBe(true);
    expect(rebalanceHint(drift).add).toBeNull();
    // Alone, there is nothing to score rather than a target to buy into.
    expect(health([unpriced], MIX)).toMatchObject({ drift: [], trackingGapPp: null });
  });

  it("scores only the rest, re-normalized, and suggests nothing about the no-target part", () => {
    const hs = [
      h("EXAMPLE-MANAGED", 1000, { noTargetBy: "portfolio" }),
      h("EXAMPLE-WORLD", 600),
      h("EXAMPLE-US", 400),
    ];
    const s = health(hs, MIX);
    expect(s.drift.map((d) => [d.ticker, d.current, d.drift])).toEqual([
      ["EXAMPLE-WORLD", 60, -15],
      ["EXAMPLE-US", 40, 15],
    ]);
    expect(s.trackingGapPp).toBe(15);
    expect(s.scope).toMatchObject({ countedValue: 1000, noTargetValue: 1000, noTargetPct: 50 });
    // Still in the mix and the diversification facts.
    expect(s.byClass[0].pct).toBe(100);
    expect(s.concentration.top?.ticker).toBe("EXAMPLE-MANAGED");
    // But never the thing to trim.
    const words = [summarizeHealth(s, "T").body, summarizeHealth(s, null).title].join(" ");
    expect(words).not.toContain("EXAMPLE-MANAGED");
  });

  it("never suggests buying a no-target holding the target also names", () => {
    const s = health(
      [h("EXAMPLE-WORLD", 500, { noTargetBy: "holding" }), h("EXAMPLE-US", 500)],
      MIX,
    );
    const world = s.drift.find((d) => d.ticker === "EXAMPLE-WORLD");
    expect(world).toMatchObject({ current: 0, drift: -75, noTarget: true });
    expect(rebalanceHint(s.drift).add).toBeNull();
  });

  it("keeps a code counted where another portfolio holds it unmarked", () => {
    const s = health(
      [
        h("EXAMPLE-WORLD", 900, { noTargetBy: "portfolio" }),
        h("EXAMPLE-WORLD", 75),
        h("EXAMPLE-US", 25),
      ],
      MIX,
    );
    expect(s.trackingGapPp).toBe(0);
  });
});

describe("drift with cash roles", () => {
  it("leaves reserved cash out of the rows and the base, and keeps investable cash in", () => {
    const funds = [h("EXAMPLE-WORLD", 675), h("EXAMPLE-US", 225)];
    const s = health([...funds, cash("EXAMPLE-RESERVE", 500, 500), cash("EXAMPLE-IDLE", 100)], MIX);
    expect(s.drift.map((d) => d.ticker)).not.toContain("EXAMPLE-RESERVE");
    expect(s.drift.find((d) => d.ticker === "EXAMPLE-IDLE")).toMatchObject({
      current: 10,
      target: 0,
      drift: 10,
    });
    expect(s.trackingGapPp).toBe(10);
    expect(s.byClass.find((c) => c.key === "reserved")?.value).toBe(500);
    expect(s.byClass.find((c) => c.key === "cash")?.value).toBe(100);
  });

  it("splits a partly reserved account", () => {
    const s = health([h("EXAMPLE-WORLD", 100), cash("EXAMPLE-SAVINGS", 100, 60)], MIX);
    expect(s.scope).toMatchObject({ countedValue: 140, reservedValue: 60 });
    expect(s.drift.find((d) => d.ticker === "EXAMPLE-SAVINGS")?.current).toBeCloseTo(28.571, 2);
  });

  it("counts reserved cash inside a no-target portfolio once, as no-target money", () => {
    const s = health(
      [
        h("EXAMPLE-MANAGED", 300, { noTargetBy: "portfolio" }),
        cash("EXAMPLE-RESERVE", 100, 100, { noTargetBy: "portfolio" }),
        h("EXAMPLE-WORLD", 450),
        h("EXAMPLE-US", 150),
      ],
      MIX,
    );
    expect(s.scope).toMatchObject({ countedValue: 600, noTargetValue: 400, reservedValue: 0 });
    expect(s.trackingGapPp).toBe(0);
    // The mix still names it by its role.
    expect(s.byClass.find((c) => c.key === "reserved")?.value).toBe(100);
  });
});

describe("nothing left to score", () => {
  const books: [string, Holding[]][] = [
    [
      "all no target",
      [h("A", 100.1, { noTargetBy: "holding" }), h("B", 0.2, { noTargetBy: "holding" })],
    ],
    ["all reserved", [cash("C", 0.1, 0.1), cash("D", 0.2, 0.2)]],
    ["both", [h("A", 100, { noTargetBy: "portfolio" }), cash("C", 50, 50)]],
  ];
  it.each(books)("%s: no division by zero and a plain empty state", (_, hs) => {
    for (const target of ["T", null]) {
      const s = health(hs, target ? MIX : null);
      expect(s.trackingGapPp).toBeNull();
      expect(s.drift).toEqual([]);
      expect(s.cashPct).toBe(0);
      expect(buildNamedChecks(s, target)[0]).toMatchObject({
        key: "drift",
        value: "Nothing to score",
        status: "none",
      });
      const score = scorePortfolio(s, target !== null);
      expect(score.hasTarget).toBe(false);
      expect(Number.isFinite(score.total)).toBe(true);
      expect(JSON.stringify(summarizeHealth(s, target))).not.toMatch(/NaN|null|Infinity/);
    }
  });

  it("an empty book is not a set-aside one", () => {
    expect(targetScope([], 0).nothingCounts).toBe(false);
    expect(health([], null).trackingGapPp).toBe(0);
  });
});

describe("the cash check", () => {
  const fund = h("EXAMPLE-WORLD", 800);
  const check = (hs: Holding[]) => {
    const s = health(hs, null);
    return { pct: s.cashPct, ...buildNamedChecks(s, null).find((c) => c.key === "cash") };
  };

  it("reserved only: nothing to put to work", () => {
    const c = check([fund, cash("EXAMPLE-RESERVE", 200, 200)]);
    expect(c.pct).toBe(0);
    expect(c.status).toBe("good");
    expect(c.reason).toContain("reserved cash is left out");
  });

  it("investable only: the same figure as ever", () => {
    const c = check([fund, cash("EXAMPLE-IDLE", 200)]);
    expect(c.pct).toBe(20);
    expect(c.status).toBe("action");
    expect(c.reason).toMatch(/^20\.0% in cash — a notable drag/);
  });

  it("both: investable cash over everything not reserved", () => {
    const c = check([fund, cash("EXAMPLE-IDLE", 200), cash("EXAMPLE-RESERVE", 1000, 1000)]);
    expect(c.pct).toBe(20);
    expect(c.reason).toContain("investable cash");
  });

  it("keeps no-target money in the base, so a little cash beside it isn't all the money", () => {
    const c = check([
      h("EXAMPLE-MANAGED", 990, { noTargetBy: "portfolio" }),
      cash("EXAMPLE-IDLE", 10),
    ]);
    expect(c.pct).toBe(1);
  });

  it("cash inside a no-target portfolio isn't cash to deploy", () => {
    expect(check([fund, cash("EXAMPLE-IDLE", 200, 0, { noTargetBy: "portfolio" })]).pct).toBe(0);
  });
});

it("holds a portfolio only to a target of its own, and the whole book to the plan's", () => {
  expect(viewTargetId(null, "plan")).toBe("plan");
  expect(viewTargetId(null, null)).toBeNull();
  expect(viewTargetId({ targetModelId: "own" }, "plan")).toBe("own");
  expect(viewTargetId({ targetModelId: null }, "plan")).toBeNull();
  expect(viewTargetId({ targetModelId: "own", noTarget: true }, "plan")).toBeNull();
});
