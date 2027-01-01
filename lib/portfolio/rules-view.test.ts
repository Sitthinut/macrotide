import { expect, it } from "vitest";
import type { Holding } from "@/lib/static/types";
import { evaluateRules } from "./evaluate-rules";
import { countedLines, ruleSections, rulesGlance, rulesOutline } from "./rules-view";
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
  expect(countedLines(rules(true), holdings, names).map((l) => [l.name, l.stocks])).toEqual([
    ["MIXED", 50],
    ["KEPT", null],
    ["Portfolio b", 60],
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

it("writes the rules out by part, with what each takes and what the user decided", () => {
  let n = 0;
  const target = completeRules(
    {
      mix: { stocks: 80, max: 85 },
      parts: [
        {
          name: "World",
          band: 5,
          groups: [
            { name: "US", pct: 97, funds: [{ code: "US.BK" }], indexes: ["S&P 500"] },
            { name: "Rest", pct: 3 },
          ],
        },
        {
          name: "Themes",
          max: 10,
          maxHolding: 2.5,
          groups: [{ name: "Themes", funds: [{ code: "USD", bucketId: "b" }] }],
        },
      ],
      reserve: { min: 1000 },
      countAs: [
        { portfolioId: "b", stocks: 60 },
        { portfolioId: "b", fund: { code: "M" }, stocks: 50 },
        { portfolioId: "b", fund: { code: "USD", bucketId: "b" }, stocks: 0 },
      ],
      outside: [{ code: "A" }, { code: "B" }],
    },
    () => `id${n++}`,
  );
  const label = (c: string) => c.replace(".BK", "");
  const out = rulesOutline(target, { label, portfolioName: names.portfolioName });
  expect(
    out.map((s) => [
      s.heading,
      ...(s.lines ?? []),
      ...s.rows.map((r) => [r.name, r.value, ...r.lines]),
    ]),
  ).toEqual([
    ["Overall", ["Stocks", "80%, up to 85%"], ["Reserved cash", "At least ฿1,000"]],
    [
      "World",
      ["US", "97%, from 92% to 100%", "US", "Any fund tracking S&P 500"],
      ["Rest", "3%, from 0% to 8%", "Nothing in it yet"],
    ],
    [
      "Themes",
      ["Total", "Up to 10%"],
      ["Largest holding", "Up to 2.5%"],
      ["Holds", "USD in Portfolio b"],
    ],
    [
      "Your estimates",
      ["Portfolio b", "60% stocks"],
      ["M in Portfolio b", "50% stocks"],
      ["USD in Portfolio b", "0% stocks"],
    ],
    ["Not in a group", "A, B"],
  ]);
  expect(rulesGlance(target)).toBe("Stocks 80% · World · Themes · Reserved cash");
});
