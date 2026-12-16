import { describe, expect, it } from "vitest";
import type { z } from "zod";
import { ADVISOR_SYSTEM_PROMPT } from "@/lib/advisor/system-prompt";
import { createAdvisorTools } from "@/lib/advisor/tools";
import {
  TAX_WRAPPER_ADVISOR_RULES,
  TAX_WRAPPER_SUMMARY,
  type TaxWrapper,
  taxWrapperSummary,
} from "./tax-wrappers";

// SSF purchases stopped giving a deduction after tax year 2024. These guard every
// surface that describes the wrappers against saying an SSF purchase deducts.
const SSF_DEDUCTS =
  /\b(SSFX?|Super Savings)\b[^\n.;]*\bdeduct(s|ible)?\b(?! from)[^\n.;]*up to|\b(SSFX?|Super Savings)\b[^\n]{0,60}(฿200,000|200,000 THB)/i;

describe("tax wrapper summaries", () => {
  it("say plainly that new SSF and SSFX purchases give no deduction", () => {
    expect(TAX_WRAPPER_SUMMARY.SSF).toMatch(/new purchases no longer give a tax deduction/i);
    expect(TAX_WRAPPER_SUMMARY.SSFX).toMatch(/new purchases give no deduction/i);
    for (const w of ["SSF", "SSFX"] as const) {
      expect(TAX_WRAPPER_SUMMARY[w]).not.toMatch(/deducts? up to|฿200,000/i);
      expect(TAX_WRAPPER_SUMMARY[w]).toMatch(/10 years/);
    }
  });

  it("give Thai ESG its 2024–2026 cap and hold, and the base rule after", () => {
    expect(TAX_WRAPPER_SUMMARY.ThaiESG).toMatch(/฿300,000/);
    expect(TAX_WRAPPER_SUMMARY.ThaiESG).toMatch(/5-year hold for units bought in 2024–2026/);
    expect(TAX_WRAPPER_SUMMARY.ThaiESG).toMatch(/฿100,000 with an 8-year hold/);
  });

  it("mark the Thai ESGX offer as closed", () => {
    expect(TAX_WRAPPER_SUMMARY.ThaiESGX).toMatch(/closed on 30 June 2025/);
    expect(TAX_WRAPPER_SUMMARY.ThaiESGX).toMatch(/check with the fund company/);
  });

  it("keep the RMF cap shared with other retirement savings", () => {
    expect(TAX_WRAPPER_SUMMARY.RMF).toMatch(/฿500,000 yearly cap/);
    expect(TAX_WRAPPER_SUMMARY.RMF).toMatch(/age 55/);
  });

  it("looks up a catalog label, and returns null for an unknown one", () => {
    const labels: TaxWrapper[] = ["SSF", "SSFX", "ThaiESG", "ThaiESGX", "RMF"];
    for (const l of labels) expect(taxWrapperSummary(l)).toBe(TAX_WRAPPER_SUMMARY[l]);
    expect(taxWrapperSummary("LTF")).toBeNull();
    expect(taxWrapperSummary("constructor")).toBeNull();
  });
});

describe("Advisor wording on tax wrappers", () => {
  it("puts the rules in the system prompt, with SSF marked as no longer deducting", () => {
    expect(ADVISOR_SYSTEM_PROMPT).toContain(TAX_WRAPPER_ADVISOR_RULES);
    expect(TAX_WRAPPER_ADVISOR_RULES).toMatch(/SSF: new purchases NO LONGER give a tax deduction/);
    expect(ADVISOR_SYSTEM_PROMPT).not.toMatch(SSF_DEDUCTS);
  });

  it("catches the wording this replaced", () => {
    expect("Super Savings Fund — deduct up to 30% of income (max 200,000 THB/yr)").toMatch(
      SSF_DEDUCTS,
    );
    expect("SSF = Super Savings Fund (deduct up to 30% of income, max 200,000 THB)").toMatch(
      SSF_DEDUCTS,
    );
  });

  it("never tells the model in find_funds that an SSF purchase deducts", () => {
    const { find_funds } = createAdvisorTools({ userId: null });
    const shape = (find_funds.inputSchema as z.ZodObject).shape;
    const taxParam = shape.taxIncentive.description ?? "";
    expect(taxParam).toMatch(/SSF = Super Savings Fund: new purchases NO LONGER deduct/);
    expect(taxParam).not.toMatch(SSF_DEDUCTS);
    expect(find_funds.description ?? "").not.toMatch(SSF_DEDUCTS);
    expect(find_funds.description).toMatch(/SSF purchases no longer do/);
  });
});
