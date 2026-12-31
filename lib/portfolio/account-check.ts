// Checking an account against what its broker or bank shows. Pure: no DB, no network.
//
// The comparison is of units and cash balances, never of value: a value moves with
// prices, so two different positions can show the same one. It only reports. Every
// cause it names points at something the user can look up (an order, a ledger row, a
// date), and nothing here changes the ledger.
//
// The rules people may want to tune (how close counts as equal, how long an order can
// take to settle, how long a match stays recent) are the constants below.
// docs/explanation/account-checks.md explains them.
import { addDays } from "./fund-windows";

/**
 * How long a match counts as recent. A month plus a few days: long enough that someone
 * who checks after a monthly buy isn't told their record is old just before the next
 * one, short enough that a missed order or dividend surfaces within one statement.
 */
export const RECENT_MATCH_DAYS = 35;

/** An order this many days old may not be in the broker's figures yet: a fund that
 * invests abroad can take over a week to allot units across a holiday. */
export const SETTLING_DAYS = 10;

/** Units this close are the same holding, shown with fewer decimals... */
const UNITS_TOLERANCE = 0.01;
/** ...as long as the gap is also a tiny part of it, or 0.01 of a coin would pass. */
const UNITS_TOLERANCE_SHARE = 0.001;
/** Cash is equal to the satang or cent, give or take one for rounding. */
const CASH_TOLERANCE = 0.01;
/** A gap this small a share of the position could be a dividend taken as units. */
const DIVIDEND_SHARE = 0.05;
/** Float noise, for figures that should be exactly equal. */
const NOISE = 1e-9;

export type PartKind = "position" | "cash";

/** Whether the record and the broker's figure are the same amount. */
export function sameAmount(kind: PartKind, a: number, b: number): boolean {
  const gap = Math.abs(a - b);
  const size = Math.max(Math.abs(a), Math.abs(b));
  if (gap <= NOISE * Math.max(1, size)) return true;
  if (kind === "cash") return gap <= CASH_TOLERANCE + NOISE;
  return gap <= UNITS_TOLERANCE + NOISE && gap <= size * UNITS_TOLERANCE_SHARE;
}

/** One ledger row, as far as finding a cause needs it. */
export interface CheckRow {
  id: number;
  kind: string;
  tradeDate: string;
  /** Units, or the amount in a cash account's own currency; derived when not stated. */
  units: number | null;
  /** Signed baht: negative for money out. */
  amount: number;
  /** The units were worked out from a baht figure and a price, not stated. */
  estimated: boolean;
}

export type CauseCode =
  | "still_settling"
  | "recorded_later"
  | "recorded_twice"
  | "trade_not_moved_in_cash"
  | "set_aside_account"
  | "split"
  | "estimated_units"
  | "rounding"
  | "other_class"
  | "other_code"
  | "reused_code"
  | "other_portfolio"
  | "fund_closed"
  | "dividend"
  | "missing_in"
  | "missing_out";

/** A possible reason for a difference, and where to look to confirm it. */
export interface Cause {
  cause: CauseCode;
  text: string;
  /** The ledger rows it points at (ids from read_transactions). */
  rows?: number[];
}

const MAX_CAUSES = 4;

const fmt = (n: number, digits = 4) => n.toLocaleString("en-US", { maximumFractionDigits: digits });

/** What a row did to the position's units; null for one that restates or scales it. */
function effectOf(r: CheckRow): number | null {
  if (r.units == null) return null;
  if (r.kind === "buy" || r.kind === "reinvest" || r.kind === "deposit") return r.units;
  if (r.kind === "sell" || r.kind === "withdraw") return -r.units;
  return null;
}

/** The rows whose effects explain `gap`: one of them alone, or all of them together. */
function rowsExplaining(
  rows: readonly CheckRow[],
  gap: number,
  kind: PartKind,
  effect: (r: CheckRow) => number | null = effectOf,
): CheckRow[] | null {
  const moves = rows.flatMap((r) => {
    const e = effect(r);
    return e ? [{ r, e }] : [];
  });
  const one = moves.filter((m) => sameAmount(kind, m.e, gap)).at(-1);
  if (one) return [one.r];
  if (moves.length < 2) return null;
  const total = moves.reduce((s, m) => s + m.e, 0);
  return sameAmount(kind, total, gap) ? moves.map((m) => m.r) : null;
}

const KIND_WORD: Record<string, string> = {
  buy: "buy",
  reinvest: "reinvested dividend",
  sell: "sale",
  dividend: "dividend",
  fee: "fee",
  deposit: "deposit",
  withdraw: "withdrawal",
};

const named = (rows: readonly CheckRow[]) =>
  rows.map((r) => `the ${KIND_WORD[r.kind] ?? r.kind} of ${r.tradeDate} (#${r.id})`).join(", ");

/** Decimals in a figure as given: 12.35 → 2. */
function decimalsOf(n: number): number {
  const [mantissa, exponent] = String(n).split("e");
  return Math.max(0, (mantissa.split(".")[1]?.length ?? 0) - Number(exponent ?? 0));
}

/** Whether `shown` is `exact` rounded or cut to the decimals it is shown with. */
function roundsTo(exact: number, shown: number): boolean {
  if (shown === 0) return false;
  const scale = 10 ** Math.min(decimalsOf(shown), 8);
  const near = (n: number) => Math.abs(n / scale - shown) <= NOISE * Math.max(1, Math.abs(shown));
  return near(Math.round(exact * scale)) || near(Math.trunc(exact * scale));
}

const SPLIT_RATIOS = [2, 3, 4, 5, 8, 10, 15, 20, 25, 50, 100];

export interface GapInput {
  kind: PartKind;
  /** The record on the date, and what the broker or bank shows. */
  record: number;
  shown: number;
  asOf: string;
  /** Every row of the position or account, those after `asOf` included. */
  rows: readonly CheckRow[];
  /** Cash only: its currency. */
  currency?: string;
  /** Cash only: the portfolio's trades, dividends and fees up to `asOf` that came
   * after the account's last balance, which a cash account doesn't follow by itself. */
  trades?: readonly CheckRow[];
  /** Cash only: the portfolio's other accounts, as recorded on the date. */
  otherAccounts?: readonly { name: string; balance: number; reserved: boolean }[];
}

/** What could explain a gap, best evidence first. Suggestions, never a verdict. */
export function causesOf(g: GapInput): Cause[] {
  const { kind, record, shown, asOf, rows } = g;
  const gap = shown - record;
  const size = Math.abs(gap);
  const upTo = rows.filter((r) => r.tradeDate <= asOf);
  const out: Cause[] = [];

  const settling = rowsExplaining(
    upTo.filter((r) => r.tradeDate > addDays(asOf, -SETTLING_DAYS)),
    -gap,
    kind,
  );
  if (settling)
    out.push({
      cause: "still_settling",
      text: `Exactly ${named(settling)}: it may still be settling, so not in the broker's figures yet. Check again once it settles.`,
      rows: settling.map((r) => r.id),
    });

  const later = rowsExplaining(
    rows.filter((r) => r.tradeDate > asOf && r.tradeDate <= addDays(asOf, SETTLING_DAYS)),
    gap,
    kind,
  );
  if (later)
    out.push({
      cause: "recorded_later",
      text: `Exactly ${named(later)}, recorded after ${asOf}: its date may be wrong, or the figures may be from a later day.`,
      rows: later.map((r) => r.id),
    });

  const twice = upTo.flatMap((r, i) => {
    const e = effectOf(r);
    if (!e || !sameAmount(kind, e, -gap)) return [];
    const twin = upTo
      .slice(0, i)
      .find((t) => t.kind === r.kind && t.tradeDate === r.tradeDate && effectOf(t) === e);
    return twin ? [[twin.id, r.id]] : [];
  })[0];
  if (twice)
    out.push({
      cause: "recorded_twice",
      text: `Two entries are the same (#${twice.join(", #")}): one order may be recorded twice.`,
      rows: twice,
    });

  if (kind === "cash") {
    const trades = g.trades ?? [];
    const unmoved =
      (g.currency ?? "THB") === "THB" ? rowsExplaining(trades, gap, "cash", (r) => r.amount) : null;
    if (unmoved)
      out.push({
        cause: "trade_not_moved_in_cash",
        text: `Exactly ${named(unmoved)}: a trade never changes a cash account by itself, so the money ${gap < 0 ? "paid from" : "paid into"} this account may not be recorded.`,
        rows: unmoved.map((r) => r.id),
      });
    const part = (g.otherAccounts ?? []).find((a) => sameAmount("cash", a.balance, gap));
    if (part && gap > 0)
      out.push({
        cause: "set_aside_account",
        text: `Exactly the balance of "${part.name}"${part.reserved ? ", which is reserved" : ""}: if the two are one account at the bank, check them together (alsoCovers).`,
      });
  } else if (record > 0 && shown > 0) {
    const ratio = SPLIT_RATIOS.find(
      (n) =>
        Math.abs(shown / record / n - 1) < UNITS_TOLERANCE_SHARE ||
        Math.abs(record / shown / n - 1) < UNITS_TOLERANCE_SHARE,
    );
    if (ratio)
      out.push({
        cause: "split",
        text:
          gap > 0
            ? `The broker shows ${ratio} times the units: a ${ratio}-for-1 split may not be recorded.`
            : `The broker shows 1/${ratio} of the units: a 1-for-${ratio} reverse split may not be recorded.`,
      });
  }

  if (roundsTo(record, shown))
    out.push({
      cause: "rounding",
      text: `The record rounds to the figure shown (${fmt(record, 8)} → ${fmt(shown, 8)}): the screen may leave out decimals. Look for the full figure.`,
    });

  const estimated = upTo.filter((r) => r.estimated);
  if (estimated.length > 0)
    out.push({
      cause: "estimated_units",
      text: `The record's units are worked out from a baht figure on ${named(estimated.slice(-3))}${estimated.length > 3 ? ` and ${estimated.length - 3} more` : ""}. The order's real unit count may differ: put it on the entry.`,
      rows: estimated.map((r) => r.id),
    });

  if (kind === "position" && gap > 0 && record > 0 && gap <= record * DIVIDEND_SHARE)
    out.push({
      cause: "dividend",
      text: `Small enough to be a dividend taken as units (${fmt(size)}) that isn't recorded.`,
    });

  // The general case, with the date to look from.
  const last = upTo.map((r) => r.tradeDate).sort();
  const since = last.length > 0 ? ` The last entry here is ${last.at(-1)}: look after it.` : "";
  const money = `${fmt(size, 2)}${g.currency ? ` ${g.currency}` : ""}`;
  out.push(
    gap > 0
      ? {
          cause: "missing_in",
          text:
            kind === "cash"
              ? `${money} in that isn't recorded: a deposit, a dividend, interest or sale proceeds.${since}`
              : `A buy or a switch in of ${fmt(size)} units that isn't recorded.${since}`,
        }
      : {
          cause: "missing_out",
          text:
            kind === "cash"
              ? `${money} out that isn't recorded: a withdrawal, a fee or a buy paid from this account.${since}`
              : `A sale or a switch out of ${fmt(size)} units that isn't recorded.${since}`,
        },
  );
  return out.slice(0, MAX_CAUSES - 1).concat(out.length >= MAX_CAUSES ? out.slice(-1) : []);
}

// ─── The result ─────────────────────────────────────────────────────────────

/** One holding or cash account on either side of a check. Units for a holding, the
 * balance in the account's own currency for cash. */
export interface CheckItem {
  kind: PartKind;
  name: string;
  /** Set where more than one fund has used the code: which one this is. */
  fundProjId?: string;
  currency?: string;
  /** Cash accounts compared together as one account at the bank. */
  together?: string[];
  /** The record on the date; null when it holds nothing there. */
  record: number | null;
  /** What the broker or bank shows; null when it isn't on a complete list. */
  shown: number | null;
  /** shown − record. */
  difference?: number;
  causes?: Cause[];
}

export type NotComparedCode =
  | "not_listed"
  | "no_balance"
  | "waiting_for_units"
  | "starts_later"
  | "currency"
  | "which_fund"
  | "held_by_neither";

export interface NotCompared {
  kind: PartKind;
  name: string;
  reason: NotComparedCode;
  why: string;
  rows?: number[];
}

export interface CheckResult {
  portfolio: string;
  portfolioId: string;
  asOf: string;
  complete: boolean;
  matched: CheckItem[];
  differs: CheckItem[];
  missingInRecord: CheckItem[];
  missingAtBroker: CheckItem[];
  notCompared: NotCompared[];
}

export const differencesIn = (r: CheckResult): number =>
  r.differs.length + r.missingInRecord.length + r.missingAtBroker.length;

const amountOf = (i: CheckItem, n: number) =>
  i.kind === "cash" ? `${fmt(n, 2)} ${i.currency ?? "THB"}` : `${fmt(n)} units`;
const nameOf = (i: CheckItem) => (i.together ? i.together.join(" + ") : i.name);
const causeLines = (i: CheckItem) => (i.causes ?? []).map((c) => `    maybe: ${c.text}`);

/** A check in plain text, differences first. */
export function checkText(r: CheckResult): string {
  const gaps = differencesIn(r);
  const n = r.matched.length;
  const head =
    gaps > 0
      ? `"${r.portfolio}" on ${r.asOf}: ${gaps} difference${gaps === 1 ? "" : "s"}, ${n} matched.`
      : n > 0
        ? `"${r.portfolio}" on ${r.asOf}: everything compared matches (${n}).`
        : `"${r.portfolio}" on ${r.asOf}: nothing could be compared.`;
  const lines = [head];
  for (const i of r.differs)
    lines.push(
      `- ${nameOf(i)}: the record has ${amountOf(i, i.record ?? 0)}, the broker or bank shows ${amountOf(i, i.shown ?? 0)} (${(i.difference ?? 0) > 0 ? "+" : "−"}${fmt(Math.abs(i.difference ?? 0), i.kind === "cash" ? 2 : 4)})`,
      ...causeLines(i),
    );
  for (const i of r.missingInRecord)
    lines.push(
      `- ${nameOf(i)}: not in the record, the broker or bank shows ${amountOf(i, i.shown ?? 0)}`,
      ...causeLines(i),
    );
  for (const i of r.missingAtBroker)
    lines.push(
      `- ${nameOf(i)}: the record has ${amountOf(i, i.record ?? 0)}, not on the broker's list`,
      ...causeLines(i),
    );
  if (n > 0)
    lines.push(
      `Matched: ${r.matched.map((i) => `${nameOf(i)} ${amountOf(i, i.shown ?? 0)}`).join("; ")}.`,
    );
  const byWhy = new Map<string, string[]>();
  for (const x of r.notCompared) byWhy.set(x.why, [...(byWhy.get(x.why) ?? []), x.name]);
  for (const [why, names] of byWhy) lines.push(`Not compared: ${names.join(", ")}. ${why}`);
  return lines.join("\n");
}

// ─── When it last matched ───────────────────────────────────────────────────

/** Where the broker's figures came from. */
export const FIGURES_FROM = ["sync", "screenshot", "typed"] as const;
export type FiguresFrom = (typeof FIGURES_FROM)[number];

/**
 * Where one holding or account stands:
 *   - `matched`: matched recently, and nothing has been recorded for it since;
 *   - `moved`: matched, with later entries that haven't been checked;
 *   - `old`: matched more than {@link RECENT_MATCH_DAYS} days ago;
 *   - `never`: never matched;
 *   - `changed`: the entries behind its last check were added to, edited or deleted;
 *   - `differs`: its last check found a difference, still there.
 */
export type PartStatus = "matched" | "moved" | "old" | "never" | "changed" | "differs";

export interface PartCheck {
  kind: PartKind;
  name: string;
  fundProjId?: string;
  status: PartStatus;
  /** The date of the newest figures it matched and still matches, or null. */
  lastMatched: string | null;
  /** When that check ran (UTC), and where its figures came from. */
  checkedAt: string | null;
  figuresFrom: FiguresFrom | null;
  /** Entries dated after `lastMatched`. */
  laterEntries: number;
  /** Its last check's open difference. */
  difference?: { asOf: string; record: number; shown: number };
}

export interface PortfolioCheck {
  portfolio: string;
  portfolioId: string;
  /** `matched` only when every part is; `partly` when some parts never matched. */
  status: PartStatus | "partly";
  /** The oldest of its parts' dates, or null until every part has matched. */
  lastMatched: string | null;
  parts: PartCheck[];
}

/** Status of a part whose newest result is a match that still holds. */
export function matchedStatus(asOf: string, laterEntries: number, today: string): PartStatus {
  if (laterEntries > 0) return "moved";
  return asOf < addDays(today, -RECENT_MATCH_DAYS) ? "old" : "matched";
}

const WORST_FIRST: PartStatus[] = ["differs", "changed", "never", "moved", "old", "matched"];

/** A portfolio's status, from its parts alone. */
export function portfolioCheck(
  portfolio: string,
  portfolioId: string,
  parts: PartCheck[],
): PortfolioCheck {
  const worst = WORST_FIRST.find((s) => parts.some((p) => p.status === s)) ?? "never";
  const dates = parts.map((p) => p.lastMatched);
  return {
    portfolio,
    portfolioId,
    status: worst === "never" && parts.some((p) => p.status !== "never") ? "partly" : worst,
    lastMatched: dates.every((d) => d !== null) ? ([...dates].sort()[0] ?? null) : null,
    parts,
  };
}

const MAX_NAMES = 6;
const some = (names: string[]) =>
  names.length > MAX_NAMES
    ? `${names.slice(0, MAX_NAMES).join(", ")} and ${names.length - MAX_NAMES} more`
    : names.join(", ");

/** When each portfolio last matched its broker or bank, a line each. */
export function accountChecksLine(list: readonly PortfolioCheck[] | undefined): string | null {
  if (!list?.length) return null;
  const lines = list.map((c) => {
    if (c.status === "matched")
      return `- ${c.portfolio}: matched, figures from ${c.lastMatched}${c.parts.length > 1 ? ` or later (all ${c.parts.length})` : ""}.`;
    if (c.status === "never") return `- ${c.portfolio}: never matched.`;
    const named = (s: PartStatus, text: (p: PartCheck) => string) => {
      const parts = c.parts.filter((p) => p.status === s);
      return parts.length > 0 ? some(parts.map(text)) : null;
    };
    const last = (p: PartCheck) => (p.lastMatched ? `, last matched ${p.lastMatched}` : "");
    const groups: [string, string | null][] = [
      [
        "differs from the broker or bank",
        named(
          "differs",
          (p) =>
            `${p.name} (record ${fmt(p.difference?.record ?? 0)}, shown ${fmt(p.difference?.shown ?? 0)} on ${p.difference?.asOf}${last(p)})`,
        ),
      ],
      [
        "entries changed since its last check, so check again",
        named(
          "changed",
          (p) => `${p.name}${p.lastMatched ? ` (last matched ${p.lastMatched})` : ""}`,
        ),
      ],
      [
        "matched, with later entries not checked",
        named("moved", (p) => `${p.name} (${p.lastMatched}, ${p.laterEntries} since)`),
      ],
      [
        `matched more than ${RECENT_MATCH_DAYS} days ago`,
        named("old", (p) => `${p.name} (${p.lastMatched})`),
      ],
      ["never matched", named("never", (p) => p.name)],
      ["matched", named("matched", (p) => `${p.name} (${p.lastMatched})`)],
    ];
    return `- ${c.portfolio}: ${groups
      .filter(([, names]) => names)
      .map(([label, names]) => `${label}: ${names}`)
      .join("; ")}.`;
  });
  return `Last matched with the broker or bank:\n${lines.join("\n")}`;
}
