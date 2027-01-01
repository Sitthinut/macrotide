// Which exact index a passive fund tracks: a variant is never taken for the plain index,
// and a blend or an unknown index stays unknown.
import { describe, expect, it } from "vitest";
import { canonicalIndexName, findIndexNames, readIndexName, trackedIndexOf } from "./tracked-index";

const feeder = (master: string, managementStyle = "PN") =>
  trackedIndexOf({
    managementStyle,
    indexFamily: "S&P 500",
    isFeederFund: true,
    feederMasterFund: master,
    benchmarks: ["ผลการดำเนินงานของกองทุนรวมหลัก"],
  })?.name ?? null;

const direct = (...benchmarks: string[]) =>
  trackedIndexOf({
    managementStyle: "PM",
    indexFamily: "SET",
    isFeederFund: false,
    feederMasterFund: null,
    benchmarks,
  })?.name ?? null;

describe("trackedIndexOf", () => {
  it("reads one index through different issuers, spellings and structures", () => {
    for (const master of [
      "iShares Core S&P 500 ETF",
      "กองทุน iShares Core S&P 500 ETF",
      "ชื่อกองทุนหลัก :  SPDR S&P 500 ETF Trust",
      "State Street® SPDR® S&P 500® ETF Trust",
      "SPDR Trust (SPDR S&P500 ETF)",
    ])
      expect(feeder(master)).toBe("S&P 500");
    expect(feeder("กองทุน Invesco QQQ Trust, Series 1")).toBe("NASDAQ-100");
    expect(feeder("Invesco NASDAQ 100 ETF")).toBe("NASDAQ-100");
    expect(feeder("iShares Core EURO STOXX 50 UCITS ETF EUR (Dist)")).toBe("EURO STOXX 50");
  });

  it("keeps a variant apart from the index it is built on", () => {
    expect(feeder("Invesco S&P 500® Momentum ETF")).toBe("S&P 500 Momentum");
    expect(feeder("Invesco S&P 500 Equal Weight ETF")).toBe("S&P 500 Equal Weight");
    expect(feeder("iShares S&P 500 Information Technology Sector UCITS ETF")).toBe(
      "S&P 500 Information Technology Sector",
    );
    expect(feeder("iShares MSCI Emerging Markets ex China ETF")).toBe("MSCI EM ex China");
    expect(feeder("Vanguard FTSE Emerging Markets ETF")).toBe("FTSE Emerging Markets");
    expect(feeder("Hang Seng China Enterprises Index ETF")).toBe("Hang Seng China Enterprises");
  });

  it("keeps the world without the US apart from the whole world", () => {
    expect(feeder("Vanguard Total World Stock ETF")).toBe("FTSE Global All Cap");
    expect(feeder("Vanguard Total World Stock Index Fund ETF")).toBe("FTSE Global All Cap");
    expect(feeder("Vanguard Total International Stock ETF")).toBe("FTSE Global All Cap ex US");
    expect(feeder("iShares MSCI ACWI ex U.S. ETF")).toBe("MSCI ACWI ex USA");
    expect(direct("FTSE Global All Cap Index")).toBe("FTSE Global All Cap");
    expect(direct("MSCI World ex USA Index (Net)")).toBe("MSCI World ex USA");
    expect(canonicalIndexName("ftse global all cap")).toBe("FTSE Global All Cap");
  });

  it("separates on a word it doesn't know rather than guessing the funds are alike", () => {
    expect(feeder("Example S&P 500 Zebra ETF")).toBe("S&P 500 Example Zebra");
  });

  it("reads a directly held index from the benchmark, Thai text included", () => {
    expect(direct("ดัชนีผลตอบแทนรวม SET 50 (SET50 TRI)")).toBe("SET50");
    expect(direct("ดัชนีผลตอบแทนรวมตลาดหลักทรัพย์แห่งประเทศไทย (SET TRI)")).toBe("SET");
    expect(
      direct(
        "ดัชนีผลตอบแทนรวม SET 50 Free Float Adjusted Market Capitalization Weighted (SET50FF TRI)",
      ),
    ).toBe("SET50FF");
    // The same index declared twice is one index.
    expect(direct("ดัชนีผลตอบแทนรวม SET 100 (SET100 TRI)", "SET100 TRI")).toBe("SET100");
  });

  it("gives none for a blend, an unknown index or an active fund", () => {
    expect(direct("ดัชนี MSCI China TRN", "ดัชนี Hang Seng")).toBeNull();
    expect(direct("SET50 TRI", "อัตราดอกเบี้ยเงินฝากประจำ 1 ปี")).toBeNull();
    expect(direct("ดัชนี BCAP Mid Small Cap CG Index TR")).toBeNull();
    expect(feeder("Example Worldwide Growth Fund")).toBeNull();
    expect(feeder("iShares Core S&P 500 ETF", "AN")).toBeNull();
  });

  it("goes by the master fund, not by a benchmark it doesn't track", () => {
    expect(
      trackedIndexOf({
        managementStyle: "PN",
        indexFamily: "S&P 500",
        isFeederFund: true,
        feederMasterFund: "Example Semiconductor ETF",
        benchmarks: ["S&P 500 Total Return"],
      }),
    ).toBeNull();
  });

  it("falls back to the official family only when there is no text to read", () => {
    const f = { managementStyle: "PM", isFeederFund: false, feederMasterFund: null };
    expect(trackedIndexOf({ ...f, indexFamily: "SET50", benchmarks: [] })?.name).toBe("SET50");
    expect(trackedIndexOf({ ...f, indexFamily: null, benchmarks: [] })).toBeNull();
  });
});

describe("index names", () => {
  it("says what a plain index covers, and nothing for a variant", () => {
    expect(readIndexName("MSCI World")?.covers).toContain("no emerging markets");
    expect(readIndexName("iShares Edge MSCI World Quality Factor UCITS ETF")).toEqual({
      name: "MSCI World Quality Factor",
      covers: null,
    });
  });

  it("accepts an index as people type it", () => {
    expect(canonicalIndexName("s&p500")).toBe("S&P 500");
    expect(canonicalIndexName("Nasdaq 100")).toBe("NASDAQ-100");
    expect(canonicalIndexName("MSCI Emerging Markets")).toBe("MSCI EM");
    expect(canonicalIndexName("S&P 500 Momentum")).toBe("S&P 500 Momentum");
    expect(canonicalIndexName("Made-up Index")).toBe("Made-up Index");
  });
});

describe("findIndexNames", () => {
  it("stores every index it finds under its one name", () => {
    for (const typed of ["sp500", "nasdaq100", "EURO STOXX"])
      expect(findIndexNames(typed)).toContain(canonicalIndexName(typed));
  });

  it("finds an index however its name is punctuated, and nothing for one letter", () => {
    expect(findIndexNames("sp500")).toContain("S&P 500");
    expect(findIndexNames("euro stoxx")).toContain("EURO STOXX 50");
    expect(findIndexNames("s")).toEqual([]);
  });
});

it("keeps a value index and mainland Chinese shares apart from the plain index", () => {
  const plainly = (name: string) => {
    const read = readIndexName(name);
    return read?.covers ? read.name : null;
  };
  expect(plainly("Vanguard S&P 500 Value ETF")).toBeNull();
  expect(plainly("iShares Russell 2000 Value ETF")).toBeNull();
  expect(plainly("iShares MSCI China A ETF")).toBe("MSCI China A");
  expect(plainly("S&P 500 Index (Notional Value)")).toBe("S&P 500");
});
