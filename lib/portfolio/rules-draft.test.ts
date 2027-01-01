import { describe, expect, it } from "vitest";
import {
  blankDraft,
  blankGroup,
  blankPart,
  draftOf,
  rulesOfDraft,
  withStocks,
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
    expect(problem({ reserve: "abc" })).toEqual({ problem: "The cash reserve isn't a number." });
    expect(problem({ parts: [blankPart()] })).toEqual({ problem: "Give part 1 a name." });
  });

  it("keeps a fund and an index typed but not added yet", () => {
    const part = {
      ...blankPart(),
      name: "Core",
      max: "40",
      groups: [{ ...blankGroup(), fund: " EXAMPLE-A ", index: "S&P 500" }],
    };
    expect(rulesOfDraft({ ...blankDraft(), parts: [part], reserve: "1,000" })).toMatchObject({
      rules: {
        reserve: { min: 1000 },
        parts: [
          {
            name: "Core",
            max: 40,
            groups: [{ funds: [{ code: "EXAMPLE-A" }], indexes: ["S&P 500"] }],
          },
        ],
      },
    });
  });
});
