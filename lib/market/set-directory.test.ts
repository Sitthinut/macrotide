import { describe, expect, it } from "vitest";
import { parseSetDirectory } from "./set-directory";
import { isSetTicker, setCodeOf, setTickerOf } from "./set-symbols";

describe("SET tickers", () => {
  it("tells a SET stock from an index, a US ticker and a fund", () => {
    expect(["PTT.BK", "s&j.bk", "SE-ED.BK"].map(isSetTicker)).toEqual([true, true, true]);
    expect(["^SET.BK", "PTT", "BRK.B", "K-FIXED-A", ".BK"].map(isSetTicker)).toEqual([
      false,
      false,
      false,
      false,
      false,
    ]);
  });

  it("goes between a code and its ticker either way", () => {
    expect([setTickerOf(" ptt "), setTickerOf("PTT.BK"), setCodeOf("ptt.bk")]).toEqual([
      "PTT.BK",
      "PTT.BK",
      "PTT",
    ]);
  });
});

describe("parseSetDirectory", () => {
  it("drops NVDRs and foreign lines, and types trusts and receipts", () => {
    const rows = parseSetDirectory([
      { symbol: "EXTF", name: "Example SET50 ETF", type: "ETF" },
      { symbol: "EXTH", name: "Example Thailand PCL", type: "Common Stock" },
      { symbol: "EXTH.R", name: "Example Thailand PCL", type: "Depositary Receipt" },
      { symbol: "EXTH.F", name: "Example Thailand PCL", type: "Common Stock" },
      { symbol: "EX.ED", name: "Example Education PCL", type: "Common Stock" },
      { symbol: "EXRT", name: "Example Leasehold REIT", type: "REIT" },
      { symbol: "EXIF", name: "Example Infrastructure Fund", type: "Common Stock" },
      { symbol: "EXUS80", name: "Example Inc. Depositary Receipt", type: "Depositary Receipt" },
      { symbol: "", name: "Nameless", type: "Common Stock" },
    ]);
    expect(rows.map((r) => [r.code, r.securityType])).toEqual([
      ["EXTF", "etf"],
      ["EXTH", "stock"],
      ["EX-ED", "stock"],
      ["EXRT", "reit"],
      ["EXIF", "reit"],
      ["EXUS80", "dr"],
    ]);
  });
});
