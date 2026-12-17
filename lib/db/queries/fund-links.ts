import "server-only";
// Which fund a write under a shared code (one more than one fund has carried) linked
// to, and the operator's pick of fund for one. The holdings rebuild decides the link
// (by trade dates, or the pick); this checks a pick before the write and reports the
// outcome after it, so every write path can say which fund it used.

import { eq, inArray } from "drizzle-orm";
import { fmtDate } from "@/lib/format";
import { tickerKey } from "@/lib/market/sources";
import {
  type CodeFund,
  type CodeFunds,
  covers,
  fundStatusLabel,
  type LinkedBy,
  previewLink,
  UNIT_ADDING_KINDS,
} from "@/lib/portfolio/reused-code";
import { getDb, getMarketDb } from "../context";
import { fundCatalog, holdings } from "../schema";
import { type CatalogSymbol, listFundsUnderCode, resolveFundToBind, sharedCodes } from "./funds";
import { listShareClassesByProj } from "./share-classes";

/** A pick of fund that can't be recorded; the message says why, in plain words. */
export class FundChoiceError extends Error {}

/** A fund named in a {@link FundLink}. */
export interface LinkedFund {
  projId: string;
  fund: string;
  status: "active" | "closed";
}

/** The fund a write under a shared code linked to, and why. */
export interface FundLink extends LinkedFund {
  ticker: string;
  closedOn: string | null;
  startedOn: string | null;
  by: LinkedBy;
  /** The live fund's class codes, when it can't be held under this code. */
  liveClasses?: string[];
  /** Another fund some of the rows are dated in, counted with this one. */
  mergedFrom?: LinkedFund;
  /** The code's other funds, for a pick next time. */
  otherFunds: LinkedFund[];
}

/** A row as far as linking cares. */
export interface LinkRow {
  ticker: string;
  tradeDate: string;
  kind: string;
  fundProjId?: string | null;
  units?: number | null;
  amount?: number | null;
  value?: number | null;
}

/** A row whose units come from its baht figure and that day's NAV. */
const unitsFromNav = (r: Partial<LinkRow>) =>
  !!r.kind &&
  UNIT_ADDING_KINDS.has(r.kind) &&
  !(Math.abs(r.units ?? 0) > 0) &&
  (Math.abs(r.amount ?? 0) > 0 || Math.abs(r.value ?? 0) > 0);

function fundNames(projIds: string[]): Map<string, string> {
  if (projIds.length === 0) return new Map();
  return new Map(
    getMarketDb()
      .select({
        projId: fundCatalog.projId,
        englishName: fundCatalog.englishName,
        thaiName: fundCatalog.thaiName,
        abbr: fundCatalog.abbrName,
      })
      .from(fundCatalog)
      .where(inArray(fundCatalog.projId, projIds))
      .all()
      .map((f) => [f.projId, f.englishName ?? f.thaiName ?? f.abbr ?? f.projId]),
  );
}

/** The fund each of these codes (as {@link tickerKey}s) is held as in `bucketId`. */
function heldAs(bucketId: string, keys: ReadonlySet<string>): Map<string, string | null> {
  const out = new Map<string, string | null>();
  if (keys.size === 0) return out;
  for (const h of getDb()
    .select({ ticker: holdings.ticker, projId: holdings.catalogProjId })
    .from(holdings)
    .where(eq(holdings.bucketId, bucketId))
    .all()) {
    const k = tickerKey(h.ticker);
    if (keys.has(k)) out.set(k, h.projId);
  }
  return out;
}

function codeFundsOf(ticker: string, held: string | null): CodeFunds {
  const under = listFundsUnderCode(ticker);
  const names = fundNames(under.map((f) => f.symbol.projId));
  const funds: CodeFund[] = under.map((f) => ({
    projId: f.symbol.projId,
    name: names.get(f.symbol.projId) ?? f.symbol.projId,
    closed: f.closed,
    closedOn: f.closedOn,
    startedOn: f.startedOn,
    from: f.from,
    until: f.until,
    datedAndClosed: f.datedAndClosed,
    holdable: f.holdable,
    classes: f.holdable ? [] : listShareClassesByProj(f.symbol.projId).map((c) => c.ticker),
  }));
  return {
    ticker,
    funds,
    defaultProjId: resolveFundToBind(ticker)?.projId ?? null,
    heldAs: held && funds.some((f) => f.projId === held) ? held : null,
  };
}

/**
 * The funds under each of `tickers` that more than one fund has carried, with the
 * fund `bucketId` already holds the code as. Codes only one fund has carried are left
 * out: nothing to choose between.
 */
export function codeFunds(bucketId: string | null, tickers: readonly string[]): CodeFunds[] {
  const first = new Map<string, string>();
  for (const t of tickers) {
    const k = tickerKey(t);
    if (k && !first.has(k)) first.set(k, t.trim());
  }
  const shared = sharedCodes([...first.keys()]);
  const held = bucketId ? heldAs(bucketId, shared) : new Map<string, string | null>();
  return [...first]
    .filter(([k]) => shared.has(k))
    .map(([k, ticker]) => codeFundsOf(ticker, held.get(k) ?? null));
}

/**
 * The operator's picks of fund in `rows`, checked, as anchors keyed by
 * {@link tickerKey} for the holdings rebuild. Throws {@link FundChoiceError} for a
 * fund that never carried the code, one held only under class codes, two funds
 * picked for one code, or a fund with no price on the date of a row whose units come
 * from its baht figure. A pick of a fund other than the one the portfolio holds the
 * code as is checked by {@link withFundLinks}, once the write shows whether the
 * holding ended first.
 */
export function fundChoices(
  bucketId: string,
  rows: readonly (Pick<LinkRow, "ticker" | "fundProjId"> & Partial<LinkRow>)[],
): Map<string, CatalogSymbol> {
  const picked = new Map<string, { ticker: string; projId: string }>();
  for (const r of rows) {
    const projId = r.fundProjId?.trim();
    if (!projId) continue;
    const k = tickerKey(r.ticker);
    const prev = picked.get(k);
    if (prev && prev.projId !== projId)
      throw new FundChoiceError(
        `The rows for ${r.ticker.trim()} pick two different funds. A portfolio holds one fund per code, so record each fund in its own portfolio.`,
      );
    picked.set(k, { ticker: r.ticker.trim(), projId });
  }
  const out = new Map<string, CatalogSymbol>();
  if (picked.size === 0) return out;
  const held = heldAs(bucketId, new Set(picked.keys()));
  for (const [k, { ticker, projId }] of picked) {
    const code = codeFundsOf(ticker, held.get(k) ?? null);
    const fund = code.funds.find((f) => f.projId === projId);
    if (!fund || code.funds.length < 2)
      throw new FundChoiceError(`The fund picked for ${ticker} isn't one that has used that code.`);
    if (!fund.holdable)
      throw new FundChoiceError(
        `${fund.name} is held under its class codes (${fund.classes.join(", ")}), not ${ticker}. Record it under one of those.`,
      );
    const unpriced = rows.find(
      (r) =>
        tickerKey(r.ticker) === k && unitsFromNav(r) && !!r.tradeDate && !covers(fund, r.tradeDate),
    );
    if (unpriced?.tradeDate) {
      const when = fund.closed
        ? `closed on ${fund.closedOn ? fmtDate(fund.closedOn) : "an earlier date"}`
        : `opened on ${fund.startedOn ? fmtDate(fund.startedOn) : "a later date"}`;
      throw new FundChoiceError(
        `The fund picked for ${ticker} ${when}, so it has no price on ${fmtDate(unpriced.tradeDate)} to work out the units. Give the units, or pick a fund that was open then.`,
      );
    }
    const sym = listFundsUnderCode(ticker).find((f) => f.symbol.projId === projId)?.symbol;
    if (sym) out.set(k, sym);
  }
  return out;
}

const linked = (f: CodeFund): LinkedFund => ({
  projId: f.projId,
  fund: f.name,
  status: f.closed ? "closed" : "active",
});

/**
 * Run `write` (a ledger write into `bucketId` of `rows`) and report the fund each
 * shared code among them is held as afterwards: by the holding it joined, the pick
 * in `bindTo`, or the trade dates. A code no longer held after the write is left out.
 */
export function withFundLinks<T>(
  bucketId: string,
  rows: readonly LinkRow[],
  bindTo: ReadonlyMap<string, CatalogSymbol> | undefined,
  write: () => T,
): { result: T; linkedTo: FundLink[] } {
  const shared = sharedCodes(rows.map((r) => tickerKey(r.ticker)));
  if (shared.size === 0) return { result: write(), linkedTo: [] };
  const before = heldAs(bucketId, shared);
  // One transaction, so a pick the holding can't take is undone with the write.
  const { result, after } = getDb().transaction(() => {
    const result = write();
    const after = heldAs(bucketId, shared);
    for (const [k, pick] of bindTo ?? []) {
      const was = before.get(k);
      if (!was || was === pick.projId || after.get(k) !== was) continue;
      // The holding kept its fund: it wasn't sold out before the pick's rows.
      const code = codeFundsOf(rows.find((r) => tickerKey(r.ticker) === k)?.ticker ?? k, was);
      const name = (id: string) => code.funds.find((f) => f.projId === id)?.name ?? id;
      throw new FundChoiceError(
        `This portfolio already holds ${code.ticker} as ${name(was)}. A portfolio holds one fund per code, so record ${name(pick.projId)} in another portfolio.`,
      );
    }
    return { result, after };
  });
  const linkedTo: FundLink[] = [];
  for (const k of shared) {
    const anchor = after.get(k);
    const mine = rows.filter((r) => tickerKey(r.ticker) === k);
    if (!anchor || mine.length === 0) continue;
    const code = codeFundsOf(mine[0].ticker.trim(), anchor);
    const fund = code.funds.find((f) => f.projId === anchor);
    if (!fund) continue;
    const by: LinkedBy =
      before.get(k) === anchor ? "holding" : bindTo?.get(k)?.projId === anchor ? "choice" : "date";
    const dates = mine.filter((r) => UNIT_ADDING_KINDS.has(r.kind)).map((r) => r.tradeDate);
    const merged = dates.length > 0 ? previewLink(code, dates)?.mergedFrom : null;
    const liveClasses = fund.closed
      ? code.funds.find((f) => !f.closed && !f.holdable && f.classes.length > 0)?.classes
      : undefined;
    linkedTo.push({
      ticker: code.ticker,
      ...linked(fund),
      closedOn: fund.closedOn,
      startedOn: fund.startedOn,
      by,
      ...(liveClasses ? { liveClasses } : {}),
      ...(merged ? { mergedFrom: linked(merged) } : {}),
      otherFunds: code.funds.filter((f) => f.projId !== fund.projId).map(linked),
    });
  }
  return { result, linkedTo };
}

/** One plain line per link, for a tool's text result. */
export function fundLinkText(links: readonly FundLink[]): string {
  return links
    .map((l) => {
      const why =
        l.by === "date"
          ? "by the trade dates"
          : l.by === "choice"
            ? "as picked"
            : "the fund this portfolio holds it as";
      const parts = [
        `${l.ticker} is linked to ${l.fund} (${fundStatusLabel({ closed: l.status === "closed", closedOn: l.closedOn, startedOn: l.startedOn })}), ${why}.`,
      ];
      if (l.mergedFrom)
        parts.push(`Rows dated in ${l.mergedFrom.fund}'s time were counted with it.`);
      if (l.liveClasses)
        parts.push(`The live fund is held under its class codes: ${l.liveClasses.join(", ")}.`);
      return parts.join(" ");
    })
    .join("\n");
}
