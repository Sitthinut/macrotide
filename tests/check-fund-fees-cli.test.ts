// The fee check's pure rules: how a class's fee is judged against its factsheet, and the
// CLI options. Reading the factsheet itself is covered in lib/market/factsheet-fees.test.ts.
import { describe, expect, it } from "vitest";
import type { FactsheetExpense } from "@/lib/market/factsheet-fees";
import { checkFee, type FeedFee, parseArgs } from "../scripts/check-fund-fees";

const feed = (over: Partial<FeedFee> = {}): FeedFee => ({
  chargedPct: 1,
  maxPct: 3,
  from: "2026-10-30",
  ...over,
});
const sheet = (over: Partial<FactsheetExpense> = {}): FactsheetExpense => ({
  className: "A",
  maxPct: 3,
  chargedPct: 1,
  asOf: "2026-10-30",
  ...over,
});

describe("checkFee", () => {
  it("passes a fee within 0.05 points of the factsheet, and lists one beyond it", () => {
    expect(checkFee(1.05, feed(), [sheet()], "A")).toMatchObject({ result: "match" });
    expect(checkFee(1.06, feed(), [sheet()], "A")).toMatchObject({
      result: "differs",
      diffPp: 0.06,
    });
  });

  it("names the likely cause of a gap", () => {
    const cause = (f: FeedFee, s: FactsheetExpense) => {
      const check = checkFee(3, f, [s], "A");
      return check.result === "differs" ? check.cause : null;
    };
    expect(cause(feed({ chargedPct: null }), sheet())).toMatch(/maximum/);
    expect(cause(feed(), sheet({ asOf: "2026-11-30" }))).toMatch(/newer/);
    expect(cause(feed(), sheet({ asOf: "2026-06-30" }))).toMatch(/older/);
    expect(cause(feed(), sheet())).toMatch(/same date/);
  });

  it("says why a class can't be checked instead of guessing", () => {
    const reason = (...args: Parameters<typeof checkFee>) => {
      const check = checkFee(...args);
      return check.result === "unchecked" ? check.reason : check.result;
    };
    expect(reason(null, undefined, [], "A")).toBe("Macrotide has no fee for it");
    expect(reason(null, undefined, [sheet()], "A")).toMatch(/though the factsheet prints one/);
    expect(reason(1, feed(), [], "A")).toMatch(/no total expense line/);
    expect(reason(1, feed(), [sheet({ className: "B" })], "A")).toMatch(/not named/);
    expect(reason(1, feed(), [sheet({ chargedPct: null })], "A")).toMatch(/no charged total/);
    expect(reason(1, feed(), [sheet(), sheet({ chargedPct: 2 })], "A")).toMatch(/several totals/);
  });
});

describe("parseArgs", () => {
  it("defaults to RMF and index funds with a 20-day cache", () => {
    expect(parseArgs([])).toEqual({ all: false, offline: false, maxAgeDays: 20, json: null });
  });

  it("reads the options and ignores a bad age", () => {
    expect(parseArgs(["--all", "--offline", "--max-age=5", "--json=out.json"])).toEqual({
      all: true,
      offline: true,
      maxAgeDays: 5,
      json: "out.json",
    });
    expect(parseArgs(["--max-age=x"]).maxAgeDays).toBe(20);
  });
});
