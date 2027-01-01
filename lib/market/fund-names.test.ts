import { describe, expect, it } from "vitest";
import { ETF_BY_OTHER_NAME, fundNameKey } from "./fund-names";

describe("fundNameKey", () => {
  it("levels spelling: marks, the Thai prefix, '&' and issuer rebrands", () => {
    const same = [
      ["ชื่อกองทุนหลัก :  Example BuyBack Achievers™ ETF", "Example BuyBack Achievers ETF"],
      ["กองทุน Example® Drone & Modern Warfare ETF", "Example Drone and Modern Warfare ETF"],
      ["VanEck Vectors Example ETF", "VanEck Example ETF"],
      ["State Street® SPDR® Example ETF", "SPDR Example ETF"],
    ];
    for (const [a, b] of same) expect(fundNameKey(a)).toBe(fundNameKey(b));
  });

  it("keeps different funds apart", () => {
    const different = [
      ["Example S&P 500 ETF", "Example S&P 500 UCITS ETF"],
      ["Example Semiconductor ETF", "Example Fabless Semiconductor ETF"],
      ["Example Drone ETF", "Example Drone 2X ETF"],
    ];
    for (const [a, b] of different) expect(fundNameKey(a)).not.toBe(fundNameKey(b));
  });

  it("lists other names in the form they are looked up by", () => {
    for (const key of Object.keys(ETF_BY_OTHER_NAME)) expect(fundNameKey(key)).toBe(key);
  });
});
