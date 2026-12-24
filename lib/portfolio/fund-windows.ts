// Which fund a ledger row under a code means, when more than one fund has carried the
// code (ADR 0007). Pure (client-safe): the fold, the write checks and the Record
// sheet's preview decide with the same rule.
//
// Each fund gets a window, from its start minus an offering fortnight to its end
// (inclusive). The catalog's dates are often missing or copied from the fund before,
// so each end is filled from the first evidence that holds: the SEC's dates, then the
// fund's own NAV history, then the registration year in its `proj_id`, then the
// neighbouring fund's dates.

import { unitDust } from "./lots";

/** The `until` of a fund still running. */
export const FOREVER = "9999-12-31";

/** A new fund takes subscriptions before its inception, and a fixed-term fund's
 * successor sells while the old term is still running. */
export const OFFERING_DAYS = 14;

/** What the catalog and the NAV cache say about one fund under a code. */
export interface FundEvidence {
  projId: string;
  className: string;
  /** Status "active" in the catalog. */
  live: boolean;
  /** Can be held under the code itself: false for a fund sold only as named classes,
   * whose class under the code is unknown. */
  holdable: boolean;
  initDate: string | null;
  regisDate: string | null;
  cancelDate: string | null;
  /** First and last day priced under a key only this fund carries; null when none. */
  ownNav: { first: string; last: string } | null;
  /** It carries another code now: only the code log says it carried this one (a
   * rename). Its window for this code ends when the next fund under the code starts. */
  leftCode?: boolean;
}

/** Still running under this code: live, and not renamed away from it. */
const carriesNow = (f: FundEvidence) => f.live && !f.leftCode;

export type StartEvidence = "sec" | "registration" | "nav" | "proj_year" | "none";
export type EndEvidence = "sec" | "nav" | "next_start" | "open";

export interface DatedFund extends FundEvidence {
  /** The day it began, as filled from the evidence; null when nothing says. */
  start: string | null;
  /** The last day it can have been held; null while it is open. */
  end: string | null;
  /** `start` minus the offering fortnight; "" when there is no start. */
  from: string;
  /** `end`, or {@link FOREVER}. */
  until: string;
  startBy: StartEvidence;
  endBy: EndEvidence;
}

const isDay = (d: string | null | undefined): d is string => !!d && /^\d{4}-\d{2}-\d{2}/.test(d);
const day = (d: string | null | undefined): string | null => (isDay(d) ? d.slice(0, 10) : null);

export function addDays(date: string, n: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
}

/** January 1 of the year in a `proj_id` (`M0151_2569` → 2026-01-01): the SEC numbers
 * registrations by Thai year. Null when the id carries no plausible year. */
export function projIdYearStart(projId: string): string | null {
  const m = /_(\d{4})$/.exec(projId);
  if (!m) return null;
  const year = Number(m[1]) - 543;
  return year > 1980 && year < 2100 ? `${year}-01-01` : null;
}

const earliest = (...days: (string | null)[]) =>
  days.filter((d): d is string => !!d).sort()[0] ?? null;
const latest = (...days: (string | null)[]) =>
  days
    .filter((d): d is string => !!d)
    .sort()
    .at(-1) ?? null;

/**
 * Each fund's window, ordered by start (undated funds last). Order of evidence for a
 * start: SEC dates (the earlier of inception and registration), set aside when before
 * the `proj_id` year, or, for a live fund, no later than the start of a fund already
 * ended under the code (a copied inception: its registration is used if plausible); a
 * first own priced day earlier than that wins; then the first own priced day; then the
 * `proj_id` year, no earlier than the day after the previous fund's end. For an end:
 * the SEC cancel date (it wins over a later priced day: prices kept under a shared
 * code can run on with the next fund's); then the last own priced day; then the day
 * before the next fund's start; else open.
 */
export function fundWindows(funds: readonly FundEvidence[]): DatedFund[] {
  const endedStarts = funds
    .filter((f) => !f.live)
    .map((f) => earliest(day(f.initDate), day(f.regisDate)))
    .filter((d): d is string => !!d);

  const started = funds.map((f) => {
    const year = projIdYearStart(f.projId);
    const plausible = (d: string | null) => (d && (!year || d >= year) ? d : null);
    const init = day(f.initDate);
    const regis = day(f.regisDate);
    let start: string | null = earliest(init, regis);
    let startBy: StartEvidence = "sec";
    const copied = f.live && start !== null && endedStarts.some((c) => (start as string) <= c);
    if (copied) {
      start = latest(init, regis);
      startBy = "registration";
      if (start && endedStarts.some((c) => (start as string) <= c)) start = null;
    }
    start = plausible(start);
    const nav = f.ownNav;
    if (nav && (!start || nav.first < start)) {
      start = nav.first;
      startBy = "nav";
    }
    if (!start) startBy = "none";
    return { f, year, start, startBy: startBy as StartEvidence };
  });
  // A fund nothing dates sorts by its end: a closed fund before the live one.
  const order = (s: (typeof started)[number]) =>
    s.start ?? s.year ?? (s.f.live ? "9999" : (day(s.f.cancelDate) ?? "9998"));
  started.sort((a, b) => order(a).localeCompare(order(b)) || a.f.projId.localeCompare(b.f.projId));

  // Starts the SEC and the prices can't give: the registration year, after the
  // previous fund's end.
  for (let i = 0; i < started.length; i++) {
    const s = started[i];
    if (s.start) continue;
    const prevCancel = i > 0 ? day(started[i - 1].f.cancelDate) : null;
    const fill = latest(s.year, prevCancel ? addDays(prevCancel, 1) : null);
    if (fill) {
      s.start = fill;
      s.startBy = "proj_year";
    }
  }

  return started.map((s, i) => {
    const { f, start, startBy } = s;
    let end: string | null = null;
    let endBy: EndEvidence = "open";
    if (f.leftCode) {
      // Renamed away while live: no cancel date, and its own prices run on under its
      // new code, so only the fund that took this code over says when it ended here.
      const next = started[i + 1]?.start ?? null;
      if (next && (!start || next > start)) {
        end = addDays(next, -1);
        endBy = "next_start";
      }
    } else if (!f.live) {
      const cancel = day(f.cancelDate);
      const next = started[i + 1]?.start ?? null;
      if (cancel && (!start || cancel >= start)) {
        end = cancel;
        endBy = "sec";
      } else if (f.ownNav && (!start || f.ownNav.last >= start)) {
        end = f.ownNav.last;
        endBy = "nav";
      } else if (next && (!start || next > start)) {
        end = addDays(next, -1);
        endBy = "next_start";
      }
    }
    return {
      ...f,
      start,
      end,
      from: start ? addDays(start, -OFFERING_DAYS) : "",
      until: end ?? FOREVER,
      startBy,
      endBy,
    };
  });
}

/** `date` is in `f`'s window. */
export function covers(f: Pick<DatedFund, "from" | "until">, date: string): boolean {
  return f.from <= date && date <= f.until;
}

/** Ledger kinds that subscribe to a fund: on an offering overlap they go to the newer one. */
export const SUBSCRIPTION_KINDS: ReadonlySet<string> = new Set(["buy", "opening"]);

/** Ledger kinds that act on a position already held: its fund is the position's. */
export const POSITION_KINDS: ReadonlySet<string> = new Set([
  "sell",
  "dividend",
  "fee",
  "split",
  "reinvest",
]);

/** Kinds a pick can tie to a position its fund holds, even outside the fund's window:
 * those that act on a position, and a Balance stated as a fund, which reports that
 * fund's position (editing a closed fund's holding writes one today). */
export const PICKED_POSITION_KINDS: ReadonlySet<string> = new Set([...POSITION_KINDS, "snapshot"]);

/** Ledger kinds that add or assert units. */
export const UNIT_ADDING_KINDS: ReadonlySet<string> = new Set([
  "buy",
  "reinvest",
  "opening",
  "snapshot",
]);

/** Why a row reads as its fund. */
export type ResolvedBy = "pick" | "position" | "date" | "default";

/** A row the operator should settle: no evidence decides it, or their pick no longer
 * fits the data. */
export type FundFlag = "needs_pick" | "pick_contradicted";

/** What the ledger list says about a row under a code more than one fund has carried:
 * the fund it reads as (none after the last fund closed), why, and any flag. */
export interface RowFund {
  projId: string | null;
  className: string | null;
  name: string | null;
  live: boolean | null;
  by: ResolvedBy | null;
  flag: FundFlag | null;
}

export interface FundRow {
  kind: string;
  tradeDate: string;
  units?: number | null;
  fundProjId?: string | null;
  fundClassName?: string | null;
}

export interface ResolvedFund {
  fund: DatedFund | null;
  by: ResolvedBy;
  flag: FundFlag | null;
}

/** The two windows overlap only in the newer fund's offering fortnight, or on the day
 * the older closes and the newer opens. */
const handsOver = (older: DatedFund, newer: DatedFund) =>
  !!older.end && !!newer.start && older.end <= newer.start;

const byStart = (a: DatedFund, b: DatedFund) =>
  (a.start ?? "9999").localeCompare(b.start ?? "9999") || a.projId.localeCompare(b.projId);

/** The fund an undecided row reads as: the live one, else the latest to start. */
export function defaultFund(windows: readonly DatedFund[]): DatedFund | null {
  const holdable = windows.filter((w) => w.holdable);
  const live = holdable.filter(carriesNow);
  if (live.length === 1) return live[0];
  return [...(live.length ? live : holdable)].sort(byStart).at(-1) ?? null;
}

/**
 * The fund one row means by its date and kind alone ({@link resolveFunds} without
 * picks or positions). `undecidable` when two funds were open on the day beyond the
 * offering fortnight and the handover day, or nothing dates them and the code has not
 * exactly one live fund.
 */
export function fundByDate(
  windows: readonly DatedFund[],
  kind: string,
  date: string,
): { fund: DatedFund | null; undecidable: boolean } {
  const holdable = windows.filter((w) => w.holdable).sort(byStart);
  if (holdable.length === 0) return { fund: null, undecidable: false };
  if (holdable.length === 1) return { fund: holdable[0], undecidable: false };
  const subscribes = SUBSCRIPTION_KINDS.has(kind);
  const open = holdable.filter((w) => covers(w, date));
  // The one fund open on the day decides it, even when only its end is known.
  if (open.length === 1) return { fund: open[0], undecidable: false };
  if (open.some((w) => !w.start)) {
    const live = holdable.filter(carriesNow);
    return live.length === 1
      ? { fund: live[0], undecidable: false }
      : { fund: defaultFund(holdable), undecidable: true };
  }
  if (open.length > 1) {
    const newer = open.at(-1) as DatedFund;
    const older = open.at(-2) as DatedFund;
    const benign = open.slice(1).every((w, i) => handsOver(open[i], w));
    if (!benign) return { fund: defaultFund(holdable), undecidable: true };
    return { fund: subscribes ? newer : older, undecidable: false };
  }
  const first = holdable[0];
  const last = holdable.at(-1) as DatedFund;
  if (date < first.from) return { fund: first, undecidable: false };
  if (date > last.until) return { fund: last.end ? null : last, undecidable: false };
  const prev = [...holdable].reverse().find((w) => w.until < date) ?? null;
  const next = holdable.find((w) => w.from > date) ?? null;
  return { fund: (subscribes ? next : prev) ?? next ?? prev, undecidable: false };
}

/**
 * Every row's fund, in fold order (rows of one portfolio under one code, sorted by
 * date). A pick the windows support wins: its fund was open on the row's date, or, for
 * a row that acts on a position, holds one then. A row that acts on a position goes to
 * the one fund holding a position. Otherwise the date decides ({@link fundByDate}).
 * A pick the data contradicts is kept by the caller but not followed: the row is
 * flagged. A position is held from a row that adds units until known units sell it
 * out; a row whose units are still to be derived counts as holding.
 */
export function resolveFunds(
  windows: readonly DatedFund[],
  rows: readonly FundRow[],
): ResolvedFund[] {
  const units = new Map<string, number>();
  const peaks = new Map<string, number>();
  const pending = new Set<string>();
  const holds = (projId: string) =>
    pending.has(projId) || (units.get(projId) ?? 0) > unitDust(peaks.get(projId) ?? 0);
  const findPick = (r: FundRow) =>
    r.fundProjId
      ? windows.find(
          (w) => w.projId === r.fundProjId && (!r.fundClassName || w.className === r.fundClassName),
        )
      : undefined;

  return rows.map((r) => {
    let out: ResolvedFund | null = null;
    let flag: FundFlag | null = null;
    if (r.fundProjId) {
      const picked = findPick(r);
      const fits =
        picked &&
        (covers(picked, r.tradeDate) ||
          (PICKED_POSITION_KINDS.has(r.kind) && holds(picked.projId)));
      if (picked && fits) out = { fund: picked, by: "pick", flag: null };
      else flag = "pick_contradicted";
    }
    if (!out && POSITION_KINDS.has(r.kind)) {
      const holding = windows.filter((w) => holds(w.projId));
      if (holding.length === 1) out = { fund: holding[0], by: "position", flag };
    }
    if (!out) {
      const { fund, undecidable } = fundByDate(windows, r.kind, r.tradeDate);
      out = undecidable
        ? { fund, by: "default", flag: flag ?? "needs_pick" }
        : { fund, by: "date", flag };
    }
    const id = out.fund?.projId;
    if (id) {
      const given = r.units != null && r.units > 0 ? r.units : null;
      if (r.kind === "snapshot") {
        if (given == null) pending.add(id);
        else {
          pending.delete(id);
          units.set(id, given);
        }
      } else if (UNIT_ADDING_KINDS.has(r.kind)) {
        if (given == null) pending.add(id);
        else units.set(id, (units.get(id) ?? 0) + given);
      } else if (r.kind === "sell" && given != null) {
        units.set(id, (units.get(id) ?? 0) - given);
      }
      const held = units.get(id) ?? 0;
      peaks.set(id, r.kind === "snapshot" ? held : Math.max(peaks.get(id) ?? 0, held));
    }
    return out;
  });
}

/**
 * Whether a pick of `projId` could be meant for a row: a fund under the code whose
 * window holds the row's date. A row that acts on a position, or a stated Balance, is
 * also allowed a fund that holds one then, which only the fold knows, so the write check passes
 * `holdsPosition`.
 */
export function pickPossible(
  windows: readonly DatedFund[],
  projId: string,
  row: Pick<FundRow, "kind" | "tradeDate">,
  holdsPosition = false,
): boolean {
  const w = windows.find((x) => x.projId === projId);
  if (!w) return false;
  return covers(w, row.tradeDate) || (PICKED_POSITION_KINDS.has(row.kind) && holdsPosition);
}
