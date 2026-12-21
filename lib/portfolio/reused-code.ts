// A code more than one fund has carried (a closed fund's code taken by a live one),
// and which of them an entry under it is linked to. Pure (client-safe): the holdings
// rebuild, the write reports and the Record sheet's preview decide with the same rule.

import { fmtDate } from "@/lib/format";
import { type DatedFund, fundByDate, pickPossible, type RowFund } from "./fund-windows";

/** The `until` of a fund still running. */
export const FOREVER = "9999-12-31";

/** Ledger kinds whose date says which fund the units held came from. */
export const UNIT_ADDING_KINDS: ReadonlySet<string> = new Set([
  "buy",
  "reinvest",
  "opening",
  "snapshot",
]);

/** The days a fund can have been held: from `from` up to and including `until` (its
 * cancel date, the day of its last NAV). */
export interface FundWindow {
  /** "" when the SEC publishes no start date: the fund may cover any day. */
  from: string;
  until: string;
  /** A closed fund with both its dates published: certain enough to bind to. */
  datedAndClosed: boolean;
}

/** `date` is in `f`'s window. */
export function covers(f: FundWindow, date: string): boolean {
  return f.from <= date && date <= f.until;
}

/** One fund under a shared code, as the Record sheet shows it. */
export interface CodeFund extends FundWindow {
  projId: string;
  name: string;
  closed: boolean;
  /** The SEC cancel date (ISO day), when published. */
  closedOn: string | null;
  /** The day it began (ISO day), when published. */
  startedOn: string | null;
  /** Can be held under the code itself. False for a live fund sold only as named
   * classes: it is held under one of `classes`. */
  holdable: boolean;
  classes: string[];
}

/** A shared code's funds, for one portfolio. */
export interface CodeFunds {
  ticker: string;
  funds: CodeFund[];
  /** The fund an entry goes to when its dates don't settle it. */
  defaultProjId: string | null;
  /** The fund the portfolio already holds the code as: every entry joins it. */
  heldAs: string | null;
}

/** Why an entry is linked to its fund. */
export type LinkedBy = "holding" | "choice" | "date";

export interface LinkPreview {
  fund: CodeFund;
  by: LinkedBy;
  /** Nothing in the dates tells the code's funds apart (ADR 0007): the entry reads
   * as `fund`, the default, until someone picks. */
  undecidable: boolean;
}

/** A shared code's funds as the fold's rule reads them. */
function windowsOf(code: CodeFunds): DatedFund[] {
  return code.funds.map((f) => ({
    projId: f.projId,
    className: "",
    live: !f.closed,
    holdable: f.holdable,
    initDate: null,
    regisDate: null,
    cancelDate: null,
    ownNav: null,
    start: f.startedOn,
    end: f.closedOn,
    from: f.from,
    until: f.until,
    startBy: "none",
    endBy: "open",
  }));
}

/**
 * Which fund entries under a shared code, dated `dates`, will read as: the operator's
 * `choice` when that fund was open on every date; else the fund the date rule gives
 * (ADR 0007), as a subscription. Mirrors the fold, which decides the real link.
 */
export function previewLink(
  code: CodeFunds,
  dates: readonly string[],
  choice?: string | null,
): LinkPreview | null {
  const windows = windowsOf(code);
  const find = (projId: string | null | undefined) =>
    projId ? code.funds.find((f) => f.projId === projId) : undefined;
  const given = dates.filter(Boolean);
  const chosen = find(choice);
  if (
    chosen?.holdable &&
    given.every((d) => pickPossible(windows, chosen.projId, { kind: "buy", tradeDate: d }))
  )
    return { fund: chosen, by: "choice", undecidable: false };
  const read = given.map((d) => fundByDate(windows, "buy", d));
  const undecidable = read.length === 0 ? false : read.some((r) => r.undecidable);
  const projId = read.at(-1)?.fund?.projId ?? code.defaultProjId;
  const fund = find(projId);
  return fund ? { fund, by: "date", undecidable } : null;
}

/** One fund to choose for a shared code: "Live · since Feb 20, 2026". */
export interface FundOption {
  projId: string;
  label: string;
  /** The class codes to choose between when the fund can't be held under the code
   * itself (choosing one sets the entry's ticker); empty otherwise. */
  classes: string[];
}

/** The amber notice for a shared code, in plain words. */
export interface FundCallout {
  title: string;
  body: string;
}

/** What the Record sheet and the Advisor's holding card show for a shared code. */
export interface FundChoice {
  preview: LinkPreview;
  /** Whether to show the switch: only when nothing in the dates decides the fund. */
  shown: boolean;
  /** One per fund the entry can go to. */
  options: FundOption[];
  /** The option shown as chosen: the fund the entry saves to, or a class-only fund
   * whose class is still to be picked. */
  selected: string;
  /** Holds the switch, with the same title whichever fund is chosen. */
  callout: FundCallout | null;
  /** The one thing to do when only one choice is valid (a stale pick whose date no
   * other fund covers): a single button in place of the switch. `done` once chosen. */
  action?: { label: string; value: string; done: boolean };
}

/** "Closed Sep 30, 2024", or "Open since Jun 22, 2026": funds under one code often
 * share a name, so these say which is which. */
export function fundStatusLabel(
  f: Pick<CodeFund, "closed" | "closedOn"> & { startedOn?: string | null },
): string {
  if (f.closed) return f.closedOn ? `Closed ${fmtDate(f.closedOn)}` : "Closed";
  return f.startedOn ? `Open since ${fmtDate(f.startedOn)}` : "Open now";
}

/**
 * A fund's label in the switch, from its own window (ADR 0007): "Live · since Jun 22,
 * 2026" for an open fund; a closed one by its span, "Mar 2, 2016 – May 3, 2018" or
 * "Mar 9, 2016 – end unknown", marked "Closed · " only beside an open fund.
 */
function fundLabel(f: CodeFund, allClosed: boolean): string {
  if (!f.closed) return f.startedOn ? `Live · since ${fmtDate(f.startedOn)}` : "Live · open now";
  const from = f.startedOn ? fmtDate(f.startedOn) : "start unknown";
  const span = `${from} – ${f.closedOn ? fmtDate(f.closedOn) : "end unknown"}`;
  return allClosed ? span : `Closed · ${span}`;
}

/** The fund named by its switch label: "the fund marked “Live · since Jun 22, 2026”". */
function fundPhrase(f: CodeFund, allClosed: boolean): string {
  return `the fund marked “${fundLabel(f, allClosed)}”`;
}

/** Whether every fund offered is closed, which drops the "Closed · " mark. */
const everyClosed = (funds: readonly CodeFund[]): boolean =>
  funds.length > 0 && funds.every((f) => f.closed);

const NUMBER_WORDS = ["", "One", "Two", "Three", "Four", "Five", "Six"];

/** "K-EXAMPLE was saved to the fund that closed on Sep 30, 2024.": after a save, the
 * fund each code more than one fund has used went to. */
export function savedToLine(l: {
  ticker: string;
  status: "active" | "closed";
  closedOn: string | null;
}): string {
  return l.status === "closed"
    ? `${l.ticker} was saved to the fund that closed${l.closedOn ? ` on ${fmtDate(l.closedOn)}` : ""}.`
    : `${l.ticker} was saved to the fund that's open now.`;
}

/**
 * The switch for entries under a shared code, dated `dates` (those that add units;
 * every entry's `rowDates` when none do), with the operator's `choice` of fund if any.
 * Shown only when the dates leave the fund undecidable (ADR 0007): two funds open
 * beyond the offering fortnight, or undated funds without exactly one live. Any other
 * entry goes where its date says, and the save reports which fund that was.
 */
export function fundChoice(
  code: CodeFunds,
  dates: readonly string[],
  choice?: string | null,
  rowDates: readonly string[] = dates,
): FundChoice | null {
  const given = (dates.length > 0 ? dates : rowDates).filter(Boolean);
  const t = code.ticker;
  const n = code.funds.length;
  const title = `${NUMBER_WORDS[n] ?? n} funds use ${t}`;
  // A live fund sold only as named classes, which the dates point to: the entry is
  // saved under one of its class codes, so ask for the class.
  const anyHeld = windowsOf(code).map((w) => ({ ...w, holdable: true }));
  const classFund = code.funds.find(
    (f) =>
      !f.holdable &&
      f.classes.length > 0 &&
      given.length > 0 &&
      given.every((d) => fundByDate(anyHeld, "buy", d).fund?.projId === f.projId),
  );
  const byDate = previewLink(code, given);
  if (classFund)
    return {
      // Never the class-only fund itself, so the save waits for the class.
      preview: byDate ?? {
        fund: code.funds.find((f) => f.holdable) ?? classFund,
        by: "date",
        undecidable: false,
      },
      shown: true,
      options: [
        { projId: classFund.projId, label: "Live · pick a class", classes: classFund.classes },
      ],
      selected: classFund.projId,
      callout: { title, body: "Pick a class to save this to the fund that's open now." },
    };
  if (!byDate) return null;
  if (!byDate.undecidable)
    return {
      preview: byDate,
      shown: false,
      options: [],
      selected: byDate.fund.projId,
      callout: null,
    };
  const offered = code.funds.filter(
    (f) => (f.holdable || f.classes.length > 0) && given.every((d) => covers(f, d)),
  );
  const allClosed = everyClosed(offered);
  const options: FundOption[] = offered.map((f) => ({
    projId: f.projId,
    label: f.holdable ? fundLabel(f, allClosed) : "Live · pick a class",
    classes: f.holdable ? [] : f.classes,
  }));
  const pick = options.some((o) => o.projId === choice) ? choice : null;
  const preview = previewLink(code, given, pick) ?? byDate;
  const pickingClass = options.find((o) => o.projId === pick && o.classes.length > 0);
  const yourDates = given.length > 1 ? "your dates" : "your date";
  const body = pickingClass
    ? "Pick a class to save this to the fund that's open now."
    : preview.by === "choice"
      ? `You picked ${fundPhrase(preview.fund, allClosed)}.`
      : `Nothing in ${yourDates} tells these funds apart, so this goes to ${fundPhrase(preview.fund, allClosed)} until you pick one.`;
  return {
    preview,
    shown: true,
    options,
    selected: pickingClass?.projId ?? preview.fund.projId,
    callout: { title, body },
  };
}

/**
 * The switch for one saved row under a shared code, in the History editor: shown only
 * for a row the dates can't decide (`needs_pick`) or whose pick the data contradicts.
 * `pick` is the operator's choice in the editor so far: a `proj_id`, "" to leave the
 * row to its date, or undefined for no change yet. Null when the row needs nothing.
 */
export function rowFundChoice(
  code: CodeFunds,
  row: { kind: string; tradeDate: string },
  read: Pick<RowFund, "projId" | "flag">,
  pick?: string,
): FundChoice | null {
  if (!read.flag) return null;
  const windows = windowsOf(code);
  const n = code.funds.length;
  const current = code.funds.find((f) => f.projId === read.projId) ?? null;
  const contradicted = read.flag === "pick_contradicted";
  const offered = code.funds.filter((f) => f.holdable && pickPossible(windows, f.projId, row));
  const allClosed = everyClosed(offered.length > 0 ? offered : code.funds);
  const options: FundOption[] = offered.map((f) => ({
    projId: f.projId,
    label: fundLabel(f, allClosed),
    classes: [],
  }));
  // No fund can be picked for the date: the only way on is the fund its date points
  // to, one button that clears the stale pick.
  const dateOnly = contradicted && options.length === 0;
  if (contradicted && !dateOnly) options.push({ projId: "", label: "By date", classes: [] });
  const selected = pick ?? (contradicted ? "" : (read.projId ?? ""));
  const chosen = pick ? code.funds.find((f) => f.projId === pick) : undefined;
  const counts = current ? fundPhrase(current, allClosed) : "no fund";
  const body = chosen
    ? `You picked ${fundPhrase(chosen, allClosed)}. Save to keep it.`
    : dateOnly
      ? pick === ""
        ? `This entry will count toward ${counts} by its date. Save to keep it.`
        : "The fund picked wasn't open on this date. Use the fund its date points to, or change the date."
      : contradicted
        ? `The fund picked for this entry wasn't open on its date, so it counts toward ${counts} by its date. Pick a fund, or keep it by date.`
        : `Nothing in this entry's date tells these funds apart, so it counts toward ${counts} until you pick one.`;
  // A contradicted row after every fund closed reads as no fund; it still gets the
  // switch, so its pick can be cleared.
  const shownFund = chosen ?? current ?? code.funds[0];
  if (!shownFund) return null;
  const preview: LinkPreview = {
    fund: shownFund,
    by: chosen ? "choice" : "date",
    undecidable: !contradicted,
  };
  return {
    preview,
    shown: true,
    options,
    selected,
    callout: { title: `${NUMBER_WORDS[n] ?? n} funds use ${code.ticker}`, body },
    ...(dateOnly
      ? {
          action: {
            label: `Use ${current ? fundLabel(current, allClosed) : "its date"}`,
            value: "",
            done: pick === "",
          },
        }
      : {}),
  };
}

/** Rows whose fund is still to be picked (ADR 0007): "1 entry needs its fund picked",
 * or "3 entries need their fund picked". */
export function fundPickLine(count: number): string {
  return count === 1 ? "1 entry needs its fund picked" : `${count} entries need their fund picked`;
}
