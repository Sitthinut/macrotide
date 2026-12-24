import { describe, expect, it } from "vitest";
import {
  applyPlanEdit,
  PlanEditError,
  planSectionLines,
  removePlanLine,
  removePlanSection,
  replacePlanLine,
} from "./plan-edit";

describe("applyPlanEdit", () => {
  it("appends to an existing section", () => {
    const md = "## Principles\n- Buy and hold\n";
    const out = applyPlanEdit(md, {
      section: "Principles",
      add: "- No individual stocks",
      rm: null,
    });
    expect(out).toBe("## Principles\n- Buy and hold\n- No individual stocks\n");
  });

  it("creates a new section when missing", () => {
    const md = "## Target\n- 70/30 equity/bond\n";
    const out = applyPlanEdit(md, { section: "Risk", add: "- Max 25% drawdown", rm: null });
    expect(out).toBe("## Target\n- 70/30 equity/bond\n\n## Risk\n- Max 25% drawdown\n");
  });

  it("inserts before the next section header, not at end of file", () => {
    const md = "## Principles\n- Buy and hold\n\n## Target\n- 70/30\n";
    const out = applyPlanEdit(md, { section: "Principles", add: "- Index only", rm: null });
    expect(out).toBe("## Principles\n- Buy and hold\n- Index only\n\n## Target\n- 70/30\n");
  });

  it("returns the original when there is no addition", () => {
    const md = "## Risk\n- Existing rule\n";
    const out = applyPlanEdit(md, { section: "Risk", add: null, rm: "- Existing rule" });
    expect(out).toBe(md);
  });

  it("escapes regex metacharacters in section names", () => {
    const md = "## Risk (volatility)\n- Cap at 20%\n";
    const out = applyPlanEdit(md, {
      section: "Risk (volatility)",
      add: "- Rebalance quarterly",
      rm: null,
    });
    expect(out).toContain("- Rebalance quarterly");
  });
});

describe("text a user or app supplies", () => {
  it("is stored exactly as written, dollar signs included", () => {
    const add = "- Keep $& and $` and $' and $1 and $$ as typed";
    const out = applyPlanEdit("## Risk\n- Rule\n\n## Target\n- 70/30\n", {
      section: "Risk",
      add,
      rm: null,
    });
    expect(out).toBe(`## Risk\n- Rule\n${add}\n\n## Target\n- 70/30\n`);
  });

  it("is read in time that grows with its length, whatever it holds", () => {
    const gap = " ".repeat(100_000);
    const started = performance.now();
    expect(planSectionLines(`## a${gap}b\n- x`, `a${gap}b`)).toEqual(["- x"]);
    expect(performance.now() - started).toBeLessThan(1000);
  });
});

describe("line-level plan edits", () => {
  const md =
    "# My plan\n\n## Principles\n- Stay the course\n* Index funds only\n\n## Risk\n- Max 25% drawdown\n";

  it("replaces a line, keeping its bullet", () => {
    expect(replacePlanLine(md, "principles", "Index funds only", "- Mostly index")).toContain(
      "* Mostly index\n",
    );
  });

  it("removes a line and a section", () => {
    expect(removePlanLine(md, "Principles", "- Stay the course")).not.toContain("Stay the course");
    const out = removePlanSection(md, "Principles");
    expect(out).toBe("# My plan\n\n## Risk\n- Max 25% drawdown\n");
    expect(removePlanSection("## Only\n- one\n", "Only")).toBe("");
  });

  it("lists a section's lines", () => {
    expect(planSectionLines(md, "Risk")).toEqual(["- Max 25% drawdown"]);
  });

  it("names what exists when a section or line is missing, and refuses ambiguity", () => {
    expect(() => removePlanLine(md, "Nope", "x")).toThrow(/"Principles", "Risk"/);
    expect(() => removePlanLine(md, "Risk", "x")).toThrow(/Max 25% drawdown/);
    expect(() => removePlanLine("## A\n- x\n- x\n", "A", "x")).toThrow(PlanEditError);
    // A subheading is structure, not a line.
    expect(() => replacePlanLine("## A\n### Notes\n- x\n", "A", "### Notes", "y")).toThrow(
      PlanEditError,
    );
  });
});
