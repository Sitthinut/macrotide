import { expect, it } from "vitest";
import type { Holding } from "@/lib/static/types";
import { countedLines } from "./rules-view";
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
    countedLines(rules(true), holdings, names).map((l) => [l.name, l.stocks, l.marked]),
  ).toEqual([
    ["MIXED", 50, false],
    ["KEPT", null, true],
    ["Portfolio b", 60, true],
  ]);
  expect(countedLines(rules(false), holdings, names)).toEqual([]);
});
