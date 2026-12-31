// Thai tax-wrapper rules, written once for every surface that describes them:
// the Explore fund picker and the find_funds tool.
// The rules change with each government measure, so they live here and nowhere
// else. Each rule names the purchase years it covers, so a line stays true after
// its window closes; when a measure is extended or a new one starts, update this
// file and its test.
//
// Checked in December 2026 against the Revenue Department's guide to the 2025
// personal income tax return (ภ.ง.ด.90) and the Thai SEC's Thai ESG and Thai
// ESGX notices.

export type TaxWrapper = "SSF" | "SSFX" | "ThaiESG" | "ThaiESGX" | "RMF";

/** One short, neutral line per wrapper, for tooltips and filter help. */
export const TAX_WRAPPER_SUMMARY: Record<TaxWrapper, string> = {
  SSF:
    "Super Savings Fund. New purchases no longer give a tax deduction: it covered units " +
    "bought in 2020–2024, which must be held 10 years from purchase to keep the benefit.",
  SSFX:
    "Special Super Savings Fund, a one-off offer for units bought April–June 2020. New " +
    "purchases give no deduction; those units must be held 10 years from purchase.",
  ThaiESG:
    "Thai ESG Fund. Deducts up to 30% of income: up to ฿300,000 a year with a 5-year hold " +
    "for units bought in 2024–2026, and up to ฿100,000 with an 8-year hold under the base " +
    "rule from 2027 unless extended. Separate from the ฿500,000 retirement cap.",
  ThaiESGX:
    "Thai ESG Extra Fund. Its one-off offer for new money and LTF switches closed on " +
    "30 June 2025; those units must be held 5 years. The SEC has said later new money " +
    "shares the Thai ESG cap; check with the fund company before counting on a deduction.",
  RMF:
    "Retirement Mutual Fund. Deducts up to 30% of income, within a ฿500,000 yearly cap " +
    "shared with provident fund and other retirement savings. Held at least 5 years and " +
    "until age 55, with a purchase at least once a year (no more than one year skipped in a row).",
};

/** The summary for a catalog wrapper label, or null for one this file doesn't know. */
export function taxWrapperSummary(wrapper: string): string | null {
  return Object.hasOwn(TAX_WRAPPER_SUMMARY, wrapper)
    ? TAX_WRAPPER_SUMMARY[wrapper as TaxWrapper]
    : null;
}
