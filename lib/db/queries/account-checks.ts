import "server-only";
// Checking a portfolio against its broker or bank, and remembering when each holding
// and cash account last matched (docs/explanation/account-checks.md). The comparison
// folds the same ledger as every other read, up to the date the figures are from, and
// changes nothing; saving adds rows to `account_checks` and never touches the ledger.
//
// Whether a saved match still holds is worked out on read: a fingerprint of the ledger
// rows behind it, and the units they give, are compared with the ledger as it is now.
// So any way of changing the ledger (the app, a connected app, a sync, an undo) breaks
// a match without having to know that checks exist, and undoing the change restores it.
import { createHash, randomUUID } from "node:crypto";
import { and, eq, inArray } from "drizzle-orm";
import { setTickerOf } from "@/lib/market/set-symbols";
import { parseRetiredClassTicker, tickerKey } from "@/lib/market/sources";
import {
  type CheckItem,
  type CheckResult,
  type CheckRow,
  causesOf,
  type FiguresFrom,
  matchedStatus,
  type NotCompared,
  type PartCheck,
  type PartKind,
  type PortfolioCheck,
  portfolioCheck,
  sameAmount,
} from "@/lib/portfolio/account-check";
import { compareTxns, type LedgerTxn, reduceLots } from "@/lib/portfolio/lots";
import { isAnchorKind, isCashAnchorKind } from "@/lib/portfolio/txn-import";
import { getDb } from "../context";
import { accountChecks } from "../schema";
import { type Bucket, listBuckets } from "./buckets";
import { listEarmarks } from "./earmarks";
import { fundChoices } from "./fund-links";
import { type KeyedTransaction, keyByFund } from "./fund-positions";
import { listFundsUnderCode, resolveFundClass } from "./funds";
import { heldLedgerCodes } from "./holdings";
import { needsUnits, resolveDerivedUnits } from "./resolve-derived-units";
import { ownedBy, ownerId } from "./scope";
import { listTransactionsByBucket, type Transaction } from "./transactions";

export type AccountCheckRow = typeof accountChecks.$inferSelect;

/** A figure that can't be read as given; the message says how to give it. */
export class CheckInputError extends Error {}

export interface HoldingFigure {
  code: string;
  units: number;
  /** The fund meant, where more than one has used the code. */
  fundProjId?: string;
}

export interface CashFigure {
  account: string;
  /** Other cash accounts of the portfolio that are part of the same bank account. */
  alsoCovers?: string[];
  balance: number;
  currency?: string;
}

export interface CheckInput {
  bucket: Bucket;
  /** ISO day the figures are from. */
  asOf: string;
  /** `holdings` lists everything the portfolio holds at its broker or brokers. */
  complete: boolean;
  holdings: readonly HoldingFigure[];
  cash: readonly CashFigure[];
}

// ─── The ledger, per position ───────────────────────────────────────────────

/** One holding or cash account of a portfolio, with every ledger row behind it. */
interface Part {
  /** `tickerKey` of its position. */
  key: string;
  kind: PartKind;
  /** The code or account name people see. */
  name: string;
  currency: string;
  projId: string | null;
  /** In fold order. `raw` is the stored row, `row` the same with derived units. */
  rows: { raw: Transaction; row: KeyedTransaction }[];
  codes: Set<string>;
}

function readParts(bucketId: string): Map<string, Part> {
  const raw = listTransactionsByBucket(bucketId);
  const resolved = resolveDerivedUnits(keyByFund(raw));
  const rows = resolved
    .map((row, i) => ({ row, raw: raw[i] }))
    .sort((a, b) => compareTxns(a.row as LedgerTxn, b.row as LedgerTxn));
  const parts = new Map<string, Part>();
  for (const r of rows) {
    const key = tickerKey(r.row.ticker);
    const part = parts.get(key) ?? {
      key,
      kind: "position" as PartKind,
      name: "",
      currency: "THB",
      projId: null,
      rows: [],
      codes: new Set<string>(),
    };
    // The latest row says what it is called and what it is, as in the projection.
    part.kind = r.raw.quoteSource === "cash" ? "cash" : "position";
    part.name = parseRetiredClassTicker(key) ? r.raw.ticker : r.row.ticker;
    part.currency = r.raw.tradeCurrency;
    part.projId = r.row.fundRead?.projId ?? part.projId;
    part.codes.add(tickerKey(r.raw.ticker));
    part.rows.push(r);
    parts.set(key, part);
  }
  return parts;
}

const upTo = (p: Part, asOf: string) => p.rows.filter((r) => r.raw.tradeDate <= asOf);
const isAnchor = (kind: string) => isAnchorKind(kind) || isCashAnchorKind(kind);

/** Units (or a cash balance in its own currency) at the end of `asOf`. */
function unitsAt(p: Part | undefined, asOf: string): number {
  if (!p) return 0;
  const events = upTo(p, asOf)
    .map((r) => r.row)
    .filter((r) => !(isAnchorKind(r.kind) && r.units == null)) as LedgerTxn[];
  return reduceLots(events).positions[0]?.units ?? 0;
}

const EVER = "9999-12-31";

/** Rows up to `asOf` whose units aren't known yet, and that no later balance overrides. */
function waitingRows(p: Part, asOf: string): number[] {
  const rows = upTo(p, asOf);
  const anchor = rows.map((r) => isAnchor(r.row.kind) && !needsUnits(r.row)).lastIndexOf(true);
  return rows.flatMap((r, i) => (i > anchor && needsUnits(r.row) ? [r.raw.id] : []));
}

/** A fingerprint's cheap part: two that differ here can't be equal. */
const printPrefix = (ids: readonly number[]) => `${Math.min(...ids)}/${ids.length}/`;

/** The facts of the rows up to `asOf`, hashed: every figure and date a balance, cost or
 * return is worked out from. Notes, names and labels are left out, and a cash account's
 * name is one, so renaming the account keeps its match. */
function fingerprint(p: Part | undefined, asOf: string): string {
  const rows = p ? upTo(p, asOf).map((r) => r.raw) : [];
  if (rows.length === 0) return "";
  const facts = [...rows]
    .sort((a, b) => a.id - b.id)
    .map((r) => [
      ...[r.id, r.kind, r.tradeDate, r.quoteSource],
      r.quoteSource === "cash" ? null : tickerKey(r.ticker),
      ...[r.units, r.amount, r.value, r.pricePerUnit, r.fee, r.tradeCurrency, r.fxToThb],
      ...[r.reconcile ?? null, r.fundProjId, r.fundClassName],
    ]);
  const hash = createHash("sha256").update(JSON.stringify(facts)).digest("hex");
  return printPrefix(rows.map((r) => r.id)) + hash;
}

const toCheckRow = ({ raw, row }: Part["rows"][number]): CheckRow => ({
  id: raw.id,
  kind: raw.kind,
  tradeDate: raw.tradeDate,
  units: row.units,
  amount: row.amount,
  estimated:
    (raw.units == null || raw.units === 0) && (row.units ?? 0) > 0 && raw.kind !== "cash_balance",
});

/** Which fund, where more than one has used the code. */
const fundOf = (name: string, projId: string | null) =>
  projId && listFundsUnderCode(name).length > 1 ? { fundProjId: projId } : {};

// ─── Comparing ──────────────────────────────────────────────────────────────

/** The position a figure under `code` speaks of: what a Balance under that code on that
 * date would restate, by the same rule (ADR 0007). */
function positionOf(
  bucketId: string,
  parts: ReadonlyMap<string, Part>,
  f: HoldingFigure,
  asOf: string,
): { key: string; projId: string | null; undecided: boolean } {
  const code = f.code.trim();
  const key = tickerKey(code);
  let found = { key, projId: null as string | null, undecided: false };
  if (listFundsUnderCode(code).length > 0) {
    const pick = f.fundProjId
      ? fundChoices(bucketId, [{ ticker: code, fundProjId: f.fundProjId }])
          .values()
          .next().value
      : undefined;
    const figure = {
      id: -1,
      bucketId,
      ticker: code,
      kind: "snapshot",
      tradeDate: asOf,
      units: f.units,
      quoteSource: "thai_mutual_fund",
      fundProjId: pick?.projId ?? null,
      fundClassName: pick?.className ?? null,
      createdAt: EVER,
    } as Transaction;
    const same = [...parts.values()].flatMap((p) =>
      p.rows.map((r) => r.raw).filter((r) => tickerKey(r.ticker) === key),
    );
    const read = keyByFund([...same, figure]).find((r) => r.id === -1);
    if (read?.fundRead?.flag === "pick_contradicted")
      throw new CheckInputError(
        `The fund picked for ${code} wasn't open on ${asOf}, and this portfolio doesn't hold it then. Check the date or the pick, or leave fundProjId out.`,
      );
    found = {
      key: tickerKey(read?.ticker ?? code),
      projId: read?.fundRead?.projId ?? null,
      undecided: read?.fundRead?.flag === "needs_pick",
    };
  }
  if (parts.has(found.key)) return found;
  // A stock or custom asset held under a code that a fund has carried too.
  const plain = parts.get(key);
  if (plain && !plain.projId) return { key, projId: null, undecided: false };
  // A broker shows a SET stock's plain code (PTT); the ledger holds it as PTT.BK.
  const listed = tickerKey(setTickerOf(code));
  if (parts.has(listed)) return { key: listed, projId: null, undecided: false };
  // A code the portfolio shows for rows recorded under an older one.
  const held = heldLedgerCodes(bucketId).get(key);
  return held ? { ...found, key: tickerKey(held.ticker) } : found;
}

interface Compared {
  item: CheckItem;
  outcome: "matched" | "differs";
  /** The holding, or each cash account of a group; empty for one not in the record. */
  members: Part[];
  key: string;
}

interface Comparison {
  result: CheckResult;
  compared: Compared[];
}

function assertOnce(seen: Map<string, string>, key: string, name: string): void {
  const before = seen.get(key);
  if (before !== undefined)
    throw new CheckInputError(
      before === name
        ? `"${name}" is listed twice. Give it once, with its total.`
        : `"${before}" and "${name}" are the same holding here. Give it once, with its total.`,
    );
  seen.set(key, name);
}

function compare({ bucket, asOf, complete, holdings, cash }: CheckInput): Comparison {
  const parts = readParts(bucket.id);
  const compared: Compared[] = [];
  const result: CheckResult = {
    portfolio: bucket.name,
    portfolioId: bucket.id,
    asOf,
    complete,
    matched: [],
    differs: [],
    missingInRecord: [],
    missingAtBroker: [],
    notCompared: [],
  };
  const skip = (x: NotCompared) => result.notCompared.push(x);
  const add = (
    c: Compared,
    group: "matched" | "differs" | "missingInRecord" | "missingAtBroker",
  ) => {
    result[group].push(c.item);
    compared.push(c);
  };
  /** Why a part can't be compared on the date, or null when it can. */
  const blocked = (p: Part): Omit<NotCompared, "kind" | "name"> | null => {
    const waiting = waitingRows(p, asOf);
    if (waiting.length > 0)
      return {
        reason: "waiting_for_units",
        why: `The record doesn't know the units of every entry yet (#${waiting.join(", #")}): no price has arrived for the date. Put the real unit count on it, or check again later.`,
        rows: waiting,
      };
    const first = p.rows[0]?.raw;
    if (first && first.tradeDate > asOf && isAnchor(first.kind))
      return {
        reason: "starts_later",
        why: `The record starts with a balance after ${asOf}, so it says nothing about that date. Use figures from ${first.tradeDate} or later.`,
      };
    return null;
  };

  // ── Holdings ──
  const seen = new Map<string, string>();
  const unknown: { item: CheckItem; projId: string | null; code: string }[] = [];
  for (const f of holdings) {
    const at = positionOf(bucket.id, parts, f, asOf);
    const name = f.code.trim();
    const p = parts.get(at.key);
    if (p?.kind === "cash")
      throw new CheckInputError(
        `"${name}" is a cash account here. Give its balance under \`cash\`.`,
      );
    if (at.undecided) {
      const under = [...parts.values()].filter(
        (x) => x.codes.has(tickerKey(name)) && unitsAt(x, asOf) > 0,
      );
      if (under.length > 1) {
        for (const u of under) seen.set(u.key, name);
        skip({
          kind: "position",
          name,
          reason: "which_fund",
          why: "More than one fund has used this code, the portfolio holds them both, and the dates can't tell which one the broker means. Ask the user, then pass its fundProjId (read_transactions names the funds).",
        });
        continue;
      }
    }
    assertOnce(seen, at.key, name);
    const stop = p && blocked(p);
    if (p && stop) {
      skip({ kind: "position", name: p.name, ...stop });
      continue;
    }
    const record = unitsAt(p, asOf);
    const item: CheckItem = {
      kind: "position",
      name: p?.name ?? name,
      ...fundOf(p?.name ?? name, p?.projId ?? at.projId),
      record: p && upTo(p, asOf).length > 0 ? record : null,
      shown: f.units,
      difference: f.units - record,
    };
    const c = { item, members: p ? [p] : [], key: at.key };
    if (sameAmount("position", record, f.units)) {
      item.record = record;
      add({ ...c, outcome: "matched" }, "matched");
      continue;
    }
    item.causes = causesOf({
      kind: "position",
      record,
      shown: f.units,
      asOf,
      rows: p?.rows.map(toCheckRow) ?? [],
    });
    if (record > 0) add({ ...c, outcome: "differs" }, "differs");
    else {
      add({ ...c, outcome: "differs" }, "missingInRecord");
      unknown.push({ item, projId: at.projId, code: name });
    }
  }

  const unlisted: { item: CheckItem; part: Part }[] = [];
  const leftOut: Part[] = [];
  for (const p of parts.values()) {
    if (p.kind === "cash" || seen.has(p.key)) continue;
    const record = unitsAt(p, asOf);
    const stop = blocked(p);
    if (complete && stop?.reason === "waiting_for_units") {
      skip({ kind: "position", name: p.name, ...stop });
      continue;
    }
    if (record <= 0) continue;
    leftOut.push(p);
    if (!complete) {
      skip({
        kind: "position",
        name: p.name,
        reason: "not_listed",
        why: "Held in the record, and not in the figures given.",
      });
      continue;
    }
    const item: CheckItem = {
      kind: "position",
      name: p.name,
      ...fundOf(p.name, p.projId),
      record,
      shown: null,
      difference: -record,
      causes: causesOf({
        kind: "position",
        record,
        shown: 0,
        asOf,
        rows: p.rows.map(toCheckRow),
      }),
    };
    if (p.projId && listFundsUnderCode(p.name).some((f) => f.projId === p.projId && !f.live))
      item.causes?.unshift({
        cause: "fund_closed",
        text: "This fund has closed: its payout may not be recorded as a sale.",
      });
    add({ item, outcome: "differs", members: [p], key: p.key }, "missingAtBroker");
    unlisted.push({ item, part: p });
  }
  if (unknown.length > 0) explainUnknown(bucket, asOf, unknown, leftOut, unlisted);

  // ── Cash ──
  const accounts = [...parts.values()].filter((p) => p.kind === "cash");
  const seenCash = new Map<string, string>();
  for (const f of cash) {
    const names = [f.account, ...(f.alsoCovers ?? [])].map((n) => n.trim());
    const members: Part[] = [];
    for (const n of names) {
      const p = accounts.find((a) => a.key === tickerKey(n));
      assertOnce(seenCash, tickerKey(n), n);
      if (p) members.push(p);
      else if (names.length > 1)
        throw new CheckInputError(
          `No cash account is named "${n}" in "${bucket.name}". ${known(accounts)}`,
        );
    }
    if (members.length === 0) {
      const name = names[0];
      if (f.balance === 0)
        skip({
          kind: "cash",
          name,
          reason: "held_by_neither",
          why: `No cash account has this name here. ${known(accounts)}`,
        });
      else
        result.missingInRecord.push({
          kind: "cash",
          name,
          currency: f.currency ?? "THB",
          record: null,
          shown: f.balance,
          difference: f.balance,
          causes: [
            {
              cause: "missing_in",
              text: `No cash account has this name here, so it may be under another name or not recorded yet. ${known(accounts)}`,
            },
          ],
        });
      continue;
    }
    const name = members.map((m) => m.name).join(" + ");
    const currency = members[0].currency;
    if (members.some((m) => m.currency !== currency))
      throw new CheckInputError(
        `${name} are in different currencies, so they can't be one account.`,
      );
    if ((f.currency ?? "THB") !== currency) {
      skip({
        kind: "cash",
        name,
        reason: "currency",
        why: `The account is in ${currency}, and the balance given ${f.currency ? `is in ${f.currency}` : "names no currency"}. Give the balance in ${currency}, with currency "${currency}".`,
      });
      continue;
    }
    const stop = members.flatMap((m) => blocked(m) ?? [])[0];
    if (stop) {
      skip({ kind: "cash", name, ...stop });
      continue;
    }
    const record = members.reduce((s, m) => s + unitsAt(m, asOf), 0);
    const item: CheckItem = {
      kind: "cash",
      name: members[0].name,
      currency,
      ...(members.length > 1 ? { together: members.map((m) => m.name) } : {}),
      record,
      shown: f.balance,
      difference: f.balance - record,
    };
    const c = { item, members, key: members[0].key };
    if (sameAmount("cash", record, f.balance)) {
      add({ ...c, outcome: "matched" }, "matched");
      continue;
    }
    item.causes = causesOf({
      kind: "cash",
      record,
      shown: f.balance,
      asOf,
      currency,
      rows: members.flatMap((m) => m.rows.map(toCheckRow)),
      trades: tradesSinceBalance(parts, members, asOf),
      otherAccounts: otherAccounts(bucket.id, accounts, members, currency, asOf),
    });
    add({ ...c, outcome: "differs" }, "differs");
  }
  for (const a of accounts)
    if (!seenCash.has(a.key) && unitsAt(a, asOf) !== 0)
      skip({
        kind: "cash",
        name: a.name,
        reason: "no_balance",
        why: "No balance was given for it.",
      });
  return { result, compared };
}

const known = (accounts: readonly Part[]) =>
  accounts.length > 0
    ? `Cash accounts here: ${accounts.map((a) => `"${a.name}"`).join(", ")}.`
    : "This portfolio has no cash accounts.";

/** Trades, dividends and fees after the accounts' last balance, up to the date: money
 * that moved without a cash account following it. */
function tradesSinceBalance(
  parts: ReadonlyMap<string, Part>,
  accounts: readonly Part[],
  asOf: string,
): CheckRow[] {
  const since = accounts
    .flatMap((a) => upTo(a, asOf))
    .filter((r) => isCashAnchorKind(r.raw.kind))
    .map((r) => r.raw.tradeDate)
    .sort()
    .at(-1);
  return [...parts.values()]
    .filter((p) => p.kind === "position")
    .flatMap((p) => upTo(p, asOf))
    .filter(
      (r) =>
        (!since || r.raw.tradeDate > since) &&
        ["buy", "sell", "dividend", "fee"].includes(r.raw.kind),
    )
    .map(toCheckRow)
    .sort((a, b) => a.tradeDate.localeCompare(b.tradeDate) || a.id - b.id);
}

function otherAccounts(
  bucketId: string,
  accounts: readonly Part[],
  members: readonly Part[],
  currency: string,
  asOf: string,
) {
  const reserved = new Set(
    listEarmarks().flatMap((e) =>
      e.bucketId === bucketId && e.scope === "account" && e.role === "reserved" && e.ticker
        ? [tickerKey(e.ticker)]
        : [],
    ),
  );
  return accounts
    .filter((a) => !members.includes(a) && a.currency === currency)
    .map((a) => ({
      name: a.name,
      balance: unitsAt(a, asOf),
      reserved: reserved.has(a.key),
    }));
}

/** Add what else could explain a holding the record doesn't have: the same money under
 * another code, or in another portfolio. */
function explainUnknown(
  bucket: Bucket,
  asOf: string,
  unknown: readonly { item: CheckItem; projId: string | null; code: string }[],
  leftOut: readonly Part[],
  unlisted: readonly { item: CheckItem; part: Part }[],
): void {
  const others = listBuckets()
    .filter((b) => b.id !== bucket.id)
    .map((b) => ({ name: b.name, parts: readParts(b.id) }));
  for (const u of unknown) {
    const units = u.item.shown ?? 0;
    const projId = u.projId ?? resolveFundClass({ ticker: u.code })?.item.projId ?? null;
    const found: NonNullable<CheckItem["causes"]> = [];
    for (const p of leftOut) {
      const held = unitsAt(p, asOf);
      const amount = `${held.toLocaleString("en-US", { maximumFractionDigits: 4 })} units`;
      const cause = p.codes.has(tickerKey(u.code))
        ? ({
            cause: "reused_code",
            text: `The record holds ${amount} of another fund that used this code. If the broker means that one, pass its fundProjId; if it closed, its payout may not be recorded.`,
          } as const)
        : projId && p.projId === projId
          ? ({
              cause: "other_class",
              text: `The record holds ${amount} of ${p.name}, another share class of the same fund: one of the two codes may be wrong.`,
            } as const)
          : sameAmount("position", held, units)
            ? ({
                cause: "other_code",
                text: `The record holds the same ${amount} under ${p.name}: the fund may have been renamed, or recorded under the wrong code.`,
              } as const)
            : null;
      if (!cause) continue;
      found.push(cause);
      unlisted
        .find((x) => x.part === p)
        ?.item.causes?.unshift({
          cause: cause.cause,
          text: `The broker shows ${u.code}, which this record doesn't have: the two may be the same holding.`,
        });
    }
    for (const o of others) {
      const p = o.parts.get(tickerKey(u.code)) ?? o.parts.get(tickerKey(setTickerOf(u.code)));
      if (p?.kind === "position" && unitsAt(p, asOf) > 0)
        found.push({
          cause: "other_portfolio",
          text: `"${o.name}" holds ${p.name}: it may be recorded in the wrong portfolio.`,
        });
    }
    u.item.causes = [...found, ...(u.item.causes ?? [])];
  }
}

/** Compare a portfolio with its broker's or bank's figures. Changes nothing. */
export function compareAccount(input: CheckInput): CheckResult {
  return compare(input).result;
}

// ─── Saving ─────────────────────────────────────────────────────────────────

/** A repeat of the same check with the same outcome within this long is a retry. */
const REPEAT_MS = 10 * 60 * 1000;

const checksOf = (bucketIds: string[]) =>
  and(ownedBy(accountChecks.userId), inArray(accountChecks.bucketId, bucketIds));

/**
 * Run the comparison again and save what it finds, one row per holding or account
 * compared. What couldn't be compared is not saved, nor a cash account the record
 * doesn't have. `rows` is empty when there was nothing to save; `repeat` when the
 * same check was saved moments ago, which saves nothing again.
 */
export function saveAccountCheck(
  input: CheckInput,
  figuresFrom: FiguresFrom,
): { result: CheckResult; rows: AccountCheckRow[]; repeat: boolean } {
  const { result, compared } = compare(input);
  const checkId = randomUUID();
  const checkedAt = new Date().toISOString();
  const { bucket, asOf, complete } = input;
  const base = { userId: ownerId(), bucketId: bucket.id, checkId, asOf, figuresFrom, complete };
  const rows = compared.flatMap(({ item, outcome, members, key }) => {
    const shown = { kind: item.kind, outcome, shownUnits: item.shown ?? 0, checkedAt };
    if (members.length === 0)
      return [
        {
          ...base,
          ...shown,
          ticker: item.name,
          positionKey: key,
          recordUnits: 0,
          together: null,
          fingerprint: "",
        },
      ];
    return members.map((m) => ({
      ...base,
      ...shown,
      ticker: m.name,
      positionKey: m.key,
      recordUnits: unitsAt(m, asOf),
      together: item.together ?? null,
      fingerprint: fingerprint(m, asOf),
    }));
  });
  if (rows.length === 0) return { result, rows: [], repeat: false };

  const facts = (r: (typeof rows)[number] | AccountCheckRow) =>
    JSON.stringify([
      ...[r.kind, r.positionKey, r.outcome, r.shownUnits, r.recordUnits, r.fingerprint],
      ...[r.asOf, r.figuresFrom, r.complete, r.together ?? null],
    ]);
  const recent = getDb()
    .select()
    .from(accountChecks)
    .where(and(checksOf([bucket.id]), eq(accountChecks.asOf, asOf)))
    .orderBy(accountChecks.id)
    .all();
  const last = recent.filter((r) => r.checkId === recent.at(-1)?.checkId);
  if (
    last.length === rows.length &&
    Date.now() - Date.parse(last[0].checkedAt) < REPEAT_MS &&
    rows.every((r, i) => facts(r) === facts(last[i]))
  )
    return { result, rows: last, repeat: true };

  const saved = getDb().transaction((tx) =>
    rows.map((r) => tx.insert(accountChecks).values(r).returning().get()),
  );
  return { result, rows: saved, repeat: false };
}

/** Remove one saved check, for undo: false when its rows aren't all still there. */
export function deleteAccountCheck(checkId: string, ids: readonly number[]): boolean {
  const mine = and(
    ownedBy(accountChecks.userId),
    eq(accountChecks.checkId, checkId),
    inArray(accountChecks.id, [...ids]),
  );
  const found = getDb().select({ id: accountChecks.id }).from(accountChecks).where(mine).all();
  if (ids.length === 0 || found.length !== ids.length) return false;
  getDb().delete(accountChecks).where(mine).run();
  return true;
}

// ─── When each last matched ─────────────────────────────────────────────────

/** Newest figures first; of two checks of one day, the later run. */
const newestFirst = (a: AccountCheckRow, b: AccountCheckRow) =>
  b.asOf.localeCompare(a.asOf) || b.id - a.id;

function portfolioParts(bucketId: string, stored: AccountCheckRow[], today: string): PartCheck[] {
  const parts = readParts(bucketId);
  // An entry still waiting for its price is held too: how much isn't known yet.
  const held = new Set(
    [...parts.values()].filter((p) => unitsAt(p, EVER) > 0 || waitingRows(p, EVER).length > 0),
  );

  const prints = new Map<string, string>();
  const printOf = (p: Part, asOf: string) => {
    const k = `${asOf} ${p.key}`;
    const print = prints.get(k) ?? fingerprint(p, asOf);
    prints.set(k, print);
    return print;
  };
  const couldBeBehind = (p: Part, r: AccountCheckRow) => {
    const ids = upTo(p, r.asOf).map((x) => x.raw.id);
    return ids.length > 0 && r.fingerprint.startsWith(printPrefix(ids));
  };
  // The part a result is about. The rows themselves say it best (a fund's code or an
  // account's name can change); then the position, then the code it was checked under.
  // Hashing is left to `holds`, which few results need: this runs for every saved one.
  const partsFound = new Map<number, Part | undefined>();
  const findPart = (r: AccountCheckRow): Part | undefined => {
    const keyed = parts.get(r.positionKey);
    const same = keyed?.kind === r.kind ? keyed : undefined;
    if (same && couldBeBehind(same, r)) return same;
    const all = [...parts.values()].filter((p) => p.kind === r.kind);
    const byCode = all.filter((p) => p.codes.has(tickerKey(r.ticker)));
    const behind = all.find((p) => couldBeBehind(p, r) && printOf(p, r.asOf) === r.fingerprint);
    return behind ?? same ?? (byCode.length === 1 ? byCode[0] : undefined);
  };
  const partOf = (r: AccountCheckRow) => {
    if (!partsFound.has(r.id)) partsFound.set(r.id, findPart(r));
    return partsFound.get(r.id);
  };
  // Accounts checked together matched as one figure, so they stand or fall together.
  const groupOf = (r: AccountCheckRow) =>
    r.together
      ? stored.filter(
          (x) => x.checkId === r.checkId && x.together?.join("\n") === r.together?.join("\n"),
        )
      : [r];
  const holds = (r: AccountCheckRow) =>
    groupOf(r).every((x) => {
      const p = partOf(x);
      return (
        (p ? printOf(p, x.asOf) : "") === x.fingerprint &&
        sameAmount(x.kind as PartKind, unitsAt(p, x.asOf), x.recordUnits)
      );
    });

  const byPart = new Map<string, { part?: Part; results: AccountCheckRow[] }>();
  for (const p of held) byPart.set(`${p.kind} ${p.key}`, { part: p, results: [] });
  for (const r of [...stored].sort(newestFirst)) {
    const part = partOf(r);
    const k = `${r.kind} ${part?.key ?? r.positionKey}`;
    const entry = byPart.get(k) ?? { part, results: [] };
    entry.results.push(r);
    byPart.set(k, entry);
  }
  // A newer list of everything the broker holds settles what it leaves out.
  const lastFull = stored.filter((r) => r.complete).sort(newestFirst)[0];

  return [...byPart.values()].flatMap(({ part, results }): PartCheck[] => {
    const newest = results[0];
    const isHeld = part !== undefined && held.has(part);
    const stands = newest ? holds(newest) : false;
    if (!isHeld) {
      // Sold since, or gone from the record. Only a problem still open is worth a line.
      if (!newest || (stands && newest.outcome === "matched")) return [];
      if (newest.kind === "cash" && !part) return [];
      if (
        newest.kind === "position" &&
        lastFull &&
        lastFull.checkId !== newest.checkId &&
        newestFirst(lastFull, newest) < 0
      )
        return [];
    }
    const match = results.find((r) => r.outcome === "matched" && holds(r));
    const laterEntries = match
      ? (part?.rows.filter((r) => r.raw.tradeDate > match.asOf).length ?? 0)
      : 0;
    const status = !newest
      ? "never"
      : !stands
        ? "changed"
        : newest.outcome === "differs"
          ? "differs"
          : matchedStatus(newest.asOf, laterEntries, today);
    const name = part?.name ?? newest?.ticker ?? "";
    return [
      {
        kind: part?.kind ?? (newest.kind as PartKind),
        name,
        ...fundOf(name, part?.projId ?? null),
        status,
        lastMatched: match?.asOf ?? null,
        checkedAt: match?.checkedAt ?? null,
        figuresFrom: (match?.figuresFrom as FiguresFrom | undefined) ?? null,
        laterEntries,
        ...(status === "differs"
          ? {
              difference: {
                asOf: newest.asOf,
                record: groupOf(newest).reduce((s, r) => s + r.recordUnits, 0),
                shown: newest.shownUnits,
              },
            }
          : {}),
      },
    ];
  });
}

/** When each of the caller's portfolios among `buckets` last matched its broker or
 * bank. One that holds nothing and has nothing open is left out. */
export function accountCheckStatuses(
  buckets: readonly Pick<Bucket, "id" | "name">[],
  today = new Date().toISOString().slice(0, 10),
): PortfolioCheck[] {
  if (buckets.length === 0) return [];
  const stored = getDb()
    .select()
    .from(accountChecks)
    .where(checksOf(buckets.map((b) => b.id)))
    .all();
  return buckets.flatMap((b) => {
    const parts = portfolioParts(
      b.id,
      stored.filter((r) => r.bucketId === b.id),
      today,
    );
    return parts.length > 0 ? [portfolioCheck(b.name, b.id, parts)] : [];
  });
}
