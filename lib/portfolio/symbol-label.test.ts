import { describe, expect, it } from "vitest";
import { symbolCode, symbolLabels } from "./symbol-label";

const stock = (ticker: string) => ({ ticker, quoteSource: "market" });
const fund = (ticker: string) => ({ ticker, quoteSource: "thai_mutual_fund" });

describe("symbolCode", () => {
  it("drops the suffix of a stock listed in Thailand and nothing else", () => {
    expect(symbolCode("PTT.BK")).toBe("PTT");
    expect(symbolCode("AAPL")).toBe("AAPL");
    expect(symbolCode("BRK.B")).toBe("BRK.B");
    expect(symbolCode("^SET.BK")).toBe("^SET.BK");
  });
});

describe("symbolLabels", () => {
  it("shows the plain code when only one market's stock is held", () => {
    const l = symbolLabels([stock("TOP.BK"), stock("AAPL")]);
    expect(l.label("TOP.BK")).toBe("TOP");
    expect(l.kind(stock("TOP.BK"), "Stock")).toBe("Stock");
    expect(l.label("AAPL")).toBe("AAPL");
  });

  it("says which is which when both are held", () => {
    const l = symbolLabels([stock("TOP.BK"), stock("top"), stock("AAPL")]);
    expect(l.label("TOP.BK")).toBe("TOP (Thai)");
    expect(l.label("TOP")).toBe("TOP (US)");
    expect(l.kind(stock("TOP.BK"), "Stock")).toBe("Thai stock");
    expect(l.kind(stock("TOP"), "Stock")).toBe("US stock");
    expect(l.kind(stock("TOP"), "ETF")).toBe("US ETF");
    expect(l.kind(stock("TOP"), null)).toBeNull();
    expect(l.kind(stock("AAPL"), "Stock")).toBe("Stock");
  });

  it("tells a listed ETF from a fund of the same code", () => {
    const l = symbolLabels([stock("TDEX.BK"), fund("TDEX")]);
    expect(l.label("TDEX.BK")).toBe("TDEX (listed)");
    expect(l.label("TDEX")).toBe("TDEX (fund)");
    expect(l.kind(fund("TDEX"), "Fund")).toBe("Fund");
  });

  it("ignores cash accounts and custom assets that happen to share a code", () => {
    const l = symbolLabels([
      stock("TOP.BK"),
      { ticker: "TOP", quoteSource: "cash" },
      { ticker: "TOP", quoteSource: "manual" },
    ]);
    expect(l.label("TOP.BK")).toBe("TOP");
  });
});
