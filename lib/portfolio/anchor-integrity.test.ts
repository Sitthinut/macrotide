import { describe, expect, it } from "vitest";
import { anchorProblems, newAnchorProblems } from "./anchor-integrity";

const row = (kind: string, tradeDate: string, ticker = "EXAMPLE-FUND-A") => ({
  kind,
  tradeDate,
  ticker,
});

describe("anchorProblems", () => {
  it("is clean for a start followed by restatements, and ignores trades and cash", () => {
    expect(
      anchorProblems([
        row("opening", "2026-01-01"),
        row("buy", "2025-01-01"),
        row("snapshot", "2026-06-01"),
        row("cash_balance", "2025-01-01", "Cash"),
      ]).size,
    ).toBe(0);
  });

  it("flags a restatement with no start, two starts, and a start after a restatement", () => {
    expect(anchorProblems([row("snapshot", "2026-06-01")]).get("EXAMPLE-FUND-A")).toEqual(
      new Set(["no_opening"]),
    );
    expect(
      anchorProblems([row("opening", "2026-01-01"), row("opening", "2026-02-01")]).get(
        "EXAMPLE-FUND-A",
      ),
    ).toEqual(new Set(["two_openings"]));
    expect(
      anchorProblems([row("opening", "2026-07-01"), row("snapshot", "2026-06-01")]).get(
        "EXAMPLE-FUND-A",
      ),
    ).toEqual(new Set(["opening_after_snapshot"]));
  });

  it("matches tickers case-insensitively", () => {
    expect(
      anchorProblems([
        row("opening", "2026-01-01", "example-fund-a"),
        row("snapshot", "2026-06-01"),
      ]).size,
    ).toBe(0);
  });
});

describe("newAnchorProblems", () => {
  it("reports only problems the change creates", () => {
    const broken = [row("snapshot", "2026-06-01", "EXAMPLE-FUND-B")];
    const before = [...broken, row("opening", "2026-01-01"), row("snapshot", "2026-06-01")];
    expect(newAnchorProblems(before, before.slice(0, 2))).toEqual([]);
    expect(newAnchorProblems(before, [before[0], before[2]])).toEqual([
      { ticker: "EXAMPLE-FUND-A", problem: "no_opening" },
    ]);
  });
});
