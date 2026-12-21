// A held fund that has closed, and the copy that tells its holder. Pure
// (client-safe): the holdings enrichment derives the closure on the server, and
// the position, holdings-row and fund-detail surfaces word it the same way.

import { fmtDate } from "@/lib/format";
import type { EstimatedPrice } from "./estimated-price";

/** A fund the SEC has closed: liquidated, matured (expired) or canceled. */
export interface FundClosure {
  /** Raw SEC `fund_status`, e.g. "Liquidated" | "Expired" | "Canceled". */
  secStatus: string | null;
  /** The SEC cancellation date (ISO day), else the end its evidence gives (ADR 0007),
   * when either is known. */
  closedOn: string | null;
}

/**
 * The closure of a catalog fund, or null while it is still offered. Keys on the
 * fund's own lifecycle status, never on a code that stopped resolving: a renamed
 * fund resolves to its new code and stays active, so it is never flagged.
 */
export function fundClosure(fund: {
  status: string | null;
  secStatus: string | null;
  cancelDate: string | null;
}): FundClosure | null {
  if (fund.status !== "inactive") return null;
  const { cancelDate } = fund;
  const closedOn =
    cancelDate && /^\d{4}-\d{2}-\d{2}/.test(cancelDate) ? cancelDate.slice(0, 10) : null;
  return { secStatus: fund.secStatus, closedOn };
}

const HOW_CLOSED: Record<string, string> = {
  Liquidated: "liquidated",
  Expired: "matured",
  Canceled: "canceled",
};

const howClosed = (c: FundClosure): string | undefined =>
  c.secStatus ? HOW_CLOSED[c.secStatus] : undefined;

const CLOSED_VERB: Record<string, string> = {
  Liquidated: "Liquidated",
  Expired: "Matured",
  Canceled: "Canceled",
};

/**
 * The closed-fund callout's copy: a title, then when and how it closed and what
 * its value now rests on. `estimate` / `unpriced` describe the holder's value, so
 * the fund-detail view (no holding) leaves them out.
 */
export function closureCallout(input: {
  closure: FundClosure;
  estimate?: EstimatedPrice["basis"] | null;
  /** The code also covers a fund that is still open (a code another fund took). */
  shared?: boolean;
  unpriced?: boolean;
}): { title: string; body: string } {
  const { closure, estimate, shared, unpriced } = input;
  const verb = (closure.secStatus && CLOSED_VERB[closure.secStatus]) || "Closed";
  const when = closure.closedOn
    ? `${verb} on ${fmtDate(closure.closedOn)}.`
    : closure.secStatus === "Expired"
      ? "Its fixed term has ended."
      : verb === "Closed"
        ? ""
        : `${verb}.`;
  const value = estimate
    ? `Its own prices aren't available, so its value is estimated from ${ESTIMATE_FROM[estimate]}.`
    : unpriced
      ? "It has no published price to value it at."
      : "Its last published price is final.";
  return {
    title: shared ? "One of the funds held under this code has closed" : "This fund has closed",
    body: [when, value].filter(Boolean).join(" "),
  };
}

const ESTIMATE_FROM: Record<EstimatedPrice["basis"], string> = {
  recorded_price: "the last price you recorded",
  average_cost: "your average cost",
};

/**
 * What a holder should know about a closed fund or an estimated value, or null
 * when neither applies. The value itself is unchanged; this only asks for review.
 */
export function holdingReviewNote(input: {
  closure?: FundClosure | null;
  estimate?: EstimatedPrice["basis"] | null;
  /** The code also covers a fund that is still open (a code another fund took). */
  shared?: boolean;
  /** No price at all is known, so no value is shown. */
  unpriced?: boolean;
}): string | null {
  const { closure, estimate, shared, unpriced } = input;
  if (!closure) {
    return estimate
      ? `Valued at ${ESTIMATE_FROM[estimate]}, because this fund's own prices aren't available yet.`
      : null;
  }
  const how = howClosed(closure);
  const subject = shared ? "One of the funds held under this code" : "This fund";
  const closed = `${subject} closed${closure.closedOn ? ` on ${fmtDate(closure.closedOn)}` : ""}${
    how ? ` (${how})` : ""
  }.`;
  const value = estimate
    ? `Its value is estimated from ${ESTIMATE_FROM[estimate]}`
    : unpriced
      ? "It has no price to value it at"
      : "Its value stays at the last published price";
  return `${closed} ${value} until you record what happened to it, such as a payout or a switch.`;
}
