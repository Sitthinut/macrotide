import { describe, expect, it } from "vitest";
import {
  classCorrelation,
  computeModelFigures,
  fillSleeveColors,
  isMixComplete,
  MODEL_ASSUMPTIONS,
  SLEEVE_PALETTE,
} from "./model-figures";

const eq = { assetClass: "equity" as const, ter: null };
const bond = { assetClass: "bond" as const, ter: null };

describe("computeModelFigures", () => {
  it("an all-equity mix takes the equity assumptions", () => {
    expect(computeModelFigures([{ pct: 100 }], [eq])).toMatchObject({
      expectedReturn: MODEL_ASSUMPTIONS.equity.expectedReturn,
      expectedVolatility: MODEL_ASSUMPTIONS.equity.volatility,
      ter: null,
      terCoverage: 0,
      unclassifiedPct: 0,
    });
  });

  it("weights return linearly and volatility with the class correlation", () => {
    // 80/20: return 0.8·7 + 0.2·3; variance .64·256 + .04·25 + 2·.8·.2·.1·16·5.
    const f = computeModelFigures([{ pct: 80 }, { pct: 20 }], [eq, bond]);
    expect(f.expectedReturn).toBe(6.2);
    expect(f.expectedVolatility).toBe(12.9);
  });

  it("normalizes weights that don't add up to 100", () => {
    const a = computeModelFigures([{ pct: 30 }, { pct: 30 }], [eq, bond]);
    const b = computeModelFigures([{ pct: 50 }, { pct: 50 }], [eq, bond]);
    expect(a).toEqual(b);
  });

  it("sums sleeves of one class (treated as perfectly correlated)", () => {
    const split = computeModelFigures([{ pct: 50 }, { pct: 50 }], [eq, eq]);
    expect(split.expectedVolatility).toBe(16);
  });

  it("averages the fee over the sleeves whose fee is known, and reports coverage", () => {
    const f = computeModelFigures(
      [{ pct: 50 }, { pct: 25 }, { pct: 25 }],
      [
        { assetClass: "equity", ter: 0.4 },
        { assetClass: "bond", ter: 0.2 },
        { assetClass: "bond", ter: null },
      ],
    );
    // (0.5·0.4 + 0.25·0.2) / 0.75
    expect(f.ter).toBe(0.33);
    expect(f.terCoverage).toBe(75);
  });

  it("counts a sleeve of unknown class as mixed and reports it", () => {
    const f = computeModelFigures([{ pct: 100 }], [{ assetClass: null, ter: null }]);
    expect(f.expectedReturn).toBe(MODEL_ASSUMPTIONS.mixed.expectedReturn);
    expect(f.unclassifiedPct).toBe(100);
    const unknown = computeModelFigures([{ pct: 100 }], [{ assetClass: "unknown", ter: null }]);
    expect(unknown.unclassifiedPct).toBe(100);
  });

  it("cash is uncorrelated and barely moves", () => {
    expect(classCorrelation("cash", "equity")).toBe(0);
    const f = computeModelFigures([{ pct: 100 }], [{ assetClass: "cash", ter: 0.1 }]);
    expect(f).toMatchObject({ expectedReturn: 1.5, expectedVolatility: 0.5, ter: 0.1 });
  });

  it("an empty or zero mix gives zero figures", () => {
    expect(computeModelFigures([], [])).toMatchObject({ expectedReturn: 0, ter: null });
    expect(computeModelFigures([{ pct: 0 }], [eq])).toMatchObject({ expectedVolatility: 0 });
  });
});

describe("isMixComplete", () => {
  it("accepts 100% within the tolerance", () => {
    expect(isMixComplete([{ pct: 33.33 }, { pct: 33.33 }, { pct: 33.34 }])).toBe(true);
    expect(isMixComplete([{ pct: 60 }, { pct: 40.05 }])).toBe(true);
    expect(isMixComplete([{ pct: 60 }, { pct: 39 }])).toBe(false);
  });
});

describe("fillSleeveColors", () => {
  it("keeps given colors and gives the rest unused palette colors", () => {
    const out = fillSleeveColors([{ color: SLEEVE_PALETTE[0] }, {}, { color: "#123456" }, {}]);
    expect(out.map((s) => s.color)).toEqual([
      SLEEVE_PALETTE[0],
      SLEEVE_PALETTE[1],
      "#123456",
      SLEEVE_PALETTE[2],
    ]);
  });
});
