import { describe, expect, it } from "vitest";
import { parsePlan, planHeading } from "./plan-parser";

describe("planHeading", () => {
  it("reads a section heading's text, and nothing else", () => {
    expect(planHeading("## Risk  ")).toBe("Risk");
    expect(planHeading("##\tRisk\r")).toBe("Risk");
    for (const line of ["# Plan", "### Notes", "##Risk", "- ## Risk", "## ", ""]) {
      expect(planHeading(line), line).toBeNull();
    }
  });
});

describe("parsePlan", () => {
  it("splits a plan into its known sections and the rest", () => {
    const plan = parsePlan("# Plan\n\n## Target\n- 70/30\n\n## Reading\n- A book\n");
    expect(plan.spine.target).toBe("- 70/30");
    expect(plan.extras.map((e) => e.body)).toEqual(["- A book"]);
  });

  it("takes time that grows with the plan's length, whatever it holds", () => {
    const started = performance.now();
    parsePlan(`##${" ".repeat(100_000)}x\ry`);
    expect(performance.now() - started).toBeLessThan(1000);
  });
});
