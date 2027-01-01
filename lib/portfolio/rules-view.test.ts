import { expect, it } from "vitest";
import type { Holding } from "@/lib/static/types";
import { evaluateRules } from "./evaluate-rules";
import { countedLines, ruleSections } from "./rules-view";
import { completeRules } from "./target-rules";

const held = (ticker: string, over: Partial<Holding> = {}) =>
  ({ ticker, name: ticker, class: "equity", value: 100, bucketId: "a", ...over }) as Holding;
const names = { label: (c: string) => c, portfolioName: (id: string) => `Portfolio ${id}` };
const rules = (mix: boolean) =>
  completeRules(
    {
      ...(mix ? { mix: { stocks: 80, min: 70 } } : { reserve: { min: 1 } }),
      countAs: [
        { portfolioId: "b", stocks: 60 },
        { fund: { code: "MIXED" }, stocks: 50 },
      ],
    },
    () => "id",
  );

it("lists no-target money and given shares once each, and nothing without an overall mix", () => {
  const holdings = [
    held("ORDINARY"),
    held("MIXED", { class: "mixed" }),
    held("MIXED", { class: "mixed", bucketId: "c" }),
    held("KEPT", { noTargetBy: "holding" }),
    held("X", { bucketId: "b", noTargetBy: "portfolio" }),
    held("Y", { bucketId: "b", noTargetBy: "portfolio" }),
  ];
  expect(
    countedLines(rules(true), holdings, names).map((l) => [l.name, l.detail, l.stocks]),
  ).toEqual([
    ["MIXED", undefined, 50],
    ["KEPT", "Holding marked No target", null],
    ["Portfolio b", "Portfolio marked No target", 60],
  ]);
  expect(countedLines(rules(false), holdings, names)).toEqual([]);
});

it("puts each rule under its part, and the parts past a limit first when several are", () => {
  let n = 0;
  const target = completeRules(
    {
      mix: { stocks: 80, min: 70, max: 90 },
      parts: [
        {
          name: "World",
          band: 5,
          groups: [
            { name: "US", pct: 60, funds: [{ code: "US" }] },
            { name: "Rest", pct: 40, funds: [{ code: "REST" }] },
          ],
        },
        {
          name: "Themes",
          max: 12,
          maxHolding: 10,
          groups: [{ name: "Themes", funds: [{ code: "T" }] }],
        },
        { name: "Gold", max: 50, groups: [{ name: "Gold", funds: [{ code: "GOLD" }] }] },
      ],
    },
    () => `id${n++}`,
  );
  const shown = (us: number, rest: number, theme: number) => {
    const book = [
      held("US", { value: us }),
      held("REST", { value: rest }),
      held("T", { value: theme }),
    ];
    const bonds = held("BOND", { class: "bond", value: 200 });
    return ruleSections(target, evaluateRules(target, [...book, bonds])).map((s) => [
      s.heading,
      ...s.lines.map((l) => `${l.name}${l.off ? "!" : ""}`),
    ]);
  };
  expect(shown(420, 280, 90)).toEqual([
    ["Overall", "Stocks", "Gold"],
    ["World", "US", "Rest"],
    ["Themes", "Total", "Largest holding"],
  ]);
  expect(shown(414, 276, 110)[2]).toEqual(["Themes", "Total", "Largest holding!"]);
  expect(shown(500, 190, 110).slice(0, 2)).toEqual([
    ["World", "US!", "Rest!"],
    ["Themes", "Largest holding!", "Total"],
  ]);
});
