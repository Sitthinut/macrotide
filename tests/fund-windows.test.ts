import { describe, expect, it } from "vitest";
import {
  type DatedFund,
  type FundEvidence,
  type FundRow,
  fundByDate,
  fundWindows,
  pickPossible,
  projIdYearStart,
  resolveFunds,
} from "@/lib/portfolio/fund-windows";

// ADR 0007's fund rule, one test per row of its evidence and case tables. Synthetic
// funds: OLD ran 2017-03-01 to 2020-06-30, NEW opened 2020-07-01 under the same code.

const ev = (over: Partial<FundEvidence> & { projId: string }): FundEvidence => ({
  className: "main",
  live: false,
  holdable: true,
  initDate: null,
  regisDate: null,
  cancelDate: null,
  ownNav: null,
  ...over,
});
const OLD = ev({ projId: "OLD_2560", initDate: "2017-03-01", cancelDate: "2020-06-30" });
const NEW = ev({ projId: "NEW_2563", live: true, initDate: "2020-07-01" });
const pair = () => fundWindows([NEW, OLD]);
const at = (ws: DatedFund[], id: string) => ws.find((w) => w.projId === id) as DatedFund;
const one = (ws: DatedFund[], row: FundRow) => resolveFunds(ws, [row])[0];
const fundOf = (ws: DatedFund[], kind: string, tradeDate: string, extra: Partial<FundRow> = {}) =>
  one(ws, { kind, tradeDate, units: 1, ...extra }).fund?.projId ?? null;

describe("fund windows: the evidence", () => {
  it("reads the registration year from a proj_id in Thai years", () => {
    expect(projIdYearStart("M0151_2569")).toBe("2026-01-01");
    expect(projIdYearStart("NOYEAR")).toBeNull();
  });

  it("uses clean SEC dates as they are, with the offering fortnight before the start", () => {
    const ws = pair();
    expect(ws.map((w) => w.projId)).toEqual(["OLD_2560", "NEW_2563"]);
    expect(at(ws, "OLD_2560")).toMatchObject({
      start: "2017-03-01",
      end: "2020-06-30",
      startBy: "sec",
      endBy: "sec",
    });
    expect(at(ws, "NEW_2563")).toMatchObject({ from: "2020-06-17", until: "9999-12-31" });
  });

  it("ends a closed fund with no cancel date at its last own priced day", () => {
    const old = { ...OLD, cancelDate: null, ownNav: { first: "2017-03-01", last: "2020-06-20" } };
    expect(at(fundWindows([old, NEW]), "OLD_2560")).toMatchObject({
      end: "2020-06-20",
      endBy: "nav",
    });
  });

  it("else ends it the day before the next fund starts", () => {
    expect(at(fundWindows([{ ...OLD, cancelDate: null }, NEW]), "OLD_2560")).toMatchObject({
      end: "2020-06-30",
      endBy: "next_start",
    });
  });

  it("sets aside a live fund's copied inception for its registration date", () => {
    const copied = { ...NEW, initDate: OLD.initDate, regisDate: "2020-07-01" };
    expect(at(fundWindows([OLD, copied]), "NEW_2563")).toMatchObject({
      start: "2020-07-01",
      startBy: "registration",
    });
  });

  it("with no registration date, a copied start falls to the fund's own prices", () => {
    const copied = {
      ...NEW,
      initDate: OLD.initDate,
      ownNav: { first: "2020-07-02", last: "2026-01-01" },
    };
    expect(at(fundWindows([OLD, copied]), "NEW_2563")).toMatchObject({
      start: "2020-07-02",
      startBy: "nav",
    });
  });

  it("else to its proj_id year, no earlier than the day after the older fund's end", () => {
    const copied = { ...NEW, initDate: OLD.initDate };
    expect(at(fundWindows([OLD, copied]), "NEW_2563")).toMatchObject({
      start: "2020-07-01",
      startBy: "proj_year",
    });
  });

  it("sets aside an SEC start before the proj_id year", () => {
    const early = { ...NEW, initDate: "2001-01-01" };
    expect(at(fundWindows([OLD, early]), "NEW_2563")).toMatchObject({
      start: "2020-07-01",
      startBy: "proj_year",
    });
  });

  it("takes inception alone when there is no registration date", () => {
    expect(at(pair(), "NEW_2563")).toMatchObject({ start: "2020-07-01", startBy: "sec" });
  });

  it("lets a first priced day earlier than the SEC start win", () => {
    const priced = { ...NEW, ownNav: { first: "2020-06-25", last: "2026-01-01" } };
    expect(at(fundWindows([OLD, priced]), "NEW_2563").start).toBe("2020-06-25");
  });

  it("lets the cancel date win over a later priced day", () => {
    const old = { ...OLD, ownNav: { first: "2017-03-01", last: "2020-09-01" } };
    expect(at(fundWindows([old, NEW]), "OLD_2560")).toMatchObject({
      end: "2020-06-30",
      endBy: "sec",
    });
  });

  it("leaves a fund with no dates at all undated", () => {
    const bare = ev({ projId: "BARE", live: false });
    expect(at(fundWindows([bare, NEW]), "BARE")).toMatchObject({ start: null, from: "" });
  });
});

describe("a live fund renamed away from the code", () => {
  const RENAMED = ev({ projId: "REN_2560", live: true, initDate: "2017-03-01", leftCode: true });
  const TAKER = ev({ projId: "TAK_2566", live: true, initDate: "2023-05-01" });
  const ws = () => fundWindows([TAKER, RENAMED]);

  it("ends its window for the old code the day before the taker starts", () => {
    expect(at(ws(), "REN_2560")).toMatchObject({ end: "2023-04-30", endBy: "next_start" });
  });

  it("resolves rows after the taker opens by date, not as undecidable", () => {
    expect(one(ws(), { kind: "buy", tradeDate: "2024-01-10", units: 1 })).toMatchObject({
      fund: { projId: "TAK_2566" },
      by: "date",
      flag: null,
    });
    expect(fundOf(ws(), "snapshot", "2019-01-10")).toBe("REN_2560");
  });

  it("defaults to the fund carrying the code now", () => {
    const undated = fundWindows([
      ev({ projId: "REN", live: true, leftCode: true }),
      ev({ projId: "TAK", live: true }),
    ]);
    expect(fundByDate(undated, "buy", "2024-01-10")).toMatchObject({
      fund: { projId: "TAK" },
      undecidable: false,
    });
  });
});

describe("the fund a row means", () => {
  describe("by kind", () => {
    it("a buy in the newer fund's offering fortnight subscribes to the newer fund", () => {
      expect(fundOf(pair(), "buy", "2020-06-25")).toBe("NEW_2563");
      expect(fundOf(pair(), "buy", "2020-06-25", { units: null })).toBe("NEW_2563");
    });

    it("an opening (a transfer in) goes like a buy", () => {
      expect(fundOf(pair(), "opening", "2020-06-25")).toBe("NEW_2563");
    });

    it("a Balance in the overlap is the older fund, still held", () => {
      expect(fundOf(pair(), "snapshot", "2020-06-25")).toBe("OLD_2560");
      expect(fundOf(pair(), "snapshot", "2020-06-25", { units: null })).toBe("OLD_2560");
    });

    for (const kind of ["sell", "dividend", "fee", "split", "reinvest"])
      it(`a ${kind} goes to the fund holding the position, even after its cancel date`, () => {
        const ws = pair();
        const out = resolveFunds(ws, [
          { kind: "buy", tradeDate: "2018-01-01", units: 10 },
          { kind, tradeDate: "2020-08-01", units: kind === "sell" ? 10 : null },
        ]);
        expect(out[1]).toMatchObject({ fund: { projId: "OLD_2560" }, by: "position" });
      });

    it("an amount-only buy still holds a position for a later payout", () => {
      const out = resolveFunds(pair(), [
        { kind: "buy", tradeDate: "2018-01-01", units: null },
        { kind: "dividend", tradeDate: "2020-08-01" },
      ]);
      expect(out[1].fund?.projId).toBe("OLD_2560");
    });

    it("a payout with both funds held goes by its date", () => {
      const out = resolveFunds(pair(), [
        { kind: "buy", tradeDate: "2018-01-01", units: 10 },
        { kind: "buy", tradeDate: "2020-07-05", units: 5 },
        { kind: "dividend", tradeDate: "2020-08-01" },
      ]);
      expect(out.map((o) => o.fund?.projId)).toEqual(["OLD_2560", "NEW_2563", "NEW_2563"]);
      expect(out[2].by).toBe("date");
    });

    it("a sold-out position no longer claims a payout", () => {
      const out = resolveFunds(pair(), [
        { kind: "buy", tradeDate: "2018-01-01", units: 10 },
        { kind: "sell", tradeDate: "2019-01-01", units: 10 },
        { kind: "buy", tradeDate: "2020-07-05", units: 5 },
        { kind: "dividend", tradeDate: "2020-08-01" },
      ]);
      expect(out[3]).toMatchObject({ fund: { projId: "NEW_2563" }, by: "position" });
    });

    it("a sold-out position of millions of units no longer claims a payout", () => {
      const out = resolveFunds(pair(), [
        { kind: "buy", tradeDate: "2018-01-01", units: 2_121_232.93 },
        { kind: "buy", tradeDate: "2018-02-01", units: 6_267_540.36 },
        { kind: "sell", tradeDate: "2019-01-01", units: 8_388_773.29 },
        { kind: "buy", tradeDate: "2020-06-25", units: 5 },
        { kind: "dividend", tradeDate: "2020-06-26" },
      ]);
      expect(out[4]).toMatchObject({ fund: { projId: "NEW_2563" }, by: "position" });
    });

    it("a switch's legs go by their own kinds", () => {
      const out = resolveFunds(pair(), [
        { kind: "buy", tradeDate: "2018-01-01", units: 10 },
        { kind: "sell", tradeDate: "2020-06-25", units: 10 },
        { kind: "buy", tradeDate: "2020-06-25", units: 9 },
      ]);
      expect(out.map((o) => o.fund?.projId)).toEqual(["OLD_2560", "OLD_2560", "NEW_2563"]);
    });
  });

  describe("by date", () => {
    it("on a closed fund's cancel day, the closed fund", () => {
      expect(fundOf(pair(), "snapshot", "2020-06-30")).toBe("OLD_2560");
    });

    it("when the newer fund opens on that cancel day, by kind", () => {
      const ws = fundWindows([OLD, { ...NEW, initDate: "2020-06-30" }]);
      expect(fundOf(ws, "buy", "2020-06-30")).toBe("NEW_2563");
      expect(fundOf(ws, "snapshot", "2020-06-30")).toBe("OLD_2560");
    });

    it("before the first fund existed, the first fund", () => {
      expect(fundOf(pair(), "buy", "2010-01-01")).toBe("OLD_2560");
    });

    it("in a gap, a subscription to the next fund and anything else to the one that ended", () => {
      const ws = fundWindows([OLD, { ...NEW, initDate: "2021-01-01" }]);
      expect(fundOf(ws, "buy", "2020-09-01")).toBe("NEW_2563");
      expect(fundOf(ws, "snapshot", "2020-09-01")).toBe("OLD_2560");
    });

    it("future-dated, the live fund", () => {
      expect(fundOf(pair(), "snapshot", "2099-01-01")).toBe("NEW_2563");
    });

    it("after a closed fund with no successor listed, no catalog fund yet", () => {
      const ws = fundWindows([
        OLD,
        ev({ projId: "OLDER_2550", initDate: "2007-01-01", cancelDate: "2010-01-01" }),
      ]);
      expect(one(ws, { kind: "buy", tradeDate: "2024-01-01", units: 1 }).fund).toBeNull();
    });

    it("three funds over a code's life: each neighbouring pair by its own dates", () => {
      const third = ev({ projId: "THIRD_2566", live: true, initDate: "2023-05-01" });
      const ws = fundWindows([third, OLD, { ...NEW, live: false, cancelDate: "2023-04-30" }]);
      expect(fundOf(ws, "buy", "2019-01-01")).toBe("OLD_2560");
      expect(fundOf(ws, "buy", "2022-01-01")).toBe("NEW_2563");
      expect(fundOf(ws, "buy", "2023-04-25")).toBe("THIRD_2566");
      expect(fundOf(ws, "snapshot", "2023-04-25")).toBe("NEW_2563");
    });
  });

  describe("undecidable", () => {
    const overlap = () =>
      fundWindows([
        ev({ projId: "A_2559", initDate: "2016-10-13" }),
        ev({
          projId: "B_2559",
          initDate: "2016-10-19",
          regisDate: "2016-09-28",
          cancelDate: "2018-05-03",
        }),
      ]);

    it("two funds open together beyond the offering fortnight: flagged, read as the latest", () => {
      const r = one(overlap(), { kind: "buy", tradeDate: "2017-01-01", units: 1 });
      expect(r).toMatchObject({ by: "default", flag: "needs_pick" });
      expect(fundByDate(overlap(), "buy", "2017-01-01").undecidable).toBe(true);
    });

    it("no dates at all and no single live fund", () => {
      const ws = fundWindows([ev({ projId: "X" }), ev({ projId: "Y" })]);
      expect(one(ws, { kind: "buy", tradeDate: "2020-01-01" }).flag).toBe("needs_pick");
    });

    it("no dates at all but one live fund: the live one", () => {
      const ws = fundWindows([ev({ projId: "X" }), ev({ projId: "Y", live: true })]);
      expect(one(ws, { kind: "buy", tradeDate: "2020-01-01" })).toMatchObject({
        fund: { projId: "Y" },
        flag: null,
      });
    });

    it("a fund sold only as named classes is never meant by the code", () => {
      const ws = fundWindows([OLD, { ...NEW, holdable: false }]);
      expect(fundOf(ws, "buy", "2024-01-01")).toBe("OLD_2560");
    });
  });

  describe("picks", () => {
    it("a pick the dates support is followed", () => {
      expect(
        one(pair(), { kind: "snapshot", tradeDate: "2020-06-25", fundProjId: "NEW_2563" }),
      ).toMatchObject({ fund: { projId: "NEW_2563" }, by: "pick", flag: null });
    });

    it("a pick settles an undecidable row", () => {
      const ws = fundWindows([
        ev({ projId: "A_2559", initDate: "2016-10-13" }),
        ev({
          projId: "B_2559",
          initDate: "2016-10-19",
          regisDate: "2016-09-28",
          cancelDate: "2018-05-03",
        }),
      ]);
      expect(one(ws, { kind: "buy", tradeDate: "2017-01-01", fundProjId: "A_2559" })).toMatchObject(
        { fund: { projId: "A_2559" }, flag: null },
      );
    });

    it("a pick corrected data contradicts: the date rule, flagged", () => {
      expect(
        one(pair(), { kind: "buy", tradeDate: "2024-01-01", fundProjId: "OLD_2560" }),
      ).toMatchObject({ fund: { projId: "NEW_2563" }, by: "date", flag: "pick_contradicted" });
    });

    it("a payout may pick the closed fund it was paid from", () => {
      const out = resolveFunds(pair(), [
        { kind: "buy", tradeDate: "2018-01-01", units: 10 },
        { kind: "dividend", tradeDate: "2020-08-01", fundProjId: "OLD_2560" },
      ]);
      expect(out[1]).toMatchObject({ by: "pick", flag: null });
    });

    it("the write check refuses a fund that wasn't open on the date", () => {
      const ws = pair();
      expect(pickPossible(ws, "OLD_2560", { kind: "buy", tradeDate: "2024-01-01" })).toBe(false);
      expect(pickPossible(ws, "OLD_2560", { kind: "buy", tradeDate: "2019-01-01" })).toBe(true);
      expect(pickPossible(ws, "OLD_2560", { kind: "sell", tradeDate: "2024-01-01" }, true)).toBe(
        true,
      );
      expect(pickPossible(ws, "ELSEWHERE", { kind: "buy", tradeDate: "2019-01-01" })).toBe(false);
    });
  });
});
