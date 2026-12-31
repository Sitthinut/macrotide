// Telling a published figure from the 0, 999 and huge negatives sent for "not reported".
import { describe, expect, it } from "vitest";
import {
  etfFeePct,
  fundUnitsPct,
  hedgeRatio,
  isStale,
  maxDrawdown,
  periodReturn,
  trackingError,
  transactionFee,
  yearsBetween,
} from "./fund-figures";
import { fundNameKey, isUsCountry } from "./fund-names";

describe("SEC figures", () => {
  it("reads a hedge ratio, and 0 only for a fund that says it doesn't hedge", () => {
    expect(hedgeRatio(79.4, "discretionary")).toBe(79.4);
    expect(hedgeRatio(106.4, "full")).toBe(106.4);
    expect(hedgeRatio(0, "none")).toBe(0);
    for (const policy of ["full", "discretionary", "per-class", null])
      expect(hedgeRatio(0, policy)).toBeNull();
    expect(hedgeRatio(999, "none")).toBeNull();
    expect(hedgeRatio(null, "none")).toBeNull();
  });

  it("drops placeholder risk figures", () => {
    expect(trackingError(0.16)).toBe(0.16);
    for (const v of [0, 999.99, null]) expect(trackingError(v)).toBeNull();
    expect(maxDrawdown(-24.3)).toBe(-24.3);
    for (const v of [0, 12, -214682628100, null]) expect(maxDrawdown(v)).toBeNull();
  });

  it("drops returns for a period the fund hasn't lived through", () => {
    expect(periodReturn("6.89", 5, "2026-11-30", "2012-09-24")).toBe(6.89);
    expect(periodReturn("-8.6", 5, "2026-11-30", null)).toBe(-8.6);
    expect(periodReturn("0", 5, "2026-11-30", "2012-09-24")).toBeNull();
    expect(periodReturn("-214682628100", 1, "2026-11-30", "2012-09-24")).toBeNull();
    expect(periodReturn("4.2", 3, "2026-11-30", "2025-01-10")).toBeNull();
    expect(periodReturn("", 1, "2026-11-30", "2012-09-24")).toBeNull();
    // Closing on the last working day doesn't cost a fund its first full year.
    expect(periodReturn("4.2", 1, "2026-11-28", "2025-11-30")).toBe(4.2);
  });

  it("takes a zero buy or sell fee as not charged only where the class's fee is published", () => {
    expect(transactionFee(0, true)).toBe(0);
    expect(transactionFee(0, false)).toBeNull();
    expect(transactionFee(1.5, false)).toBe(1.5);
    expect(transactionFee(300, true)).toBeNull();
  });

  it("reads a US ETF's fee as a percent, and not a 0 or an absurd one", () => {
    expect(etfFeePct(0.0003)).toBe(0.03);
    expect(etfFeePct(0.0032)).toBe(0.32);
    for (const v of [0, 0.3561, null]) expect(etfFeePct(v)).toBeNull();
  });

  it("marks a figure old after half a year, or with no date at all", () => {
    expect(isStale("2026-11-30", "2026-12-31")).toBe(false);
    expect(isStale("2026-06-30", "2026-12-31")).toBe(true);
    expect(isStale(null, "2026-12-31")).toBe(true);
    // A factsheet filed ahead of the day it takes effect is not old.
    expect(isStale("2027-01-04", "2026-12-31")).toBe(false);
  });

  it("counts a fund's age in years", () => {
    expect(yearsBetween("2021-06-21", "2026-12-31")).toBe(5.5);
    expect(yearsBetween(null, "2026-12-31")).toBeNull();
  });

  it("adds up what a fund holds in other funds, not property units or its own shares", () => {
    expect(
      fundUnitsPct([
        { assetName: "หน่วยลงทุนต่างประเทศ", assetRatio: 60 },
        { assetName: "Exchange Traded Fund - Equity - US Dollar", assetRatio: 15 },
        { assetName: "Unit Trust - Real Estate - SGD", assetRatio: 10 },
        { assetName: "ตราสารทุนและหน่วยลงทุน", assetRatio: 10 },
        { assetName: "เงินฝากธนาคาร", assetRatio: 5 },
      ]),
    ).toBe(75);
  });
});

describe("fundNameKey", () => {
  it("levels spelling, and nothing that could name another fund", () => {
    const same = (a: string, b: string) => expect(fundNameKey(a)).toBe(fundNameKey(b));
    same("กองทุน iShares Core S&P 500 ETF", "iShares Core S&P 500 ETF");
    same("Schwab U.S. Dividend Equity ETF", "Schwab US Dividend Equity ETF");
    same("Vanguard Total World Stock ETF", "Vanguard Total World Stock Index ETF");
    same("SPDR S&P 500 ETF Trust", "State Street® SPDR® S&P 500® ETF Trust");
    expect(fundNameKey("VanEck Semiconductor UCITS ETF")).not.toBe(
      fundNameKey("VanEck Semiconductor ETF"),
    );
    expect(fundNameKey("iShares MSCI ACWI ETF")).not.toBe(fundNameKey("iShares MSCI ACWX ETF"));
    expect(fundNameKey(null)).toBe("");
  });

  it("knows a US registration", () => {
    expect(isUsCountry("สหรัฐอเมริกา")).toBe(true);
    expect(isUsCountry("ฮ่องกง")).toBe(false);
    expect(isUsCountry(null)).toBe(false);
  });
});
