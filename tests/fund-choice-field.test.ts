import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { FundChoiceField } from "@/components/portfolio/FundChoice";
import { type CodeFunds, rowFundChoice } from "@/lib/portfolio/reused-code";

// A stale pick on a row no fund covers: the closed fund ended before the row's date
// and the live fund started after it. Synthetic codes.
const code: CodeFunds = {
  ticker: "EXAMPLE-REUSED",
  funds: [
    {
      projId: "P-CLOSED",
      name: "Example Closed Fund",
      closed: true,
      closedOn: "2024-09-30",
      startedOn: "2020-01-15",
      from: "2020-01-01",
      until: "2024-09-30",
      datedAndClosed: true,
      holdable: true,
      classes: [],
    },
    {
      projId: "P-ACTIVE",
      name: "Example Live Fund",
      closed: false,
      closedOn: null,
      startedOn: "2024-11-01",
      from: "2024-10-18",
      until: "9999-12-31",
      datedAndClosed: false,
      holdable: true,
      classes: [],
    },
  ],
  defaultProjId: "P-ACTIVE",
  heldAs: null,
};
const row = { kind: "buy", tradeDate: "2024-10-05" };
const read = { projId: "P-ACTIVE", flag: "pick_contradicted" as const };

describe("a contradicted pick with only the date's fund valid", () => {
  it("offers one action that clears the stale pick", () => {
    const choice = rowFundChoice(code, row, read);
    expect(choice).toMatchObject({
      options: [],
      action: { label: "Use Live · since Nov 1, 2024", value: "", done: false },
      callout: {
        body: "The fund picked wasn't open on this date. Use the fund its date points to, or change the date.",
      },
    });
    expect(rowFundChoice(code, row, read, "")).toMatchObject({
      action: { done: true },
      callout: {
        body: "This entry will count toward the fund marked “Live · since Nov 1, 2024” by its date. Save to keep it.",
      },
    });
  });

  it("always renders that action", () => {
    const choice = rowFundChoice(code, row, read);
    if (!choice) throw new Error("no choice");
    const html = renderToStaticMarkup(
      createElement(FundChoiceField, {
        ticker: code.ticker,
        choice,
        onPick: () => {},
        onPickClass: () => {},
      }),
    );
    expect(html).toContain("<button");
    expect(html).toContain("Use Live · since Nov 1, 2024");
  });
});
