// Position-anchor integrity for one portfolio's ledger (ADR 0004). Pure: no DB.
//
// A fund's first balance is its Starting balance (`opening`, which carries the
// money put in as a cash flow); every later balance is a Restatement
// (`snapshot`, no cash flow). Edits, deletes and undos made by connected apps
// must not break that shape, or returns lose the starting money:
//   - a restatement with no starting balance (the start was removed),
//   - two starting balances for one fund,
//   - a starting balance dated after one of its restatements.
// `newAnchorProblems` compares a ledger before and after a change and reports
// only problems the change would create, so a ledger that already had one (the
// app's own History lets the user make any of these) doesn't block unrelated
// changes.
import { tickerKey } from "@/lib/market/sources";

export type AnchorProblem = "no_opening" | "two_openings" | "opening_after_snapshot";

export interface AnchorRow {
  ticker: string;
  kind: string;
  tradeDate: string;
}

/** The anchor problems in one portfolio's ledger, per ticker (upper-cased). */
export function anchorProblems(rows: readonly AnchorRow[]): Map<string, Set<AnchorProblem>> {
  const byTicker = new Map<string, { openings: string[]; snapshots: string[] }>();
  for (const r of rows) {
    if (r.kind !== "opening" && r.kind !== "snapshot") continue;
    const key = tickerKey(r.ticker);
    const entry = byTicker.get(key) ?? { openings: [], snapshots: [] };
    (r.kind === "opening" ? entry.openings : entry.snapshots).push(r.tradeDate);
    byTicker.set(key, entry);
  }
  const out = new Map<string, Set<AnchorProblem>>();
  for (const [key, { openings, snapshots }] of byTicker) {
    const problems = new Set<AnchorProblem>();
    if (openings.length === 0 && snapshots.length > 0) problems.add("no_opening");
    if (openings.length > 1) problems.add("two_openings");
    if (openings.length > 0 && snapshots.length > 0) {
      const firstSnapshot = snapshots.reduce((a, b) => (a < b ? a : b));
      if (openings.some((d) => d > firstSnapshot)) problems.add("opening_after_snapshot");
    }
    if (problems.size > 0) out.set(key, problems);
  }
  return out;
}

/** Problems present in `after` that `before` didn't have, as [ticker, problem] pairs. */
export function newAnchorProblems(
  before: readonly AnchorRow[],
  after: readonly AnchorRow[],
): { ticker: string; problem: AnchorProblem }[] {
  const was = anchorProblems(before);
  const out: { ticker: string; problem: AnchorProblem }[] = [];
  for (const [ticker, problems] of anchorProblems(after)) {
    for (const problem of problems) {
      if (!was.get(ticker)?.has(problem)) out.push({ ticker, problem });
    }
  }
  return out;
}

const PROBLEM_TEXT: Record<AnchorProblem, (ticker: string) => string> = {
  no_opening: (t) =>
    `it would leave a later balance for ${t} with no starting balance, so returns would lose the money first put in`,
  two_openings: (t) => `${t} would have two starting balances`,
  opening_after_snapshot: (t) =>
    `${t}'s starting balance would be dated after one of its later balances`,
};

/** One sentence describing why a change was refused. */
export function describeAnchorProblems(
  problems: readonly { ticker: string; problem: AnchorProblem }[],
): string {
  return problems.map((p) => PROBLEM_TEXT[p.problem](p.ticker)).join("; ");
}
