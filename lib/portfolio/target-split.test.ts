import { describe, expect, it } from "vitest";
import { foldLines, type SplitLine, targetSplit } from "./target-split";

type H = Parameters<typeof targetSplit>[0][number];
const fund = (ticker: string, value: number, over: Partial<H> = {}): H => ({
  ticker,
  name: ticker,
  value,
  quoteSource: "thai_mutual_fund",
  bucketId: "core",
  ...over,
});
const cash = (name: string, value: number, reservedValue: number, over: Partial<H> = {}): H =>
  fund(name.toUpperCase(), value, { name, quoteSource: "cash", reservedValue, ...over });
const labels: Record<string, string> = { "core:SAVINGS": "Emergency fund" };
const split = (hs: H[], total = hs.reduce((s, h) => s + h.value, 0)) =>
  targetSplit(hs, total, {
    portfolio: (id) => `Portfolio ${id}`,
    reserved: (h) => labels[`${h.bucketId}:${h.ticker}`],
  });
const lines = (s: ReturnType<typeof split>) => (s ? [s.counted, ...s.noTarget, ...s.reserved] : []);

describe("targetSplit", () => {
  it("is absent when nothing is left out", () => {
    expect(split([fund("EXAMPLE-A", 100), cash("Idle", 50, 0)])).toBeNull();
  });

  it("names a no-target portfolio, a no-target holding, and a reserve by its label or account", () => {
    const s = split([
      fund("EXAMPLE-A", 500),
      fund("EXAMPLE-B", 100, { noTargetBy: "holding" }),
      fund("EXAMPLE-C", 150, { noTargetBy: "portfolio", bucketId: "managed" }),
      cash("Savings", 50, 50, { noTargetBy: "portfolio", bucketId: "managed" }),
      cash("Savings", 120, 120),
      cash("Travel", 80, 80),
    ]);
    // Reserved cash inside the no-target portfolio is in the portfolio's line only.
    expect(lines(s).map((l) => [l.name, l.value, l.pct])).toEqual([
      ["Counts toward target", 500, 50],
      ["Portfolio managed", 200, 20],
      ["EXAMPLE-B", 100, 10],
      ["Emergency fund", 120, 12],
      ["Travel", 80, 8],
    ]);
    expect(s?.total).toBe(1000);
  });

  it("joins one name marked in two portfolios, and two accounts under one label", () => {
    const s = targetSplit(
      [
        fund("EXAMPLE-B", 10, { noTargetBy: "holding" }),
        fund("EXAMPLE-B", 20, { noTargetBy: "holding", bucketId: "tax" }),
        cash("One", 30, 30),
        cash("Two", 40, 40),
      ],
      100,
      { portfolio: () => "", reserved: () => "House" },
    );
    expect(s?.noTarget.map((l) => l.value)).toEqual([30]);
    expect(s?.reserved.map((l) => [l.name, l.value])).toEqual([["House", 70]]);
  });

  it("rounds so the lines add up to the total and to 100%", () => {
    const third = 1000 / 3;
    const s = split([
      fund("EXAMPLE-A", third),
      fund("EXAMPLE-B", third, { noTargetBy: "holding" }),
      fund("EXAMPLE-C", third, { noTargetBy: "holding" }),
    ]);
    const all = lines(s);
    expect(all.reduce((t, l) => t + l.value, 0)).toBe(1000);
    expect(all.reduce((t, l) => t + Math.round(l.pct * 10), 0)).toBe(1000);
  });

  it("keeps the counted line at zero when everything is left out", () => {
    const s = split([cash("House deposit", 100, 100)]);
    expect(s?.counted).toMatchObject({ value: 0, pct: 0 });
    expect(s?.reserved).toMatchObject([{ name: "House deposit", value: 100, pct: 100 }]);
  });

  it("counts the part of an account that isn't reserved", () => {
    const s = split([cash("Travel", 100, 40)]);
    expect(lines(s).map((l) => l.value)).toEqual([60, 40]);
  });

  it("names a no-target holding with no price yet", () => {
    const s = split([fund("EXAMPLE-A", 100), fund("EXAMPLE-NEW", 0, { noTargetBy: "holding" })]);
    expect(s?.noTarget).toMatchObject([{ name: "EXAMPLE-NEW", value: 0, pct: 0 }]);
  });
});

describe("foldLines", () => {
  const many = (n: number): SplitLine[] =>
    Array.from({ length: n }, (_, i) => ({ key: `${i}`, name: `${i}`, value: 10, pct: 1.1 }));

  it("shows up to four, then three and the rest as one", () => {
    expect(foldLines(many(4))).toMatchObject({ rest: null, shown: { length: 4 } });
    const { shown, rest } = foldLines(many(9));
    expect(shown).toHaveLength(3);
    expect(rest).toEqual({ count: 6, value: 60, pct: 6.6 });
  });
});
