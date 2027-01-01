import { describe, expect, it } from "vitest";
import {
  blankDraft,
  blankGroup,
  blankPart,
  draftOf,
  rulesOfDraft,
  withStocks,
  withTyped,
} from "./rules-draft";
import { completeRules } from "./target-rules";

const ids = () => {
  let n = 0;
  return () => `id-${++n}`;
};
const RULES = completeRules(
  {
    mix: { stocks: 80, min: 70 },
    parts: [
      {
        name: "World",
        band: 5,
        groups: [
          { name: "US", pct: 60, indexes: ["S&P 500"] },
          { name: "Rest", pct: 40, funds: [{ code: "EXAMPLE-REST", projId: "P1" }] },
        ],
      },
      { name: "Themes", maxHolding: 5, groups: [{ name: "Themes" }] },
    ],
    reserve: { min: 100_000 },
    countAs: [{ fund: { code: "EXAMPLE-MIXED" }, stocks: 50 }],
    outside: [{ code: "EXAMPLE-OTHER" }],
  },
  ids(),
);

describe("the target editor's form", () => {
  it("gives back the same rules when nothing was changed", () => {
    const made = rulesOfDraft(draftOf(RULES), RULES);
    if ("problem" in made) throw new Error(made.problem);
    expect(completeRules(made.rules, ids(), RULES)).toEqual(RULES);
  });

  it("needs only a stocks share: its limits start 5 points either side", () => {
    const d = withStocks(blankDraft(), "98");
    expect(rulesOfDraft(d)).toMatchObject({ rules: { mix: { stocks: 98, min: 93, max: 100 } } });
    const own = withStocks({ ...d, min: "90", limitsTouched: true }, "95");
    expect([own.stocks, own.min, own.max]).toEqual(["95", "90", "100"]);
  });

  it("says what is wrong in words", () => {
    const problem = (change: object) => rulesOfDraft({ ...blankDraft(), ...change });
    expect(problem({})).toEqual({ problem: "Add at least one rule." });
    expect(problem({ stocks: "80" })).toMatchObject({ problem: expect.stringContaining("limit") });
    expect(problem({ min: "70" })).toMatchObject({ problem: expect.stringContaining("target") });
    expect(problem({ stocks: "180", min: "70" })).toMatchObject({
      problem: "The stocks target is over 100%.",
    });
    expect(problem({ reserve: "abc" })).toEqual({ problem: "The reserved cash isn't a number." });
    expect(problem({ parts: [blankPart()] })).toEqual({ problem: "Give part 1 a name." });
  });

  it("keeps what is typed but not added yet", () => {
    const part = (typed: string) => ({
      ...blankPart(),
      name: "Core",
      max: "40",
      groups: [{ ...blankGroup(), typed }],
    });
    const parts = [part(" EXAMPLE-A "), { ...part("s&p500"), name: "Index" }];
    expect(rulesOfDraft({ ...blankDraft(), parts, reserve: "1,000" })).toMatchObject({
      rules: {
        reserve: { min: 1000 },
        parts: [
          { max: 40, groups: [{ funds: [{ code: "EXAMPLE-A" }], indexes: [] }] },
          { groups: [{ funds: [], indexes: ["S&P 500"] }] },
        ],
      },
    });
  });

  it("tells a fund's code from an index's name in the one field", () => {
    const add = (typed: string, codes?: string[]) => {
      const { funds, indexes } = withTyped({ ...blankGroup(), typed }, codes);
      return [funds.map((f) => f.code), indexes];
    };
    expect(add("EXAMPLE-SET50-A")).toEqual([["EXAMPLE-SET50-A"], []]);
    expect(add("sp500")).toEqual([[], ["S&P 500"]]);
    expect(add("euro stoxx")).toEqual([[], ["EURO STOXX 50"]]);
    expect(add("Some Small Cap Index")).toEqual([[], ["Some Small Cap Index"]]);
    // A holding of the user's own can have a space in its code.
    expect(add("Example Gold", ["EXAMPLE GOLD"])).toEqual([["Example Gold"], []]);
    expect(add("  ")).toEqual([[], []]);
    const twice = withTyped({
      ...blankGroup(),
      typed: "example-a",
      funds: [{ code: "EXAMPLE-A" }],
    });
    expect(twice).toMatchObject({ typed: "", funds: [{ code: "EXAMPLE-A" }] });
  });
});

it("puts a fund in a group that was marked as in none", () => {
  const d = draftOf(RULES);
  const [world, themes] = d.parts;
  const outside = (code: string) => {
    const groups = [{ ...themes.groups[0], typed: code }];
    const made = rulesOfDraft({ ...d, parts: [world, { ...themes, groups }] }, RULES);
    if ("problem" in made) throw new Error(made.problem);
    return made.rules.outside;
  };
  expect(outside("example-other")).toEqual([]);
  expect(outside("EXAMPLE-NEW")).toEqual(RULES.outside);
});
