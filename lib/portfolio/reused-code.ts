// A code more than one fund has carried (a closed fund's code taken by a live one),
// and which of them an entry under it is linked to. Pure (client-safe): the holdings
// rebuild, the write reports and the Record sheet's preview decide with the same rule.

import { fmtDate } from "@/lib/format";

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

/**
 * The closed fund an entry dated `date` belongs to: the only fund under the code that
 * can have been held that day. Null when that is a live fund, or the dates don't
 * settle it (a missing date, or two funds that both cover the day), which leaves the
 * entry to the code's live fund. A closed fund's own cancel date is in its window: its
 * last NAV is that day's.
 */
/** `date` is in `f`'s window. */
export function covers(f: FundWindow, date: string): boolean {
  return f.from <= date && date <= f.until;
}

export function datedClosedFund<T extends FundWindow>(funds: readonly T[], date: string): T | null {
  const possible = funds.filter((f) => covers(f, date));
  return possible.length === 1 && possible[0].datedAndClosed ? possible[0] : null;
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
  /** Another fund some of the entries are dated in, whose trades will be counted
   * with `fund` (a portfolio holds one fund per code). */
  mergedFrom: CodeFund | null;
}

/**
 * Which fund entries under a shared code will be linked to in one portfolio: the
 * fund it already holds the code as; else the operator's `choice`; else the closed
 * fund when every one of `dates` falls in its life only; else the code's default
 * (live) fund. `dates` are those of the entries that add units (a current holding
 * passes its own day); with none, no entry is dated in another fund's time. Mirrors
 * the holdings rebuild, which decides the real link.
 */
export function previewLink(
  code: CodeFunds,
  dates: readonly string[],
  choice?: string | null,
): LinkPreview | null {
  const find = (projId: string | null | undefined) =>
    projId ? code.funds.find((f) => f.projId === projId) : undefined;
  const dated = dates
    .filter(Boolean)
    .map((d) => datedClosedFund(code.funds, d)?.projId ?? code.defaultProjId);
  const mergedInto = (fund: CodeFund) => find(dated.find((id) => id && id !== fund.projId)) ?? null;

  const held = find(code.heldAs);
  if (held) return { fund: held, by: "holding", mergedFrom: mergedInto(held) };
  const chosen = find(choice);
  if (chosen?.holdable) return { fund: chosen, by: "choice", mergedFrom: null };
  const [first] = dated;
  const fund =
    (first && find(first)?.closed && dated.every((id) => id === first) ? find(first) : undefined) ??
    find(code.defaultProjId);
  return fund ? { fund, by: "date", mergedFrom: mergedInto(fund) } : null;
}

/** One fund to choose for a shared code: "Closed · until Feb 20, 2026". */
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
  /** Whether to say anything: false when only the live fund can have been bought on
   * the entries' dates, so there is nothing to choose and no pick applies. */
  shown: boolean;
  /** One per fund the entry can go to; empty when the portfolio already holds the
   * code, since a portfolio holds one fund per code. */
  options: FundOption[];
  /** The option shown as chosen: the fund the entry saves to, or a class-only fund
   * whose class is still to be picked. */
  selected: string;
  /** When the portfolio already holds the code and nothing needs a warning: which
   * holding the entry adds to. */
  heldLine: string | null;
  /** Holds the choice: shown whenever there is one, with the same title whichever
   * fund is chosen; only its sentence changes. */
  callout: FundCallout | null;
}

/** "Closed Sep 30, 2024", or "Open since Jun 22, 2026": funds under one code often
 * share a name, so these say which is which. */
export function fundStatusLabel(
  f: Pick<CodeFund, "closed" | "closedOn"> & { startedOn?: string | null },
): string {
  if (f.closed) return f.closedOn ? `Closed ${fmtDate(f.closedOn)}` : "Closed";
  return f.startedOn ? `Open since ${fmtDate(f.startedOn)}` : "Open now";
}

/** "until Sep 30, 2024" / "since Jun 22, 2026" / "open now". */
function fundSpan(f: CodeFund): string {
  if (f.closed) return f.closedOn ? `until ${fmtDate(f.closedOn)}` : "closed";
  return f.startedOn ? `since ${fmtDate(f.startedOn)}` : "open now";
}

/** "the fund that closed on Sep 30, 2024" / "the fund that's open now". */
function fundPhrase(f: CodeFund): string {
  if (!f.closed) return "the fund that's open now";
  return f.closedOn ? `the fund that closed on ${fmtDate(f.closedOn)}` : "the fund that has closed";
}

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
 * The choice for entries under a shared code, dated `dates` (those that add units),
 * with the operator's `choice` of fund if any: the options, which one is chosen, and
 * the notice that holds them. Decides with {@link previewLink}.
 *
 * Shown only when the closed fund is possible: one of `rowDates` (every entry's date
 * under the code; `dates` when omitted) is on or before a closed fund's cancel date, which
 * takes in the overlap with the live fund's offering period, or there is no date or
 * no cancel date to tell by. Otherwise only the live fund can have been bought, so
 * nothing is shown and the pick is dropped; unless the entry still goes to a closed
 * fund (the portfolio holds it, or the live fund is held only by class), which it
 * always says.
 */
export function fundChoice(
  code: CodeFunds,
  dates: readonly string[],
  choice?: string | null,
  rowDates: readonly string[] = dates,
): FundChoice | null {
  const seen = rowDates.filter(Boolean);
  const choosable = code.funds.filter((f) => f.closed && (f.holdable || f.classes.length > 0));
  const closedPossible = seen.length === 0 || seen.some((d) => choosable.some((f) => d <= f.until));
  if (!closedPossible) {
    const plain = previewLink(code, dates);
    if (!plain) return null;
    if (!plain.fund.closed)
      return {
        preview: plain,
        shown: false,
        options: [],
        selected: plain.fund.projId,
        heldLine: null,
        callout: null,
      };
  }
  // Only a fund that can have been held on every date is offered, or picked, besides
  // the one the entry goes to anyway, so a pick can always be taken back.
  const given = dates.filter(Boolean);
  const unpicked = previewLink(code, dates)?.fund.projId;
  const offered = code.funds.filter(
    (f) =>
      (f.holdable || f.classes.length > 0) &&
      (f.projId === unpicked || given.every((d) => covers(f, d))),
  );
  const pick = offered.some((f) => f.projId === choice) ? choice : null;
  const preview = previewLink(code, dates, pick);
  if (!preview) return null;
  const { fund, by, mergedFrom } = preview;
  const t = code.ticker;
  const n = code.funds.length;
  const title = `${NUMBER_WORDS[n] ?? n} funds use ${t}`;
  const options: FundOption[] =
    by === "holding"
      ? []
      : offered.map((f) => ({
          projId: f.projId,
          label: `${f.closed ? "Closed" : "Live"} · ${f.holdable ? fundSpan(f) : "pick a class"}`,
          classes: f.holdable ? [] : f.classes,
        }));
  const pickingClass = options.find((o) => o.projId === pick && o.classes.length > 0);
  const yourDate = given.length > 1 ? "Your dates are" : "Your date is";
  const liveClassOnly = code.funds.some((f) => !f.closed && !f.holdable && f.classes.length > 0);

  let body: string;
  if (by === "holding") {
    body = !mergedFrom
      ? ""
      : fund.closed
        ? `This portfolio holds ${t} as ${fundPhrase(fund)}, so entries dated after that will be counted with it; to record the fund that's open now, record the payout first or use another portfolio.`
        : `This portfolio holds ${t} as the fund that's open now, so entries dated in the time of ${fundPhrase(mergedFrom)} will be counted with it; to keep them apart, record them in another portfolio.`;
  } else if (pickingClass) {
    body = "Pick a class to save this to the fund that's open now.";
  } else if (mergedFrom) {
    body = `Some of these entries are dated in the time of ${fundPhrase(mergedFrom)}, but a portfolio holds one fund per code, so they will all be counted with ${fundPhrase(fund)}; to keep them apart, record the earlier ones in another portfolio.`;
  } else {
    const byDate = previewLink(code, dates)?.fund;
    const datesInIt =
      given.length > 0 &&
      given.every((d) => datedClosedFund(code.funds, d)?.projId === fund.projId);
    if (by === "choice" && byDate && byDate.projId !== fund.projId)
      body = `You picked ${fundPhrase(fund)}; ${
        given.length === 0
          ? "otherwise"
          : `by ${given.length > 1 ? "their dates" : "its date"} alone`
      } this would go to ${fundPhrase(byDate)}.`;
    else if (fund.closed && datesInIt && fund.closedOn)
      body = `${yourDate} on or before ${fmtDate(fund.closedOn)}, so this goes to the fund that closed then.`;
    else if (fund.closed)
      body = liveClassOnly
        ? `The fund that's open now is held only under its class codes, so this goes to ${fundPhrase(fund)}.`
        : `This goes to ${fundPhrase(fund)}.`;
    else
      body = fund.startedOn
        ? `This goes to the fund that's open now, since ${fmtDate(fund.startedOn)}.`
        : "This goes to the fund that's open now.";
  }

  return {
    preview,
    shown: true,
    options,
    selected: pickingClass?.projId ?? fund.projId,
    heldLine:
      by === "holding" && !body
        ? `Adds to your ${t} holding (${fund.closed ? "closed" : "live"} fund, ${fundSpan(fund)}).`
        : null,
    callout: body ? { title, body } : null,
  };
}
