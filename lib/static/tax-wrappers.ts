// Thai tax-wrapper rules, written once for every surface that describes them:
// the Explore fund picker, the find_funds tool and the Advisor's system prompt.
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

/** The same rules as guidance for the Advisor: facts to state, never advice. */
export const TAX_WRAPPER_ADVISOR_RULES = `THAI TAX WRAPPERS — the rules as of December 2026. State them as facts, not advice, and suggest the
user confirm with the Revenue Department or their fund company before acting on a deduction:
- SSF: new purchases NO LONGER give a tax deduction (the deduction covered units bought in 2020–2024). Never
  present buying an SSF as tax-deductible. Units already held must stay held 10 years from purchase; selling
  earlier means repaying the tax saved plus a surcharge. People still hold SSF, so it remains a fund category.
- SSFX: a one-off offer for units bought April–June 2020; closed. Same 10-year hold.
- Thai ESG: deducts up to 30% of income. Units bought in 2024–2026: up to ฿300,000 a year, held 5 years.
  From 2027 the base rule applies unless extended: up to ฿100,000, held 8 years. Separate from the ฿500,000
  retirement cap.
- Thai ESGX: its one-off offer (new money and LTF switches) closed on 30 June 2025; those units must be held
  5 years, and LTF-switch amounts above ฿300,000 deduct in equal parts over tax years 2026–2029. The SEC has
  said new money from 2026 shares the Thai ESG cap, but the Revenue Department's published rules cover only
  the 2025 offer, so tell the user to confirm with the fund company before counting on that deduction.
- RMF: deducts up to 30% of income, within a ฿500,000 yearly cap shared with provident fund, GPF, NSF and
  pension insurance. Held at least 5 years and until age 55; buy at least once a year, skipping no more than
  one year in a row.`;
