import { describe, expect, it } from "vitest";
import type { UsDividend } from "@/lib/market/corporate-actions";
import {
  checkDividends,
  exDateNote,
  exDateOfNote,
  type PositionEvent,
  type RecordedDividend,
} from "./missing-dividends";

let id = 0;
const ev = (
  tradeDate: string,
  kind: PositionEvent["kind"],
  units: number | null,
  over: Partial<PositionEvent> = {},
): PositionEvent => ({
  id: ++id,
  ticker: "EXTH.BK",
  kind,
  tradeDate,
  units,
  amount: kind === "buy" ? -100 : 100,
  unitsGiven: true,
  ...over,
});
const div = (exDate: string, cashAmount: number, over: Partial<UsDividend> = {}): UsDividend => ({
  exDate,
  payableDate: null,
  recordDate: null,
  cashAmount,
  special: false,
  ...over,
});
const got = (rowId: number, date: string, received: number | null, exDate: string | null = null) =>
  ({ id: rowId, date, received, exDate }) satisfies RecordedDividend;
const check = (over: Partial<Parameters<typeof checkDividends>[0]>) =>
  checkDividends({
    events: [ev("2025-01-10", "buy", 100)],
    dividends: [],
    splits: [],
    recorded: [],
    today: "2026-12-31",
    ...over,
  });

describe("who is owed a dividend", () => {
  const dividends = [div("2025-03-10", 2)];

  it("counts a buy the day before the ex-date, and not one on it", () => {
    const events = [ev("2025-03-09", "buy", 100), ev("2025-03-10", "buy", 900)];
    expect(check({ events, dividends })).toMatchObject([
      { shares: 100, gross: 200, status: "missing" },
    ]);
    expect(check({ events: [ev("2025-03-10", "buy", 100)], dividends })).toEqual([]);
  });

  it("still owes shares sold on the ex-date, and not ones sold the day before", () => {
    const buy = ev("2025-01-10", "buy", 100);
    expect(check({ events: [buy, ev("2025-03-10", "sell", 100)], dividends })[0].shares).toBe(100);
    expect(check({ events: [buy, ev("2025-03-09", "sell", 60)], dividends })[0].shares).toBe(40);
    expect(check({ events: [buy, ev("2025-03-09", "sell", 100)], dividends })).toEqual([]);
  });

  it("says nothing about ex-dates before the ledger starts or still ahead", () => {
    const events = [ev("2025-03-10", "opening", 100)];
    expect(check({ events, dividends: [...dividends, div("2027-01-05", 2)] })).toEqual([]);
  });

  it("takes a later balance as the share count, and marks a derived one as estimated", () => {
    const events = [
      ev("2025-01-10", "buy", 100, { unitsGiven: false }),
      ev("2025-02-01", "snapshot", 250),
    ];
    expect(check({ events, dividends })[0]).toMatchObject({ shares: 250, sharesEstimated: false });
    expect(check({ events: [events[0]], dividends })[0].sharesEstimated).toBe(true);
  });

  it("adds up two payments of one ex-date and keeps them listed", () => {
    const two = [div("2025-03-10", 1.5), div("2025-03-10", 0.5, { special: true })];
    expect(check({ dividends: two })).toMatchObject([
      {
        amountPerShare: 2,
        gross: 200,
        payments: [
          { amountPerShare: 1.5, special: false },
          { amountPerShare: 0.5, special: true },
        ],
      },
    ]);
  });

  it("holds back one whose payment date is still ahead", () => {
    const dividends = [div("2026-12-20", 1, { payableDate: "2027-01-15" })];
    expect(check({ dividends })[0].status).toBe("not_paid_yet");
  });

  it("says a recent one with no known payment date may not be paid yet", () => {
    const out = check({ dividends: [div("2026-12-10", 1), div("2026-06-10", 1)] });
    expect(out.map((c) => [c.status, c.maybeNotPaid])).toEqual([
      ["missing", true],
      ["missing", undefined],
    ]);
  });
});

describe("matching what the ledger already has", () => {
  const dividends = [div("2025-03-10", 2)];

  it("knows a dividend booked after tax on its payment date, or on the ex-date", () => {
    for (const r of [got(1, "2025-04-28", 180), got(1, "2025-03-10", 200)])
      expect(check({ dividends, recorded: [r] })[0]).toMatchObject({
        status: "recorded",
        rowIds: [1],
      });
  });

  it("uses each row once: one of two equal dividends stays missing", () => {
    const both = [div("2025-03-10", 2), div("2025-05-12", 2)];
    const out = check({ dividends: both, recorded: [got(1, "2025-06-05", 180)] });
    expect(out.map((c) => [c.exDate, c.status])).toEqual([
      ["2025-05-12", "recorded"],
      ["2025-03-10", "missing"],
    ]);
  });

  it("asks for a look when the amount is far off or its rate is unknown", () => {
    for (const received of [40, 900, null])
      expect(check({ dividends, recorded: [got(7, "2025-04-01", received)] })[0]).toMatchObject({
        status: "unclear",
        rowIds: [7],
      });
  });

  it("adds up parts booked as separate rows", () => {
    const recorded = [got(1, "2025-04-01", 90), got(2, "2025-04-02", 90)];
    const [c] = check({ dividends, recorded });
    expect(c.status).toBe("recorded");
    expect([...c.rowIds].sort()).toEqual([1, 2]);
  });

  it("notices when only one of an ex-date's two payments is there", () => {
    const two = [div("2025-03-10", 1.5), div("2025-03-10", 0.5, { special: true })];
    const status = (...paid: number[]) =>
      check({ dividends: two, recorded: paid.map((n, i) => got(i, "2025-04-01", n)) })[0].status;
    expect(status(135)).toBe("unclear");
    expect(status(135, 45)).toBe("recorded");
    expect(status(180)).toBe("recorded");
  });

  it("goes by an ex-date in the note, whatever the date or amount", () => {
    const recorded = [got(1, "2026-02-01", 12, "2025-03-10")];
    expect(check({ dividends, recorded })[0].status).toBe("recorded");
    expect(exDateOfNote(exDateNote("2025-03-10"))).toBe("2025-03-10");
    expect(exDateOfNote("paid late, ex-date: 2025-03-10")).toBe("2025-03-10");
    expect(exDateOfNote("no date")).toBeNull();
  });
});

describe("splits", () => {
  const split = { exDate: "2025-04-28", ratio: 10 };
  const dividends = [div("2025-03-10", 4), div("2025-09-10", 0.5)];

  it("counts the shares on each side of a split the ledger holds", () => {
    const events = [ev("2025-01-10", "buy", 100), ev("2025-04-28", "split", 10, { amount: 0 })];
    const out = check({ events, dividends, splits: [split] });
    expect(out.map((c) => [c.exDate, c.shares, c.gross, c.status])).toEqual([
      ["2025-09-10", 1000, 500, "missing"],
      ["2025-03-10", 100, 400, "missing"],
    ]);
  });

  it("won't suggest an amount across a split the ledger lacks", () => {
    const out = check({ dividends, splits: [split] });
    expect(out[0]).toMatchObject({ status: "unclear", unrecordedSplit: split });
    expect(out[1]).toMatchObject({ exDate: "2025-03-10", status: "missing" });
  });

  it("trusts a balance stated after the split, and a payment that fits the new shares", () => {
    const events = [ev("2025-01-10", "buy", 100), ev("2025-06-01", "snapshot", 1000)];
    expect(check({ events, dividends, splits: [split] })[0]).toMatchObject({
      shares: 1000,
      status: "missing",
    });
    const recorded = [got(3, "2025-10-01", 450)];
    expect(check({ dividends, splits: [split], recorded })[0].status).toBe("recorded");
  });
});
