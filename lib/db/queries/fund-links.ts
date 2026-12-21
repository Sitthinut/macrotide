import "server-only";
// Which fund a write under a shared code (one more than one fund has carried) linked
// to, and the operator's pick of fund for one. The holdings rebuild decides the link
// (by trade dates, or the pick); this checks a pick before the write and reports the
// outcome after it, so every write path can say which fund it used.

import { eq, inArray } from "drizzle-orm";
import { fmtDate } from "@/lib/format";
import { tickerKey } from "@/lib/market/sources";
import {
  PICKED_POSITION_KINDS,
  pickPossible,
  type ResolvedBy,
  type RowFund,
} from "@/lib/portfolio/fund-windows";
import {
  type CodeFund,
  type CodeFunds,
  fundStatusLabel,
  type LinkedBy,
} from "@/lib/portfolio/reused-code";
import { getDb, getMarketDb } from "../context";
import { fundCatalog, holdings } from "../schema";
import { type FundRead, keyByFund } from "./fund-positions";
import {
  type CatalogSymbol,
  type FundUnderCode,
  listFundsUnderCode,
  resolveFundToBind,
  sharedCodes,
} from "./funds";
import { listShareClassesByProj } from "./share-classes";
import { listTransactionsByBucket, type Transaction } from "./transactions";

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
  /** Nothing decided between the code's funds for a row: it reads as this one until
   * someone picks. */
  needsPick?: true;
  /** A row's pick the current data contradicts: it reads as this fund instead. */
  pickContradicted?: true;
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

/** A ledger row as the History list reads it: the position it folds into (its key, as
 * a holding's `positionKey`) and, under a code more than one fund has carried, the
 * fund it reads as. A row that needs a pick, or whose pick is contradicted, also
 * carries its code's funds (`fundCode`), so its switch shows without another request. */
export type LedgerRow = Transaction & { positionKey: string; fund?: RowFund; fundCode?: CodeFunds };

/** Read each row's position and fund (ADR 0007). Pass every row of a portfolio: a row's
 * fund can depend on the rows before it. */
export function withFundReads(rows: readonly Transaction[]): LedgerRow[] {
  const keyed = keyByFund(rows);
  const shared = (ticker: string) => listFundsUnderCode(ticker).length > 1;
  const names = fundNames([
    ...new Set(
      keyed.flatMap((k, i) =>
        k.fundRead?.projId && shared(rows[i].ticker) ? [k.fundRead.projId] : [],
      ),
    ),
  ]);
  const out = keyed.map((k, i) => {
    const r = rows[i];
    const row: LedgerRow = { ...r, positionKey: tickerKey(k.ticker) };
    const read = k.fundRead;
    if (!read || !shared(r.ticker)) return row;
    const f = read.projId
      ? listFundsUnderCode(r.ticker).find((x) => x.projId === read.projId)
      : undefined;
    row.fund = {
      projId: read.projId,
      className: read.className,
      name: read.projId ? (names.get(read.projId) ?? read.projId) : null,
      live: f ? f.live : null,
      by: read.by,
      flag: read.flag,
    };
    return row;
  });
  const flagged = new Map<string, Set<string>>();
  for (const r of out)
    if (r.fund?.flag) flagged.set(r.bucketId, (flagged.get(r.bucketId) ?? new Set()).add(r.ticker));
  for (const [bucketId, tickers] of flagged) {
    const codes = new Map(codeFunds(bucketId, [...tickers]).map((c) => [tickerKey(c.ticker), c]));
    for (const r of out)
      if (r.bucketId === bucketId && r.fund?.flag) r.fundCode = codes.get(tickerKey(r.ticker));
  }
  return out;
}

/** A holding under a code more than one fund has carried, named for the Advisor. */
export interface SharedCodeFund {
  ticker: string;
  fund: string;
  status: "closed" | "live";
  /** A row of it needs a pick of fund, or its pick is contradicted by the data. */
  check: boolean;
}

/** The holdings among `held` whose code more than one fund has carried, each named by
 * its fund (ADR 0007: one holding per fund). */
export function sharedCodeFunds(
  held: readonly {
    ticker: string;
    quoteSource?: string;
    catalogProjId?: string | null;
    fundCheck?: unknown;
  }[],
): SharedCodeFund[] {
  const rows = held.flatMap((h) => {
    if (h.quoteSource !== "thai_mutual_fund" || !h.catalogProjId) return [];
    const funds = listFundsUnderCode(h.ticker);
    const f = funds.length > 1 ? funds.find((x) => x.projId === h.catalogProjId) : undefined;
    return f ? [{ h, f }] : [];
  });
  const names = fundNames([...new Set(rows.map((r) => r.f.projId))]);
  return rows.map(({ h, f }) => ({
    ticker: h.ticker,
    fund: names.get(f.projId) ?? f.projId,
    status: f.live ? "live" : "closed",
    check: !!h.fundCheck,
  }));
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

/** The key a checked pick is stored under: the code's {@link tickerKey} and the fund. */
export const pickKey = (ticker: string, projId: string) => `${tickerKey(ticker)} ${projId.trim()}`;

/**
 * The stated fund a row edit writes (ADR 0007): `undefined` leaves the row's as it is,
 * `null` clears it so the row goes back to the date rule, and a `proj_id` sets it after
 * the same check as at write ({@link fundChoices}). `row` is the row as edited.
 */
export function statedFundEdit(
  row: Pick<LinkRow, "ticker" | "kind" | "tradeDate"> & { bucketId: string; quoteSource: string },
  fundProjId: string | null | undefined,
): { fundProjId: string | null; fundClassName: string | null } | Record<string, never> {
  if (fundProjId === undefined) return {};
  if (fundProjId === null) return { fundProjId: null, fundClassName: null };
  if (row.quoteSource !== "thai_mutual_fund")
    throw new FundChoiceError(`${row.ticker} isn't a Thai fund, so it has no fund to pick.`);
  const picked = fundChoices(row.bucketId, [{ ...row, fundProjId }]).get(
    pickKey(row.ticker, fundProjId),
  );
  return picked ? { fundProjId: picked.projId, fundClassName: picked.className } : {};
}

/** A fund's dates in words, for a refusal. */
function fundDates(f: FundUnderCode): string {
  const from = f.start ? fmtDate(f.start) : null;
  const to = f.end ? fmtDate(f.end) : null;
  if (from && to) return `ran from ${from} to ${to}`;
  if (to) return `closed on ${to}`;
  if (from) return `opened on ${from}`;
  return "has no dates on record";
}

/**
 * The operator's picks of fund in `rows`, checked, keyed by {@link pickKey}. Throws
 * {@link FundChoiceError} for a fund that never carried the code, one held only under
 * class codes, or a pick the current data shows impossible (ADR 0007): the fund's
 * window doesn't hold the row's date, and the row doesn't act on a position the fund
 * could hold then.
 */
export function fundChoices(
  _bucketId: string,
  rows: readonly (Pick<LinkRow, "ticker" | "fundProjId"> & Partial<LinkRow>)[],
): Map<string, CatalogSymbol> {
  const out = new Map<string, CatalogSymbol>();
  for (const r of rows) {
    const projId = r.fundProjId?.trim();
    if (!projId) continue;
    const ticker = r.ticker.trim();
    const under = listFundsUnderCode(ticker);
    const fund = under.find((f) => f.symbol.projId === projId);
    if (!fund || under.length < 2)
      throw new FundChoiceError(`The fund picked for ${ticker} isn't one that has used that code.`);
    const name = fundNames([projId]).get(projId) ?? projId;
    if (!fund.holdable) {
      const classes = listShareClassesByProj(projId).map((c) => c.ticker);
      throw new FundChoiceError(
        `${name} is held under its class codes (${classes.join(", ")}), not ${ticker}. Record it under one of those.`,
      );
    }
    if (r.kind && r.tradeDate) {
      const couldHold =
        PICKED_POSITION_KINDS.has(r.kind) && (!fund.start || fund.start <= r.tradeDate);
      if (!pickPossible(under, projId, { kind: r.kind, tradeDate: r.tradeDate }, couldHold))
        throw new FundChoiceError(
          `${name} ${fundDates(fund)}, so it can't be the fund of ${ticker} on ${fmtDate(r.tradeDate)}. Pick the fund that was open then, or leave the fund unpicked.`,
        );
    }
    out.set(pickKey(ticker, projId), fund.symbol);
  }
  return out;
}

const linked = (f: CodeFund): LinkedFund => ({
  projId: f.projId,
  fund: f.name,
  status: f.closed ? "closed" : "active",
});

const LINKED_BY: Record<ResolvedBy, LinkedBy> = {
  pick: "choice",
  position: "holding",
  date: "date",
  default: "date",
};

/**
 * Run `write` (a ledger write into `bucketId` of `rows`) and report the fund each
 * row under a shared code reads as afterwards (ADR 0007): by its pick, the position
 * it acts on, or its date. One link per fund a code's rows went to; a row nothing
 * decides is reported with `needsPick`. `_picks` is unused: a pick is stored on its row.
 */
export function withFundLinks<T>(
  bucketId: string,
  rows: readonly LinkRow[],
  _picks: ReadonlyMap<string, CatalogSymbol> | undefined,
  write: () => T,
): { result: T; linkedTo: FundLink[] } {
  const shared = sharedCodes(rows.map((r) => tickerKey(r.ticker)));
  if (shared.size === 0) return { result: write(), linkedTo: [] };
  const result = write();
  // The written rows are the latest of the bucket's rows that match them.
  const keyed = keyByFund(listTransactionsByBucket(bucketId)).sort((a, b) => b.id - a.id);
  const used = new Set<number>();
  const reads = new Map<string, { ticker: string; read: FundRead }>();
  for (const r of rows) {
    const k = tickerKey(r.ticker);
    if (!shared.has(k)) continue;
    const hit = keyed.find(
      (t) =>
        !used.has(t.id) &&
        t.fundRead &&
        tickerKey(t.fundRead.recordedTicker) === k &&
        t.tradeDate === r.tradeDate &&
        t.kind === r.kind,
    );
    if (!hit?.fundRead?.projId) continue;
    used.add(hit.id);
    const id = `${k} ${hit.fundRead.projId}`;
    const prev = reads.get(id);
    // A row nothing decided marks the link, whatever decided the others.
    if (!prev || hit.fundRead.flag === "needs_pick")
      reads.set(id, { ticker: r.ticker.trim(), read: hit.fundRead });
  }
  const linkedTo: FundLink[] = [];
  const codes = new Map<string, CodeFunds>();
  for (const { ticker, read } of reads.values()) {
    const k = tickerKey(ticker);
    const code = codes.get(k) ?? codeFundsOf(ticker, null);
    codes.set(k, code);
    const fund = code.funds.find((f) => f.projId === read.projId);
    if (!fund) continue;
    const liveClasses = fund.closed
      ? code.funds.find((f) => !f.closed && !f.holdable && f.classes.length > 0)?.classes
      : undefined;
    linkedTo.push({
      ticker: code.ticker,
      ...linked(fund),
      closedOn: fund.closedOn,
      startedOn: fund.startedOn,
      by: LINKED_BY[read.by ?? "date"],
      ...(read.flag === "needs_pick" ? { needsPick: true } : {}),
      ...(read.flag === "pick_contradicted" ? { pickContradicted: true } : {}),
      ...(liveClasses ? { liveClasses } : {}),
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
      if (l.needsPick)
        parts.push("Nothing in its dates tells the funds apart: pick the fund to be sure.");
      if (l.pickContradicted)
        parts.push("The fund picked doesn't fit the row's date any more, so the date decided.");
      if (l.liveClasses)
        parts.push(`The live fund is held under its class codes: ${l.liveClasses.join(", ")}.`);
      return parts.join(" ");
    })
    .join("\n");
}
