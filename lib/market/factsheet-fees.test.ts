import { describe, expect, it } from "vitest";
import { readFactsheetExpenses } from "./factsheet-fees";

describe("readFactsheetExpenses", () => {
  it("reads the allowed and charged totals of a single-class fund, past other columns", () => {
    const text = [
      "ข้อมูล ณ วันที่ 30 ตุลาคม 2569",
      " ค่าธรรมเนียม            สูงสุดไม่เกิน     เก็บจริง        Information Technology     37.96",
      " การจัดการ                 3.2100          0.5350",
      " รวมค่าใช้จ่าย               4.8685          0.6265        Consumer Discretionary     9.30",
    ].join("\n");
    expect(readFactsheetExpenses(text, ["main"])).toEqual([
      { className: "main", maxPct: 4.8685, chargedPct: 0.6265, asOf: "2026-10-30" },
    ]);
  });

  it("matches labels whose vowels and tone marks were damaged in extraction", () => {
    const text = "ขอมลุ่ ณ วนท 31 ตลุ่าคม 2569\n  รวมคาใช้จ่ำย (รวม VAT)    2.18   1.05";
    expect(readFactsheetExpenses(text, ["main"])).toEqual([
      { className: "main", maxPct: 2.18, chargedPct: 1.05, asOf: "2026-10-31" },
    ]);
  });

  it("gives each class of a multi-class file its own fee", () => {
    const text = [
      "ข้อมูล ณ วันที่ 30 พ.ย. 2569",
      "EXAMPLE-A\nรวมค่าใช้จ่าย  2.00  1.00",
      "ข้อมูล ณ วันที่ 30 พ.ย. 2569",
      "EXAMPLE\u00adA(D)\nรวมค่าใช้จ่าย  2.00  1.20",
    ].join("\f");
    expect(readFactsheetExpenses(text, ["EXAMPLE-A", "EXAMPLE-A(D)"])).toMatchObject([
      { className: "EXAMPLE-A", chargedPct: 1, asOf: "2026-11-30" },
      { className: "EXAMPLE-A(D)", chargedPct: 1.2, asOf: "2026-11-30" },
    ]);
  });

  it("names no class when the page could mean several", () => {
    const text = "EXAMPLE-A EXAMPLE-B\nรวมค่าใช้จ่าย  2.00  1.00";
    expect(readFactsheetExpenses(text, ["EXAMPLE-A", "EXAMPLE-B"])[0].className).toBeNull();
  });

  it("leaves the charged fee unknown when the page prints none", () => {
    const text = "รวมค่าใช้จ่าย   2.00   ยังไม่เรียกเก็บ";
    expect(readFactsheetExpenses(text, ["main"])[0]).toMatchObject({
      maxPct: 2,
      chargedPct: null,
    });
  });

  it("does not take a figure from the next column for a fee that isn't printed", () => {
    const text = [
      `ค่าธรรมเนียม${" ".repeat(20)}สูงสุดไม่เกิน${" ".repeat(12)}เก็บจริง${" ".repeat(30)}หลักทรัพย์`,
      `รวมค่าใช้จ่าย${" ".repeat(20)}4.3870${" ".repeat(60)}EXAMPLE CORP   3.51`,
    ].join("\n");
    expect(readFactsheetExpenses(text, ["main"])[0]).toMatchObject({
      maxPct: 4.387,
      chargedPct: null,
    });
  });

  it("reads labels with dropped letters or stray digits in them", () => {
    for (const label of ["รวม าใช าย", "รวมคาใช3จาย"]) {
      expect(readFactsheetExpenses(`${label}   3.4500%   0.6163%`, ["main"])[0]).toMatchObject({
        maxPct: 3.45,
        chargedPct: 0.6163,
      });
    }
  });

  it("skips a month abbreviation it can't tell apart", () => {
    // ม.ค. (January) and มี.ค. (March) share their consonants.
    const text = "ข้อมูล ณ วันที่ 31 มี.ค. 2569\nรวมค่าใช้จ่าย  2.00  1.00";
    expect(readFactsheetExpenses(text, ["main"])[0].asOf).toBeNull();
  });
});
