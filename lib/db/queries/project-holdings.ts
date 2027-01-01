import "server-only";
import { and, eq, inArray, isNotNull, ne, type SQL, sql } from "drizzle-orm";
import { parseRetiredClassTicker, tickerKey } from "@/lib/market/sources";
import { compareTxns } from "@/lib/portfolio/lots";
import {
  type ProjectedPosition,
  type ProjectionEvent,
  projectPositions,
} from "@/lib/portfolio/project-positions";
import { type AppDb, getDb } from "../context";
import { earmarks, holdings, transactions } from "../schema";
import { earmarksOfAccount } from "./earmarks";
import { type KeyedTransaction, keyByFund } from "./fund-positions";
import {
  type CatalogSymbol,
  canonicalTicker,
  listFundsUnderCode,
  navTickerFor,
  resolveCatalogSymbol,
  resolveFundToBind,
} from "./funds";
import type { Holding, HoldingRow } from "./holdings";
import { foldableEvents, heldEvents } from "./resolve-derived-units";
import type { Transaction, TransactionInsert } from "./transactions";
import { getUsSecurityFigi, resolveUsHolding, usSecuritiesByKey } from "./us-securities";

/** Case-insensitive ticker match for a WHERE clause (#235): tickers are stored in
 * official catalog case, so a cascade/lookup must fold case to stay correct even
 * if a row's case drifts (legacy data, custom mixed-case). */
const tickerEqSql = (col: typeof transactions.ticker | typeof holdings.ticker, ticker: string) =>
  sql`upper(${col}) = ${tickerKey(ticker)}`;

/** The earmarks on one cash account, as a WHERE clause. */
const onAccount = (bucketId: string, ticker: string): SQL =>
  inArray(
    earmarks.id,
    earmarksOfAccount(bucketId, ticker).map((e) => e.id),
  );

// Holdings-as-projection orchestration (ADR 0004). The ledger (`transactions`)
// is the source of truth for POSITIONS; `holdings` is a derived cache that this
// module rebuilds after every ledger write. The pure projection math lives in
// lib/portfolio/project-positions.ts; this layer does only the DB I/O —
// read the ledger, project, merge the user-editable instrument metadata that has
// no home in the ledger, and write the holdings rows.

/** The default cost-basis method (ADR 0003/0004: moving average; FIFO is a future per-bucket setting). */
const DEFAULT_METHOD = "average" as const;

/** Map a stored ledger row to the projection's event shape. */
function toProjectionEvent(r: Transaction): ProjectionEvent {
  return {
    id: r.id,
    ticker: r.ticker,
    kind: r.kind as ProjectionEvent["kind"],
    tradeDate: r.tradeDate,
    units: r.units,
    pricePerUnit: r.pricePerUnit,
    amount: r.amount,
    // A cash account's basis is carried in THB at its rows' trade-date rate.
    fxToThb: r.fxToThb,
    createdAt: r.createdAt,
    quoteSource: r.quoteSource,
    englishName: r.englishName,
    source: r.source,
  };
}

/**
 * Fold one bucket's ledger into its derived positions (one per held ticker) —
 * the single source of position truth, shared by the read path (holdings reads
 * overlay these live) and the write path (rebuild persists row existence +
 * metadata). Facts-only: the missing unit count (value-only Balances + amount-only
 * trades) is derived from NAV(date) here, and an anchor we still can't price is
 * DROPPED (foldableEvents) so it never wipes a position by folding as zero.
 */
export function projectBucketPositions(bucketId: string): ProjectedPosition[] {
  return projectBucket(bucketId).positions;
}

/** {@link projectBucketPositions}, with the rows the operator should settle per
 * position (keyed by {@link tickerKey}, ids in fold order): no evidence decides the
 * row's fund, or the data contradicts its pick (ADR 0007). `synced` names the broker
 * feeding a position: only broker imports stamp an `external_id`
 * (`sourceTag:account:ref`), so a hand-typed `source` never counts. The label is that
 * row's `source`, falling back to the sourceTag. */
export function projectBucket(bucketId: string): {
  positions: ProjectedPosition[];
  toCheck: Map<string, number[]>;
  synced: Map<string, string>;
} {
  const keyed = keyByFund(
    getDb().select().from(transactions).where(eq(transactions.bucketId, bucketId)).all(),
  );
  const synced = new Map<string, string>();
  for (const r of keyed) {
    if (!r.externalId || synced.has(tickerKey(r.ticker))) continue;
    const broker = r.source?.trim() || r.externalId.split(":")[0];
    if (broker) synced.set(tickerKey(r.ticker), broker);
  }
  const events = foldableEvents(keyed);
  const toCheck = new Map<string, number[]>();
  for (const e of events)
    if (e.fundRead?.flag) {
      const k = tickerKey(e.ticker);
      toCheck.set(k, [...(toCheck.get(k) ?? []), e.id]);
    }
  return {
    positions: projectPositions(events.map(toProjectionEvent), DEFAULT_METHOD),
    toCheck,
    synced,
  };
}

/**
 * Ledger rows imported from ONE broker account. The account code alone isn't
 * unique across brokers, so this also matches the broker through the dedup key
 * every imported row carries (`<source>:<accountCode>:…`, built by the connector
 * SDK's parser).
 */
export function brokerAccountRows(source: string, accountCode: string) {
  const prefix = `${source}:${accountCode}:`;
  return and(
    eq(transactions.externalAccount, accountCode),
    sql`substr(${transactions.externalId}, 1, ${prefix.length}) = ${prefix}`,
  );
}

/**
 * How many tickers ONE broker account currently holds — fold only that account's
 * ledger rows (by `external_account`), across the caller-owned buckets, and count
 * the surviving positions. Per-account (not per-bucket) so the count is stable
 * when the account is remapped/merged into a different portfolio.
 */
export function countHeldByExternalAccount(
  source: string,
  externalAccount: string,
  ownedBucketIds: string[],
): number {
  if (ownedBucketIds.length === 0) return 0;
  const events = getDb()
    .select()
    .from(transactions)
    .where(
      and(
        brokerAccountRows(source, externalAccount),
        inArray(transactions.bucketId, ownedBucketIds),
      ),
    )
    .all();
  return projectPositions(foldableEvents(events).map(toProjectionEvent), DEFAULT_METHOD).length;
}

/**
 * The broker that already syncs this (bucket, ticker), or null. A ledger row with
 * a non-null `external_id` is the reliable "came from a broker import" marker (a
 * hand-typed `source` never qualifies). Its `source` is the broker label. Used to
 * block a manual add of a ticker that a connection already feeds into the same
 * portfolio, which would silently double-count the position.
 */
export function syncedBrokerForTicker(bucketId: string, ticker: string): string | null {
  const row = getDb()
    .select({ source: transactions.source })
    .from(transactions)
    .where(
      and(
        eq(transactions.bucketId, bucketId),
        tickerEqSql(transactions.ticker, ticker),
        isNotNull(transactions.externalId),
      ),
    )
    .get();
  if (!row) return null;
  return row.source?.trim() || "a connected broker";
}

/** Build the read-model Holding (stored row + folded position) — the same overlay
 * listHoldings/getHolding do, inlined here to avoid a holdings.ts import cycle. */
function withFoldedPosition(row: HoldingRow): Holding {
  const positions = projectBucketPositions(row.bucketId);
  const at = (key: string) => positions.find((x) => tickerKey(x.ticker) === key);
  const p =
    at(row.positionKey ?? tickerKey(row.ticker)) ??
    (row.catalogProjId ? at(tickerKey(navTickerFor(row))) : undefined);
  return { ...row, units: p?.units ?? 0, avgCost: p?.avgCost ?? null };
}

const compareRows = (a: Transaction, b: Transaction) =>
  compareTxns(toProjectionEvent(a), toProjectionEvent(b));

/** What a position's own rows say about it: the code to show, and its fund. */
interface PositionFacts {
  /** The code its latest row was recorded under. */
  recorded: string;
  fund: CatalogSymbol | null;
}

function positionFacts(keyed: readonly KeyedTransaction[]): Map<string, PositionFacts> {
  const out = new Map<string, PositionFacts>();
  for (const r of [...keyed].sort(compareRows)) {
    const read = r.fundRead;
    out.set(tickerKey(r.ticker), {
      recorded: read?.recordedTicker ?? r.ticker,
      fund:
        read?.projId && read.className
          ? { projId: read.projId, className: read.className, currentTicker: r.ticker, isin: null }
          : null,
    });
  }
  return out;
}

/** A position's key as a holdings row stores it. */
const storedKey = (ticker: string): string => tickerKey(ticker);

/** The code a position is shown under: its fund's current code, or, for a fund whose
 * code another fund has taken, the code its rows were recorded under. */
const shownTicker = (key: string, facts: PositionFacts | undefined): string =>
  parseRetiredClassTicker(key) ? (facts?.recorded ?? key) : key;

/**
 * Reconcile the `holdings` rows for one bucket with its ledger. A `holdings` row
 * is the home for instrument metadata that has no place in the ledger (thaiName,
 * category, assetClass, region, ter) plus ledger-carried identity
 * (quoteSource, englishName, source). Positions (units/avgCost) are NOT stored —
 * they're folded on read (listHoldings/getHolding). This keeps one row per folded
 * position, keyed by its fund (`position_key`, ADR 0007): create a row when a
 * position is first held, drop it when it's no longer held, preserve metadata across
 * rebuilds. The fund comes from the fold, never from the row. Idempotent and
 * deterministic.
 */
export function rebuildHoldingsForBucket(bucketId: string): void {
  getDb().transaction((tx) => reconcileRows(tx, bucketId), WRITE_FIRST);
}

/** Take the write lock before the first read: a write from another process (a job, the
 * server) then waits, instead of landing between what a write read and what it writes. */
const WRITE_FIRST = { behavior: "immediate" } as const;

function reconcileRows(
  tx: Pick<AppDb, "select" | "insert" | "update" | "delete">,
  bucketId: string,
) {
  const ledger = tx.select().from(transactions).where(eq(transactions.bucketId, bucketId)).all();

  const existing = tx.select().from(holdings).where(eq(holdings.bucketId, bucketId)).all();
  // One row per position key. A row not keyed yet (written before positions were
  // keyed by fund) is matched by the code it shows, once. If legacy data has two rows
  // for one key (a case drift, "voo" + "VOO"), keep the first and DROP the rest, or
  // both would overlay the one folded position and double-count it.
  const byKey = new Map<string, (typeof existing)[number]>();
  const dupIds = new Set<number>();
  for (const h of existing) {
    if (!h.positionKey) continue;
    if (byKey.has(h.positionKey)) dupIds.add(h.id);
    else byKey.set(h.positionKey, h);
  }
  const now = new Date().toISOString();

  // Cash accounts carry their currency on the ledger (tradeCurrency); surface it +
  // the "cash" asset class onto a NEW holding row so allocation / net-worth see it.
  const cashCurrency = new Map<string, string | null>();
  for (const t of ledger)
    if (t.quoteSource === "cash") cashCurrency.set(tickerKey(t.ticker), t.tradeCurrency ?? null);
  const held = heldEvents(ledger);
  const facts = positionFacts(held);
  const positions = projectPositions(held.map(toProjectionEvent), DEFAULT_METHOD);

  // Each position's row, each row claimed once, in passes over every position: by its
  // key, then (for a Thai fund) by its anchor, then by the code it shows. A Thai fund's
  // key is its current code, which a catalog rename moves, and under a reused code
  // another fund's row can hold the same key, so a Thai fund only takes a row anchored
  // to it (whatever class it named: a fund can split into classes) or to nothing. Keys
  // go first for every position, so no position takes by anchor a row another holds by
  // key. Last, a row never keyed goes by its code alone: its anchor was written before
  // positions followed the fold, so it may name the wrong fund.
  const want = positions.map((p) => {
    const key = storedKey(p.ticker);
    const f = facts.get(key);
    return {
      key,
      codes: [p.ticker, ...(f ? [f.recorded] : [])],
      fund: p.quoteSource === "thai_mutual_fund" ? (f?.fund ?? null) : null,
    };
  });
  const claimed = new Set<number>();
  const rowOf = new Map<string, (typeof existing)[number]>();
  const unclaimed = (h: (typeof existing)[number]) => !claimed.has(h.id) && !dupIds.has(h.id);
  const free = (h: (typeof existing)[number], fund: (typeof want)[number]["fund"]) =>
    unclaimed(h) && (!fund || !h.catalogProjId || h.catalogProjId === fund.projId);
  // Rows by the code they show and by the class they are anchored to, each in the
  // rows' own order, so a pass looks at the few that can match and not at every row.
  const order = new Map(existing.map((h, i) => [h.id, i]));
  const rowsBy = (keyOf: (h: (typeof existing)[number]) => string) => {
    const groups = new Map<string, typeof existing>();
    for (const h of existing) {
      const group = groups.get(keyOf(h));
      if (group) group.push(h);
      else groups.set(keyOf(h), [h]);
    }
    return groups;
  };
  const byCode = rowsBy((h) => tickerKey(h.ticker));
  const byAnchor = rowsBy((h) => `${h.catalogProjId}\n${h.catalogClassName}`);
  const showing = (w: (typeof want)[number]) =>
    [...new Set(w.codes.map(tickerKey))]
      .flatMap((code) => byCode.get(code) ?? [])
      .sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));
  const passes: ((w: (typeof want)[number]) => (typeof existing)[number] | undefined)[] = [
    (w) => {
      const keyed = byKey.get(w.key);
      return keyed && free(keyed, w.fund) ? keyed : undefined;
    },
    (w) =>
      w.fund
        ? byAnchor.get(`${w.fund.projId}\n${w.fund.className}`)?.find((h) => free(h, w.fund))
        : undefined,
    (w) => showing(w).find((h) => free(h, w.fund)),
    (w) => showing(w).find((h) => !h.positionKey && unclaimed(h)),
  ];
  for (const pass of passes)
    for (const w of want) {
      if (rowOf.has(w.key)) continue;
      const row = pass(w);
      if (row) {
        claimed.add(row.id);
        rowOf.set(w.key, row);
      }
    }

  // First free the keys: drop holdings no folded position is behind and case-variant
  // duplicates, and clear a key that is about to change. A key is unique within a
  // portfolio, and one row can be taking the key another still holds.
  const newKey = new Map([...rowOf].map(([key, h]) => [h.id, key]));
  for (const h of existing) {
    const key = newKey.get(h.id);
    if (key === undefined) tx.delete(holdings).where(eq(holdings.id, h.id)).run();
    else if (h.positionKey && h.positionKey !== key)
      tx.update(holdings).set({ positionKey: null }).where(eq(holdings.id, h.id)).run();
  }
  const usByKey = usSecuritiesByKey(
    positions.filter((p) => p.quoteSource === "market").map((p) => p.ticker),
  );
  for (const p of positions) {
    const key = storedKey(p.ticker);
    const f = facts.get(key);
    const ticker = shownTicker(p.ticker, f);
    // The fund the fold resolved the position to. A custom or US position names
    // the catalog fund its code matches, if any, so the nightly reconcile can
    // promote it; a cash account never anchors, even when a fund shares its name.
    const sc =
      p.quoteSource === "cash"
        ? null
        : p.quoteSource === "thai_mutual_fund"
          ? (f?.fund ?? null)
          : resolveFundToBind(p.ticker);
    const prev = rowOf.get(key);
    const anchor = sc
      ? {
          catalogProjId: sc.projId,
          catalogClassName: sc.className,
          catalogIsin:
            prev?.catalogProjId === sc.projId && prev.catalogClassName === sc.className
              ? prev.catalogIsin
              : (resolveCatalogSymbol({
                  ticker: p.ticker,
                  catalogProjId: sc.projId,
                  catalogClassName: sc.className,
                })?.isin ?? null),
        }
      : null;
    // US (`market`) holdings anchor on the rename-persistent FIGI from the US
    // catalog (null until the symbol is FIGI-enriched, then the bare ticker
    // anchors — like a Thai class with no ISIN).
    const usFigi =
      p.quoteSource === "market" ? (usByKey.get(tickerKey(p.ticker))?.figi ?? null) : null;
    if (prev) {
      // Refresh only the ledger-carried identity; leave metadata untouched. No
      // position columns to write — units/avgCost are folded on read.
      tx.update(holdings)
        .set({
          ticker,
          positionKey: key,
          quoteSource: p.quoteSource,
          englishName: p.englishName || prev.englishName,
          source: p.source ?? prev.source,
          // A cash account's currency follows its ledger, so a ticker re-recorded
          // as cash (or in another currency) isn't valued at a stale one.
          ...(p.quoteSource === "cash" ? { currency: cashCurrency.get(key) ?? null } : {}),
          acquiredOn: prev.acquiredOn ?? p.acquiredOn,
          // Written for a revert to read; the fold never reads it.
          ...(anchor ?? {}),
          ...(usFigi ? { catalogFigi: usFigi } : {}),
          updatedAt: now,
        })
        .where(eq(holdings.id, prev.id))
        .run();
    } else {
      // First time this position is held — create the metadata row with whatever
      // identity the ledger carries; richer metadata fills in via later edits. A
      // cash account also gets its asset class + native currency from the ledger.
      const isCash = p.quoteSource === "cash";
      tx.insert(holdings)
        .values({
          bucketId,
          ticker,
          positionKey: key,
          englishName: p.englishName || ticker,
          quoteSource: p.quoteSource,
          ...(anchor ?? {}),
          catalogFigi: usFigi ?? undefined,
          assetClass: isCash ? "cash" : undefined,
          currency: isCash ? (cashCurrency.get(key) ?? null) : undefined,
          source: p.source,
          acquiredOn: p.acquiredOn,
          createdAt: now,
          updatedAt: now,
        })
        .run();
    }
  }
}

/** Rebuild several buckets (e.g. after a multi-bucket import). */
export function rebuildHoldingsForBuckets(bucketIds: Iterable<string>): void {
  for (const id of new Set(bucketIds)) rebuildHoldingsForBucket(id);
}

// ─── Holdings write paths, routed through the ledger (ADR 0004) ───────────────
//
// "Add a holding" / "edit a holding" / "delete a holding" are sugar over ledger
// events: the user never types a position directly. Each function makes its
// ledger change with raw ops, then runs ONE rebuild so the projection lands once.

/** Input for {@link createHoldingViaLedger} — the snapshot "add holding" payload. */
export interface CreateHoldingInput {
  bucketId: string;
  ticker: string;
  englishName: string;
  quoteSource: string;
  units: number;
  /** Avg cost per unit; null/undefined → an uncosted opening (cost unknown). */
  avgCost?: number | null;
  source?: string | null;
  acquiredOn?: string | null;
  // Instrument metadata (no home in the ledger; lands on the holding row).
  thaiName?: string | null;
  category?: string | null;
  assetClass?: string | null;
  region?: string | null;
  ter?: number | null;
  /** The operator's pick of fund for a shared code (see {@link rebuildHoldingsForBucket}). */
  bindTo?: CatalogSymbol | null;
}

/** Patch for {@link editHoldingViaLedger} — any subset of position/identity/metadata. */
export interface EditHoldingPatch {
  ticker?: string;
  englishName?: string;
  quoteSource?: string;
  units?: number;
  avgCost?: number | null;
  source?: string | null;
  thaiName?: string | null;
  category?: string | null;
  assetClass?: string | null;
  region?: string | null;
  ter?: number | null;
  /** "No target" (see `holdings.noTarget`); callers refuse it for cash. */
  noTarget?: boolean;
}

const METADATA_KEYS = ["thaiName", "category", "assetClass", "region", "ter", "noTarget"] as const;

function pickMetadata(patch: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of METADATA_KEYS) if (patch[k] !== undefined) out[k] = patch[k];
  return out;
}

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

const NUM_EPSILON = 1e-9;
function numChanged(next: number | null | undefined, prev: number | null): boolean {
  if (next === undefined) return false;
  if (next === null || prev === null) return next !== prev;
  return Math.abs(next - prev) > NUM_EPSILON;
}

/**
 * Create a holding from the snapshot "add holding" flow: write an `opening`
 * anchor, rebuild, then stamp the instrument metadata onto the derived row.
 */
export function createHoldingViaLedger(input: CreateHoldingInput): Holding | undefined {
  const db = getDb();
  // Atomic: ledger write + projection rebuild + metadata stamp commit or roll back
  // together — a torn write into the precious app.db is not regenerable. The inner
  // rebuild nests as a savepoint (better-sqlite3 native transaction).
  return db.transaction(() => {
    const avgCost = input.avgCost ?? null;
    // Persist the official catalog case (#235); a custom asset keeps the typed case.
    const ticker = canonicalTicker(input.ticker);
    const added = db
      .insert(transactions)
      .values({
        bucketId: input.bucketId,
        ticker,
        englishName: input.englishName,
        quoteSource: input.quoteSource,
        kind: "opening",
        tradeDate: input.acquiredOn ?? today(),
        units: input.units,
        pricePerUnit: avgCost,
        amount: avgCost != null ? -(input.units * avgCost) : 0,
        fee: null,
        tradeCurrency: "THB",
        fxToThb: 1,
        source: input.source ?? null,
        importBatchId: "add-holding",
        // The operator's pick is a fact on the row (ADR 0007).
        ...(input.bindTo && input.quoteSource === "thai_mutual_fund"
          ? { fundProjId: input.bindTo.projId, fundClassName: input.bindTo.className }
          : {}),
      })
      .returning({ id: transactions.id })
      .get();
    rebuildHoldingsForBucket(input.bucketId);

    const meta = pickMetadata(input as unknown as Record<string, unknown>);
    // By the new row's position, not its code: another fund may be held under that code.
    const row = holdingOfRow(input.bucketId, added.id);
    if (row && Object.keys(meta).length > 0) {
      db.update(holdings)
        .set({ ...meta, updatedAt: new Date().toISOString() })
        .where(eq(holdings.id, row.id))
        .run();
    }
    if (!row) return undefined;
    // Re-read AFTER the metadata update; the position is folded on read (no stored units).
    const fresh = db.select().from(holdings).where(eq(holdings.id, row.id)).get();
    return fresh ? withFoldedPosition(fresh) : undefined;
  });
}

/** The holding a ledger row's position is stored as, as of the last rebuild. */
function holdingOfRow(bucketId: string, transactionId: number): HoldingRow | undefined {
  const db = getDb();
  const at = keyByFund(
    db.select().from(transactions).where(eq(transactions.bucketId, bucketId)).all(),
  ).find((t) => t.id === transactionId);
  if (!at) return undefined;
  return db
    .select()
    .from(holdings)
    .where(and(eq(holdings.bucketId, bucketId), eq(holdings.positionKey, storedKey(at.ticker))))
    .get();
}

/**
 * A holding's stored row, its position key current. The catalog can move a fund's key
 * (a rename, or another fund taking its code) before any rebuild stores it; the old key
 * then names no position, or another fund's, so rebuild the portfolio first. Call it in
 * the write's own transaction.
 */
function currentRow(id: number): HoldingRow | undefined {
  const read = () => getDb().select().from(holdings).where(eq(holdings.id, id)).get();
  const h = read();
  if (h?.quoteSource !== "thai_mutual_fund" || !h.catalogProjId) return h;
  if (tickerKey(navTickerFor(h)) === h.positionKey) return h;
  rebuildHoldingsForBucket(h.bucketId);
  return read();
}

/**
 * The ledger rows behind a holding: those keyed to its position (ADR 0007), so
 * another fund under the same code is left alone and a renamed fund's rows under its
 * old code come along; a row not keyed yet falls back to its code.
 */
function positionRowIds(h: HoldingRow): number[] {
  const db = getDb();
  return h.positionKey
    ? keyByFund(db.select().from(transactions).where(eq(transactions.bucketId, h.bucketId)).all())
        .filter((t) => tickerKey(t.ticker) === h.positionKey)
        .map((t) => t.id)
    : db
        .select({ id: transactions.id })
        .from(transactions)
        .where(
          and(eq(transactions.bucketId, h.bucketId), tickerEqSql(transactions.ticker, h.ticker)),
        )
        .all()
        .map((t) => t.id);
}

/** {@link positionRowIds} as a WHERE clause. Ids, not a code: they still name the rows
 * after an edit renames them. */
function positionRows(h: HoldingRow): SQL {
  const ids = positionRowIds(h);
  return inArray(transactions.id, ids.length > 0 ? ids : [-1]);
}

/** Mark "No target" every holding these ledger rows now belong to. Never cash, which is
 * set aside by its Purpose instead. */
function markHoldingsOf(rowIds: readonly number[]): void {
  if (rowIds.length === 0) return;
  const db = getDb();
  const moved = new Set(rowIds);
  const bucketIds = db
    .selectDistinct({ bucketId: transactions.bucketId })
    .from(transactions)
    .where(inArray(transactions.id, [...rowIds]))
    .all();
  for (const { bucketId } of bucketIds) {
    const keys = keyByFund(
      db.select().from(transactions).where(eq(transactions.bucketId, bucketId)).all(),
    )
      .filter((t) => moved.has(t.id))
      .map((t) => storedKey(t.ticker));
    db.update(holdings)
      .set({ noTarget: true, updatedAt: new Date().toISOString() })
      .where(
        and(
          eq(holdings.bucketId, bucketId),
          inArray(holdings.positionKey, [...new Set(keys)]),
          ne(holdings.quoteSource, "cash"),
          eq(holdings.noTarget, false),
        ),
      )
      .run();
  }
}

/**
 * Run a ledger write that can move rows to another position (a corrected code, a broker
 * account sent to another portfolio) and rebuilds `bucketIds`, keeping "No target" with
 * the money it was set on. The mark follows once the marked holding is gone, that is once
 * the rows that held it have moved; while part of it is still held, the mark stays there
 * and the holding the other rows went to isn't marked.
 *
 * Two holdings that become one are marked if either was: a mark too many shows on the
 * holding and clears in one tap, while one lost unseen would have the app suggest trading
 * money the user said not to touch.
 */
export function carryNoTarget<T>(bucketIds: Iterable<string>, write: () => T): T {
  return getDb().transaction(() => {
    const marked = holdingRowsForBuckets([...new Set(bucketIds)])
      .filter((h) => h.noTarget)
      .flatMap((h) => currentRow(h.id) ?? [])
      .map((h) => ({ id: h.id, rowIds: positionRowIds(h) }));
    const result = write();
    if (marked.length === 0) return result;
    const kept = new Set(
      getDb()
        .select({ id: holdings.id })
        .from(holdings)
        .where(
          inArray(
            holdings.id,
            marked.map((m) => m.id),
          ),
        )
        .all()
        .map((h) => h.id),
    );
    for (const m of marked) if (!kept.has(m.id)) markHoldingsOf(m.rowIds);
    return result;
  }, WRITE_FIRST);
}

/**
 * Edit a holding "directly" — sugar over the ledger (ADR 0004):
 *   • metadata (name/category/TER/…) updates the row;
 *   • a position change (units/avgCost) edits the single backing event when there
 *     is exactly one, else appends a `snapshot` anchor (history preserved);
 *   • a ticker/quoteSource change is propagated to the ledger so identity stays
 *     consistent; onto a code already held, the two become one, "No target" if
 *     either was (see {@link carryNoTarget}).
 * One rebuild lands the result. Returns the updated holding, or undefined if the
 * id doesn't exist.
 */
export function editHoldingViaLedger(id: number, patch: EditHoldingPatch): Holding | undefined {
  const db = getDb();
  // Atomic: identity/position/metadata writes + rebuild commit or roll back together
  // (precious app.db). The inner rebuild nests as a savepoint.
  return db.transaction(() => {
    const h = currentRow(id);
    if (!h) return undefined;
    const bucketId = h.bucketId;
    const oldTicker = h.ticker;
    // A ticker edit re-resolves to the official catalog case (#235); a custom asset
    // keeps the typed case. A pure case-normalization still cascades below.
    const newTicker = patch.ticker ? canonicalTicker(patch.ticker) || oldTicker : oldTicker;
    const now = new Date().toISOString();
    // Current position folded from the ledger — units/avgCost aren't stored on the row.
    const cur = projectBucketPositions(bucketId).find(
      (p) => tickerKey(p.ticker) === (h.positionKey ?? tickerKey(oldTicker)),
    );
    const curUnits = cur?.units ?? 0;
    const curAvg = cur?.avgCost ?? null;

    // An edit is of this holding, so a row it writes states the holding's fund: under a
    // code more than one fund has carried, the date alone could read it as another.
    const stated =
      tickerKey(newTicker) === tickerKey(oldTicker) &&
      (patch.quoteSource ?? h.quoteSource) === "thai_mutual_fund" &&
      h.catalogProjId &&
      h.catalogClassName &&
      listFundsUnderCode(oldTicker).length > 1
        ? { fundProjId: h.catalogProjId, fundClassName: h.catalogClassName }
        : {};

    // 1. Identity onto the ledger (ticker / quoteSource / englishName / source).
    const idSet: Record<string, unknown> = {};
    if (newTicker !== oldTicker) idSet.ticker = newTicker;
    if (patch.quoteSource) idSet.quoteSource = patch.quoteSource;
    // A fund stated on these rows named a fund under the old code (ADR 0007).
    if (
      tickerKey(newTicker) !== tickerKey(oldTicker) ||
      (patch.quoteSource && patch.quoteSource !== "thai_mutual_fund")
    ) {
      idSet.fundProjId = null;
      idSet.fundClassName = null;
    }
    if (patch.englishName !== undefined) idSet.englishName = patch.englishName;
    if (patch.source !== undefined) idSet.source = patch.source;
    // The position's rows, found before the identity update can change their code.
    const mineIds = positionRowIds(h);
    const mine = inArray(transactions.id, mineIds.length > 0 ? mineIds : [-1]);
    if (Object.keys(idSet).length > 0) db.update(transactions).set(idSet).where(mine).run();

    // 2. Position change → edit the single backing event, else append a snapshot.
    if (numChanged(patch.units, curUnits) || numChanged(patch.avgCost, curAvg)) {
      const newUnits = patch.units ?? curUnits;
      const newAvg = patch.avgCost !== undefined ? patch.avgCost : curAvg;
      const events = db
        .select()
        .from(transactions)
        .where(mine)
        .orderBy(transactions.tradeDate, transactions.id)
        .all();
      if (events.length === 1) {
        const e = events[0];
        const isSnapshot = e.kind === "snapshot";
        db.update(transactions)
          .set({
            units: newUnits,
            pricePerUnit: newAvg,
            // A snapshot moves no cash; a single opening/buy carries the cost out.
            amount: isSnapshot ? 0 : newAvg != null ? -(newUnits * newAvg) : 0,
            updatedAt: now,
          })
          .where(eq(transactions.id, e.id))
          .run();
      } else {
        db.insert(transactions)
          .values({
            bucketId,
            ticker: newTicker,
            englishName: patch.englishName ?? h.englishName,
            quoteSource: patch.quoteSource ?? h.quoteSource,
            kind: "snapshot",
            tradeDate: today(),
            units: newUnits,
            pricePerUnit: newAvg,
            amount: 0,
            fee: null,
            tradeCurrency: "THB",
            fxToThb: 1,
            importBatchId: "edit-snapshot",
            ...stated,
          })
          .run();
      }
    }

    // 3. Rename the row BEFORE rebuild so the projection matches it (keeps id + metadata).
    if (newTicker !== oldTicker) {
      // Its key is the old code: clear it, so the rebuild matches the row by its new code.
      // Another code can be another fund, so the anchor goes too; the fold writes it back.
      const recoded = tickerKey(newTicker) !== tickerKey(oldTicker);
      db.update(holdings)
        .set({
          ticker: newTicker,
          positionKey: null,
          ...(recoded ? { catalogProjId: null, catalogClassName: null, catalogIsin: null } : {}),
        })
        .where(eq(holdings.id, id))
        .run();
      // Cascade the cash Purpose (#149): an earmark is keyed by (bucketId, ticker), so a
      // rename must move it to the new name — same cascade the ledger does — or the
      // account's Investable/Reserved designation would orphan.
      db.update(earmarks)
        .set({ ticker: newTicker, updatedAt: now })
        .where(onAccount(bucketId, oldTicker))
        .run();
    }

    // 4. Metadata onto the row.
    const meta = pickMetadata(patch as unknown as Record<string, unknown>);
    // Cash has no expense ratio — the edit form carries a numeric `ter` (0), which
    // would otherwise persist and render "TER 0.00%" on the row. Force it null (#149).
    if ((patch.quoteSource ?? h.quoteSource) === "cash") meta.ter = null;
    if (Object.keys(meta).length > 0) {
      db.update(holdings)
        .set({ ...meta, updatedAt: now })
        .where(eq(holdings.id, id))
        .run();
    }

    // 5. One rebuild reconciles the row set; the position is folded on read.
    rebuildHoldingsForBucket(bucketId);
    let updated = db.select().from(holdings).where(eq(holdings.id, id)).get();
    if (!updated) {
      // The new code is one the portfolio already holds: the two are one position now,
      // under the row that had it.
      if (patch.noTarget ?? h.noTarget) markHoldingsOf(mineIds);
      const moved = db.select({ id: transactions.id }).from(transactions).where(mine).get();
      updated = moved && holdingOfRow(bucketId, moved.id);
    }
    return updated ? withFoldedPosition(updated) : undefined;
  }, WRITE_FIRST);
}

/**
 * Delete a holding by removing its backing ledger events, then rebuilding (which
 * drops the now-empty position). Returns false if the id doesn't exist.
 */
export function deleteHoldingViaLedger(id: number): boolean {
  const db = getDb();
  // Atomic: ledger delete + rebuild + defensive row drop commit or roll back together
  // (precious app.db). The inner rebuild nests as a savepoint.
  return db.transaction(() => {
    const h = currentRow(id);
    if (!h) return false;
    db.delete(transactions).where(positionRows(h)).run();
    // Cascade the cash Purpose: an earmark is keyed by (bucketId, ticker), so
    // deleting the account must drop its earmark too — or it orphans and would
    // re-attach if the same name is re-added (mirrors editHoldingViaLedger's rename
    // cascade, which the delete path previously forgot).
    db.delete(earmarks).where(onAccount(h.bucketId, h.ticker)).run();
    rebuildHoldingsForBucket(h.bucketId);
    // Defensive: if the holding had no ledger events at all (legacy row), drop it.
    db.delete(holdings).where(eq(holdings.id, id)).run();
    return true;
  }, WRITE_FIRST);
}

/** The closed fund a custom (`manual`) holding is bound to, so it gets that fund's
 * price like any promoted one. Its code now belongs to another fund. */
function ownClosedFund(h: HoldingRow): CatalogSymbol | null {
  if (h.quoteSource !== "manual" || !h.catalogProjId || !h.catalogClassName) return null;
  return {
    projId: h.catalogProjId,
    className: h.catalogClassName,
    currentTicker: h.ticker,
    isin: h.catalogIsin,
  };
}

/**
 * Reconcile holdings against the live catalog (#235) — the seamless no-data → data
 * transition. A custom (`manual`) holding whose ticker has since JOINED the catalog
 * (a fund newly listed, or a crawl that finally reached it) is promoted to
 * `thai_mutual_fund` so it starts pricing automatically, with no re-create; and any
 * holding whose catalog anchor is missing/stale is (re)bound from its current
 * ticker. Routing lives on both the ledger and the holdings row, so the source
 * upgrade is written to both. Idempotent — a second run finds nothing to do.
 *
 * Run after the nightly catalog refresh. macrotide is MULTI-USER in prod: as a
 * batch job (no request context) this intentionally sweeps EVERY user's holdings
 * — the all-users pattern, not a per-user scope. Each write stays in its own row's
 * bucket, so there is no cross-user effect. Returns the counts.
 */
export function reconcileHoldingCatalog(): { promoted: number; bound: number } {
  const db = getDb();
  // All users' holdings (multi-user prod) — a nightly batch reconciles everyone.
  const rows = db.select().from(holdings).all();
  let promoted = 0;
  let bound = 0;
  // A Thai fund's anchor follows the fold (ADR 0007): rebuilding the buckets that hold
  // one rewrites it from the catalog as it is now.
  const refold = new Set<string>();
  for (const h of rows) {
    // Cash accounts are never cataloged funds — even if a user names one like a
    // real fund code, it must not pick up catalog metadata or get promoted (#235).
    if (h.quoteSource === "cash") continue;
    if (h.quoteSource === "thai_mutual_fund") {
      refold.add(h.bucketId);
      continue;
    }
    // Resolve via the STORED ANCHOR first (resolveCatalogSymbol), so a holding that
    // was already renamed still resolves. An unbound one is bound like a new holding.
    const sc =
      (h.catalogProjId || h.catalogIsin ? resolveCatalogSymbol(h) : resolveFundToBind(h.ticker)) ??
      ownClosedFund(h);
    if (sc) {
      const anchorStale =
        h.catalogProjId !== sc.projId ||
        h.catalogClassName !== sc.className ||
        h.catalogIsin !== sc.isin;
      const promote = h.quoteSource === "manual";
      if (!anchorStale && !promote) continue;
      db.transaction(() => {
        if (promote) {
          db.update(transactions)
            .set({ quoteSource: "thai_mutual_fund" })
            .where(
              and(
                eq(transactions.bucketId, h.bucketId),
                tickerEqSql(transactions.ticker, h.ticker),
              ),
            )
            .run();
          promoted++;
          refold.add(h.bucketId);
        }
        db.update(holdings)
          .set({
            ...(promote ? { quoteSource: "thai_mutual_fund" } : {}),
            catalogProjId: sc.projId,
            catalogClassName: sc.className,
            catalogIsin: sc.isin,
            updatedAt: new Date().toISOString(),
          })
          .where(eq(holdings.id, h.id))
          .run();
        // Count a pure anchor refresh; a promotion already implies the anchor write,
        // so don't double-count it in the summary.
        if (anchorStale && !promote) bound++;
      });
      continue;
    }
    // US: a `market` holding (refresh its FIGI anchor + current symbol) or a
    // `manual` holding whose ticker now matches the US catalog (promote → market).
    if (h.quoteSource === "market" || h.quoteSource === "manual") {
      const us = resolveUsHolding({ ticker: h.ticker, catalogFigi: h.catalogFigi });
      if (!us) continue;
      const usPromote = h.quoteSource === "manual";
      const usFigi = getUsSecurityFigi(us.currentSymbol);
      const usStale = h.catalogFigi !== usFigi;
      if (!usPromote && !usStale) continue;
      db.transaction(() => {
        if (usPromote) {
          db.update(transactions)
            .set({ quoteSource: "market" })
            .where(
              and(
                eq(transactions.bucketId, h.bucketId),
                tickerEqSql(transactions.ticker, h.ticker),
              ),
            )
            .run();
          promoted++;
        }
        db.update(holdings)
          .set({
            ...(usPromote ? { quoteSource: "market" } : {}),
            ...(usFigi ? { catalogFigi: usFigi } : {}),
            updatedAt: new Date().toISOString(),
          })
          .where(eq(holdings.id, h.id))
          .run();
        if (usStale && !usPromote) bound++;
      });
    }
  }
  const anchorOfRow = (h: HoldingRow) =>
    `${h.positionKey} ${h.catalogProjId} ${h.catalogClassName} ${h.catalogIsin}`;
  for (const bucketId of refold) {
    const before = new Map(
      db
        .select()
        .from(holdings)
        .where(eq(holdings.bucketId, bucketId))
        .all()
        .map((h) => [h.id, anchorOfRow(h)]),
    );
    rebuildHoldingsForBucket(bucketId);
    for (const h of db.select().from(holdings).where(eq(holdings.bucketId, bucketId)).all())
      if (h.quoteSource === "thai_mutual_fund" && before.get(h.id) !== anchorOfRow(h)) bound++;
  }
  return { promoted, bound };
}

/**
 * Build the `opening` ledger anchor that reproduces a snapshot holding — used by
 * the seeds and the prod backfill so an existing/seeded holding becomes a
 * first-class ledger event. A holding with no avg cost becomes an UNCOSTED
 * opening (cost basis unknown; gains degrade gracefully).
 */
export function openingFromHolding(
  h: Pick<
    Holding,
    | "bucketId"
    | "ticker"
    | "englishName"
    | "quoteSource"
    | "units"
    | "avgCost"
    | "source"
    | "acquiredOn"
    | "createdAt"
  >,
  importBatchId = "backfill-opening",
): TransactionInsert {
  const tradeDate = h.acquiredOn ?? h.createdAt.slice(0, 10);
  const costed = h.avgCost != null;
  return {
    bucketId: h.bucketId,
    ticker: h.ticker,
    englishName: h.englishName,
    quoteSource: h.quoteSource,
    kind: "opening",
    tradeDate,
    units: h.units,
    pricePerUnit: h.avgCost ?? null,
    amount: costed ? -(h.units * (h.avgCost as number)) : 0,
    fee: null,
    tradeCurrency: "THB",
    fxToThb: 1,
    source: h.source ?? null,
    importBatchId,
  };
}

/** The holdings metadata rows of these (caller-owned) buckets, as stored. */
export function holdingRowsForBuckets(bucketIds: string[]): HoldingRow[] {
  if (bucketIds.length === 0) return [];
  return getDb().select().from(holdings).where(inArray(holdings.bucketId, bucketIds)).all();
}

/**
 * Put holdings metadata rows back exactly as a snapshot recorded them, after a
 * ledger restore (undo) rebuilt the projection: a rebuild recreates a dropped
 * ticker's row with defaults, losing what the user had set (asset class,
 * region, fee, names, catalog link). A snapshot replaces only a row the
 * rebuild just made: if its bucket and ticker already had a row in `keepIds`
 * (one that existed before the restore, which the user may have edited since),
 * that row stays and the snapshot is skipped. Only rows in caller-owned
 * buckets; returns false (writing nothing) otherwise.
 */
export function restoreHoldingRows(
  rows: HoldingRow[],
  ownedBucketIds: string[],
  keepIds: ReadonlySet<number>,
): boolean {
  if (rows.length === 0) return true;
  if (!rows.every((r) => ownedBucketIds.includes(r.bucketId))) return false;
  const db = getDb();
  db.transaction((tx) => {
    for (const row of rows) {
      const current = tx
        .select({ id: holdings.id, ticker: holdings.ticker })
        .from(holdings)
        .where(eq(holdings.bucketId, row.bucketId))
        .all()
        .filter((h) => tickerKey(h.ticker) === tickerKey(row.ticker));
      if (current.some((h) => keepIds.has(h.id))) continue;
      for (const h of current) tx.delete(holdings).where(eq(holdings.id, h.id)).run();
      // Ids are AUTOINCREMENT and never reused, so the snapshot's id is free.
      tx.insert(holdings).values(row).run();
    }
  });
  return true;
}
