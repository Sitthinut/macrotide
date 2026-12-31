// Which dividends a position should have received, set against the ones its ledger holds.
// Pure: no DB, no network.
//
// Shares count at the close before the ex-date: a buy on the ex-date comes too late for
// that dividend, and a sale on it still collects it. Nothing here is written anywhere. A
// dividend the ledger lacks is a suggestion for the user to confirm, and what the market
// data can't know (tax withheld, often the payment date) is left for them to say.

import type { StockSplit, UsDividend } from "@/lib/market/corporate-actions";
import { compareTxns, type LedgerTxn, reduceLots } from "./lots";

/** One ledger row of the position. `units` as folded; `unitsGiven` false when the count
 * was worked out from money and a price instead of stated. */
export interface PositionEvent extends LedgerTxn {
  unitsGiven: boolean;
}

/** A dividend (or reinvested dividend) the ledger already holds. */
export interface RecordedDividend {
  id: number;
  date: string;
  /** What was received, in the security's own currency; null when no rate is known. */
  received: number | null;
  /** The ex-date its note states ({@link exDateNote}), if any. */
  exDate: string | null;
}

export type DividendStatus =
  /** The ledger has it. */
  | "recorded"
  /** The ledger has nothing for it. */
  | "missing"
  /** Something is there, or the share count is in doubt: a person should look. */
  | "unclear"
  /** Declared, but its payment date is still ahead. */
  | "not_paid_yet";

export interface DividendCheck {
  exDate: string;
  paymentDate: string | null;
  /** Per share, all payments of this ex-date together. */
  amountPerShare: number;
  /** The separate payments, when one ex-date carries more than one. */
  payments?: { amountPerShare: number; special: boolean }[];
  shares: number;
  /** The share count rests on units worked out from money and a price. */
  sharesEstimated: boolean;
  /** Before tax. */
  gross: number;
  status: DividendStatus;
  /** A missing one so recent, with no payment date known, that it may not be paid yet. */
  maybeNotPaid?: true;
  /** Ledger rows taken to be this dividend. */
  rowIds: number[];
  /** A split between the shares and the ex-date that the ledger doesn't hold. */
  unrecordedSplit?: StockSplit;
}

const DAY_MS = 86_400_000;
const dayNumber = (iso: string): number => Math.round(Date.parse(`${iso}T00:00:00Z`) / DAY_MS);

/** How a recorded dividend names the one it is, so it is matched exactly from then on. */
export const exDateNote = (exDate: string): string => `Ex-date ${exDate}`;
export function exDateOfNote(note: string | null | undefined): string | null {
  return /\bex-?date:?\s+(\d{4}-\d{2}-\d{2})\b/i.exec(note ?? "")?.[1] ?? null;
}

// A row can sit a little before the ex-date when two sources disagree on the day.
const EARLY_DAYS = 3;
// A SET company pays within about a month of its board or shareholders' approval, which
// for a final dividend can itself come weeks after the ex-date.
const PAID_WITHIN_DAYS = 90;
const USUAL_PAY_DAYS = 30;
// Past this, a dividend with no known payment date has surely been paid.
const SURELY_PAID_DAYS = 60;
// Slack after a stated payment date, for a broker that credits late.
const LATE_DAYS = 20;

// What reaches the account is the gross less tax (10% in Thailand, 15% or 30% in the US),
// give or take rounding and a rate.
const fits = (received: number, gross: number): boolean =>
  received >= gross * 0.6 && received <= gross * 1.05;

const isBalance = (e: PositionEvent): boolean => e.kind === "opening" || e.kind === "snapshot";

// Less than this share of an ex-date's payments together: more tax than Thailand's 10%
// or the 15% usual for US ones explains.
const PART_BELOW = 0.84;

/** The split the ledger lacks between `from` and the ex-date, if any. */
function unrecordedSplit(
  events: readonly PositionEvent[],
  splits: readonly StockSplit[],
  sharesBefore: (date: string) => number,
  exDate: string,
): StockSplit | undefined {
  return splits.find((s) => {
    if (s.exDate >= exDate || sharesBefore(s.exDate) <= 0) return false;
    // A split row near the date holds it; so does a balance stated since.
    return !events.some((e) =>
      e.kind === "split"
        ? Math.abs(dayNumber(e.tradeDate) - dayNumber(s.exDate)) <= 15
        : isBalance(e) && e.tradeDate >= s.exDate && e.tradeDate < exDate,
    );
  });
}

const round = (n: number, places: number): number => {
  const f = 10 ** places;
  return Math.round(n * f) / f;
};

/**
 * Check every declared dividend of one position (one security in one portfolio) up to
 * `today`, newest first. Ex-dates before the first ledger entry, or while no shares were
 * held, are left out: the ledger says nothing was owed.
 */
export function checkDividends(input: {
  events: readonly PositionEvent[];
  dividends: readonly UsDividend[];
  splits: readonly StockSplit[];
  recorded: readonly RecordedDividend[];
  today: string;
}): DividendCheck[] {
  const { splits, today } = input;
  const events = [...input.events].sort(compareTxns);
  const [timeline = []] = reduceLots(events).positionTimeline.values();
  const sharesBefore = (date: string): number =>
    timeline.filter((c) => c.date < date).at(-1)?.units ?? 0;

  const byExDate = new Map<string, UsDividend[]>();
  for (const d of input.dividends) {
    if (!(d.cashAmount > 0) || d.exDate > today) continue;
    byExDate.set(d.exDate, [...(byExDate.get(d.exDate) ?? []), d]);
  }
  const checks: DividendCheck[] = [];
  for (const [exDate, paid] of byExDate) {
    const shares = sharesBefore(exDate);
    if (!(shares > 0) || !Number.isFinite(shares)) continue;
    const amountPerShare = round(
      paid.reduce((s, d) => s + d.cashAmount, 0),
      6,
    );
    const before = events.filter((e) => e.tradeDate < exDate);
    // A balance restates the count, so only what came with or after the last one matters.
    const anchor = before.map(isBalance).lastIndexOf(true);
    const split = unrecordedSplit(events, splits, sharesBefore, exDate);
    checks.push({
      exDate,
      paymentDate: paid.map((d) => d.payableDate).find((d) => d != null) ?? null,
      amountPerShare,
      ...(paid.length > 1
        ? { payments: paid.map((d) => ({ amountPerShare: d.cashAmount, special: d.special })) }
        : {}),
      shares: round(shares, 6),
      sharesEstimated: before.slice(Math.max(anchor, 0)).some((e) => !e.unitsGiven),
      gross: round(shares * amountPerShare, 2),
      status: "missing",
      rowIds: [],
      ...(split ? { unrecordedSplit: split } : {}),
    });
  }

  match(checks, input.recorded);
  for (const c of checks) {
    if (c.status !== "missing") continue;
    if (c.unrecordedSplit) c.status = "unclear";
    else if (c.paymentDate && c.paymentDate > today) c.status = "not_paid_yet";
    else if (!c.paymentDate && dayNumber(today) - dayNumber(c.exDate) < SURELY_PAID_DAYS)
      c.maybeNotPaid = true;
  }
  return checks.sort((a, b) => b.exDate.localeCompare(a.exDate));
}

/** Pair recorded dividends with the checks, setting `status` and `rowIds`. */
function match(checks: DividendCheck[], recorded: readonly RecordedDividend[]): void {
  const left = new Set(recorded);
  const take = (c: DividendCheck, r: RecordedDividend, status: DividendStatus) => {
    c.rowIds.push(r.id);
    c.status = status;
    left.delete(r);
  };

  // A note that names the ex-date settles it, whatever the date or amount.
  for (const r of recorded) {
    const named = r.exDate && checks.find((c) => c.exDate === r.exDate);
    if (named) take(named, r, "recorded");
  }

  const gap = (c: DividendCheck, r: RecordedDividend): number =>
    Math.abs(
      dayNumber(r.date) -
        (c.paymentDate ? dayNumber(c.paymentDate) : dayNumber(c.exDate) + USUAL_PAY_DAYS),
    );
  const inWindow = (c: DividendCheck, r: RecordedDividend): boolean => {
    const day = dayNumber(r.date);
    const last = c.paymentDate
      ? dayNumber(c.paymentDate) + LATE_DAYS
      : dayNumber(c.exDate) + PAID_WITHIN_DAYS;
    return day >= dayNumber(c.exDate) - EARLY_DAYS && day <= last;
  };
  // With a split the ledger lacks, the payment is for the shares after it.
  const agrees = (c: DividendCheck, received: number): boolean =>
    fits(received, c.gross) ||
    (c.unrecordedSplit != null && fits(received, c.gross * c.unrecordedSplit.ratio));
  // A row that is the right size for one of an ex-date's payments, and short of them all,
  // may be that one alone.
  const mayBePart = (c: DividendCheck, received: number): boolean =>
    received < c.gross * PART_BELOW &&
    (c.payments?.some((p) => fits(received, c.shares * p.amountPerShare)) ?? false);
  const pairs = (ok: (c: DividendCheck, r: RecordedDividend) => boolean) =>
    checks
      .filter((c) => c.status !== "recorded")
      .flatMap((c) => [...left].filter((r) => inWindow(c, r) && ok(c, r)).map((r) => ({ c, r })))
      .sort((a, b) => gap(a.c, a.r) - gap(b.c, b.r));

  // One row that is the right size, the closest in time first.
  const whole = (c: DividendCheck, received: number) =>
    agrees(c, received) && !mayBePart(c, received);
  for (const { c, r } of pairs((c, r) => r.received != null && whole(c, r.received)))
    if (left.has(r) && c.status !== "recorded") take(c, r, "recorded");

  // What is left near a dividend may be part of it (two payments of one ex-date booked
  // apart), or it with another amount.
  const parts = new Map<DividendCheck, RecordedDividend[]>();
  for (const { c, r } of pairs(() => true))
    if (left.has(r)) {
      take(c, r, "unclear");
      parts.set(c, [...(parts.get(c) ?? []), r]);
    }
  for (const [c, rows] of parts) {
    const received = rows.map((r) => r.received);
    if (
      received.every((n) => n != null) &&
      whole(
        c,
        received.reduce((s, n) => s + (n ?? 0), 0),
      )
    )
      c.status = "recorded";
  }
}
