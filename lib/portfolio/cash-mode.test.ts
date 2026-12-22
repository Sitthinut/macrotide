import { describe, expect, it } from "vitest";
import type { CashDecomp, SeriesPoint } from "@/lib/static/types";
import {
  applyCashMode,
  excludedCashCost,
  onlyExcludedCash,
  returnValue,
  uninvestedCash,
} from "./cash-mode";
import { heroReturn } from "./returns-breakdown";

const sp = (pairs: [string, number][]): SeriesPoint[] => pairs.map(([d, v]) => ({ d, v }));

// A book: ฿1,000 in funds + ฿500 held cash (฿200 reserved) + ฿300 in-transit
// settlement cash (a fund switch mid-flight). Total value = ฿1,800.
const decomp: CashDecomp = {
  // All cash = held (500) + in-transit float (300) — for the Mix composition.
  cashValue: sp([
    ["2026-01-01", 800],
    ["2026-02-01", 800],
  ]),
  // Held cash accounts only — the "Funds only" exclusion slice (excludes the float).
  heldCashValue: sp([
    ["2026-01-01", 500],
    ["2026-02-01", 500],
  ]),
  reservedCashValue: sp([
    ["2026-01-01", 200],
    ["2026-02-01", 200],
  ]),
  // In-transit float carries no contribution; cash contrib = the held-cash events.
  cashContrib: sp([
    ["2026-01-01", 500],
    ["2026-02-01", 500],
  ]),
  reservedCashContrib: sp([
    ["2026-01-01", 200],
    ["2026-02-01", 200],
  ]),
};

const value = sp([
  ["2026-01-01", 1700],
  ["2026-02-01", 1800],
]);
const netInvested = sp([
  ["2026-01-01", 1500],
  ["2026-02-01", 1500],
]);

describe("applyCashMode", () => {
  it("incl. cash keeps non-reserved cash, drops only reserved", () => {
    const { series, netInvested: contrib } = applyCashMode("incl", value, netInvested, decomp);
    // 1800 − 200 reserved = 1600 value; 1500 − 200 reserved = 1300 contrib.
    expect(series.at(-1)?.v).toBe(1600);
    expect(contrib.at(-1)?.v).toBe(1300);
  });

  it("funds only drops held cash but KEEPS in-transit settlement float", () => {
    const { series, netInvested: contrib } = applyCashMode("funds", value, netInvested, decomp);
    // 1800 − 500 held cash = 1300 value (the ฿300 in-transit float stays — a switch
    // is not idle cash); 1500 − 500 held-cash contrib = 1000 contrib.
    expect(series.at(-1)?.v).toBe(1300);
    expect(contrib.at(-1)?.v).toBe(1000);
  });

  it("passes inputs through unchanged when there's no decomposition", () => {
    const { series, netInvested: contrib } = applyCashMode("funds", value, netInvested, undefined);
    expect(series).toEqual(value);
    expect(contrib).toEqual(netInvested);
  });

  it("treats a missing contribution line as empty", () => {
    const { netInvested: contrib } = applyCashMode("incl", value, undefined, decomp);
    expect(contrib).toEqual([]);
  });
});

describe("returnValue", () => {
  it("removes reserved cash in incl. mode and held cash in funds mode", () => {
    expect(returnValue("incl", 1800, decomp)).toBe(1600);
    expect(returnValue("funds", 1800, decomp)).toBe(1300);
  });
  it("returns the full value when there's no decomposition", () => {
    expect(returnValue("funds", 1800, undefined)).toBe(1800);
  });
});

describe("uninvestedCash", () => {
  it("is held cash minus reserved (excludes in-transit float)", () => {
    // held 500 − reserved 200 = 300; the ฿300 in-transit float is NOT idle cash.
    expect(uninvestedCash(decomp)).toBe(300);
  });
  it("is zero without a decomposition", () => {
    expect(uninvestedCash(undefined)).toBe(0);
  });
});

describe("a portfolio of only excluded cash", () => {
  const flat = (v: number) =>
    sp([
      ["2026-01-01", v],
      ["2026-02-01", v],
    ]);
  const all: CashDecomp = {
    cashValue: flat(1000),
    heldCashValue: flat(1000),
    reservedCashValue: flat(1000),
    cashContrib: flat(1000),
    reservedCashContrib: flat(1000),
  };
  const account = { quoteSource: "cash", value: 1000, cost: 1000, reservedValue: 1000 } as const;

  it("shows no gain or loss when it is all reserved", () => {
    const view = applyCashMode("incl", flat(1000), flat(1000), all);
    const cost = 1000 - excludedCashCost("incl", [account], all);
    const contributed = view.netInvested.at(-1)?.v ?? null;
    const r = heroReturn(returnValue("incl", 1000, all), contributed, cost);
    expect(r).toMatchObject({ pnl: 0, pnlPct: 0 });
    expect(onlyExcludedCash(flat(1000), view)).toBe(true);
  });

  it("shows no gain or loss on investable cash under Funds only", () => {
    const investable = { ...account, reservedValue: 0 };
    const decompFree = { ...all, reservedCashValue: flat(0), reservedCashContrib: flat(0) };
    expect(excludedCashCost("funds", [investable], decompFree)).toBe(1000);
    expect(excludedCashCost("incl", [investable], decompFree)).toBe(0);
    const incl = applyCashMode("incl", flat(1000), flat(1000), decompFree);
    expect(onlyExcludedCash(flat(1000), incl)).toBe(false);
  });

  it("drops a partly reserved account whole, as the value line does", () => {
    const partly = { ...account, reservedValue: 400 };
    const cost = 1000 - excludedCashCost("incl", [partly], all);
    expect(heroReturn(returnValue("incl", 1000, all), 0, cost)).toMatchObject({ pnl: 0 });
  });

  it("keeps the cost of funds, and drops nothing without a cash split", () => {
    const fund = { quoteSource: "market", value: 700, cost: 500 } as const;
    expect(excludedCashCost("funds", [fund, account], all)).toBe(1000);
    expect(excludedCashCost("funds", [fund, account], undefined)).toBe(0);
  });

  it("is not claimed for an empty portfolio", () => {
    expect(onlyExcludedCash([], { series: [], netInvested: [] })).toBe(false);
    expect(onlyExcludedCash(flat(0), { series: flat(0), netInvested: flat(0) })).toBe(false);
  });
});
