// Compares the fee Macrotide gives for each fund class with the total expenses printed in
// the fund's published factsheet, and lists the ones that differ.
//
// Usage:
//   npm run check:fund-fees [-- --all] [-- --max-age=20] [-- --json=out.json] [-- --offline]
//
//   default      RMF and index funds. --all checks every open-ended active fund.
//   --max-age=N  Fetch a cached factsheet again after N days (default 20; they are monthly).
//   --offline    Use only the factsheets already cached.
//
// Macrotide's fee (terPct) comes from the SEC's structured fee feed. The factsheet PDF is
// the document investors read, filed by the fund company beside that feed, so the two can
// disagree: this catches a fee on the wrong class, a maximum shown as the charge, a stale
// row, and a feed that was filed wrong. It can't catch an error the fund company made in
// both, because no third source has these figures.
//
// Reads MARKET_DB_PATH (opening a database also migrates it, so point this at a copy) and
// needs `pdftotext` (Poppler). Factsheets are cached in tmp/factsheets.

import { execFile } from "node:child_process";
import { existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { and, desc, eq, inArray, isNull } from "drizzle-orm";
import { getMarketDb } from "../lib/db/context";
import { findFundOptions, type ShareClassListItem } from "../lib/db/queries/funds";
import { listShareClassesByProjs } from "../lib/db/queries/share-classes";
import { fundFactsheetUrls, fundFees } from "../lib/db/schema";
import { type FactsheetExpense, readFactsheetExpenses } from "../lib/market/factsheet-fees";
import { TER_FEE_TYPE } from "../lib/market/fund-fees";

const run = promisify(execFile);
const CACHE_DIR = "tmp/factsheets";
const DOWNLOADS_AT_ONCE = 3;
const PAUSE_MS = 500;
/** Fees further apart than this many percentage points are listed. */
export const TOLERANCE_PP = 0.05;

export interface CliArgs {
  all: boolean;
  offline: boolean;
  maxAgeDays: number;
  json: string | null;
}

export function parseArgs(argv: string[]): CliArgs {
  const value = (name: string) =>
    argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
  const age = Number(value("max-age"));
  return {
    all: argv.includes("--all"),
    offline: argv.includes("--offline"),
    maxAgeDays: Number.isFinite(age) && age > 0 ? age : 20,
    json: value("json") || null,
  };
}

/** The SEC feed row a class's fee came from. */
export interface FeedFee {
  chargedPct: number | null;
  maxPct: number | null;
  from: string;
}

export type FeeCheck =
  | { result: "unchecked"; reason: string }
  | {
      result: "match" | "differs";
      diffPp: number;
      cause: string | null;
      factsheet: FactsheetExpense;
    };

/** One class's fee against its factsheet. Pure, so the rules can be tested. */
export function checkFee(
  terPct: number | null,
  feed: FeedFee | undefined,
  sheets: FactsheetExpense[],
  className: string,
): FeeCheck {
  if (terPct == null) {
    const printed = sheets.some((s) => s.className === className && s.chargedPct != null);
    return {
      result: "unchecked",
      reason: printed
        ? "Macrotide has no fee for it, though the factsheet prints one"
        : "Macrotide has no fee for it",
    };
  }
  if (sheets.length === 0)
    return { result: "unchecked", reason: "no total expense line in the factsheet" };
  const own = sheets.filter((s) => s.className === className);
  if (own.length === 0)
    return { result: "unchecked", reason: "its class is not named in the factsheet" };
  const priced = own.filter((s) => s.chargedPct != null);
  if (priced.length === 0)
    return { result: "unchecked", reason: "the factsheet prints no charged total" };
  // A page can print the table twice; two different totals can't be told apart.
  if (new Set(priced.map((s) => s.chargedPct)).size > 1)
    return { result: "unchecked", reason: "the factsheet prints several totals for it" };

  const factsheet = priced[0];
  const diffPp = Math.round((terPct - (factsheet.chargedPct as number)) * 10_000) / 10_000;
  if (Math.abs(diffPp) <= TOLERANCE_PP) return { result: "match", diffPp, cause: null, factsheet };
  const cause = !feed?.chargedPct
    ? "the feed has no charged fee, so the maximum stands in"
    : factsheet.asOf && factsheet.asOf > feed.from
      ? "the factsheet is newer than the feed"
      : factsheet.asOf && factsheet.asOf < feed.from
        ? "the factsheet is older than the feed"
        : "the feed and the factsheet disagree for the same date";
  return { result: "differs", diffPp, cause, factsheet };
}

const pdfPath = (projId: string) => join(CACHE_DIR, `${projId}.pdf`);

async function download(urls: Map<string, string>, maxAgeDays: number): Promise<void> {
  const stale = [...urls].filter(([projId]) => {
    const path = pdfPath(projId);
    return !existsSync(path) || Date.now() - statSync(path).mtimeMs > maxAgeDays * 86_400_000;
  });
  console.log(`Fetching ${stale.length} factsheet(s); ${urls.size - stale.length} cached.`);
  let next = 0;
  const worker = async () => {
    while (next < stale.length) {
      const [projId, url] = stale[next++];
      try {
        const res = await fetch(url, { signal: AbortSignal.timeout(60_000) });
        if (res.ok) writeFileSync(pdfPath(projId), Buffer.from(await res.arrayBuffer()));
        else console.warn(`  ${projId}: HTTP ${res.status}`);
      } catch (err) {
        console.warn(`  ${projId}: ${err instanceof Error ? err.message : String(err)}`);
      }
      await new Promise((r) => setTimeout(r, PAUSE_MS));
    }
  };
  await Promise.all(Array.from({ length: DOWNLOADS_AT_ONCE }, worker));
}

/** The factsheet's text, or null when the file is missing or unreadable. */
async function factsheetText(projId: string): Promise<string | null> {
  if (!existsSync(pdfPath(projId))) return null;
  try {
    const { stdout } = await run("pdftotext", ["-layout", pdfPath(projId), "-"], {
      maxBuffer: 64 * 1024 * 1024,
    });
    return stdout.trim() ? stdout : null;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT")
      throw new Error("pdftotext not found: install Poppler (brew install poppler)");
    return null;
  }
}

/** The feed row behind each class's fee: the open period, else the latest one. */
function feedFees(projIds: string[]): Map<string, FeedFee> {
  const out = new Map<string, FeedFee>();
  const rows = getMarketDb()
    .select()
    .from(fundFees)
    .where(and(inArray(fundFees.projId, projIds), eq(fundFees.feeType, TER_FEE_TYPE)))
    .orderBy(desc(isNull(fundFees.periodEnd)), desc(fundFees.periodStart))
    .all();
  for (const r of rows) {
    const key = `${r.projId}:${r.fundClassName}`;
    if (!out.has(key))
      out.set(key, {
        chargedPct: r.actualRatePct || null,
        maxPct: r.rateCeilingPct || null,
        from: r.periodStart,
      });
  }
  return out;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const limit = Number.MAX_SAFE_INTEGER;
  const options = args.all
    ? findFundOptions({ limit })
    : [
        ...findFundOptions({ indexOnly: true, limit }),
        ...findFundOptions({ taxIncentive: "RMF", limit }),
      ];
  const classes = new Map<string, ShareClassListItem>();
  for (const o of options)
    for (const c of [o, ...o.otherClasses]) classes.set(`${c.projId}:${c.className}`, c);
  const projIds = [...new Set([...classes.values()].map((c) => c.projId))];

  const urls = new Map(
    getMarketDb()
      .select({ projId: fundFactsheetUrls.projId, url: fundFactsheetUrls.pdfFactsheet })
      .from(fundFactsheetUrls)
      .where(inArray(fundFactsheetUrls.projId, projIds))
      .all()
      .flatMap((r) => (r.url ? [[r.projId, r.url] as const] : [])),
  );
  mkdirSync(CACHE_DIR, { recursive: true });
  if (!args.offline) await download(urls, args.maxAgeDays);

  const classNames = new Map(
    [...listShareClassesByProjs(projIds)].map(([id, cs]) => [id, cs.map((c) => c.className)]),
  );
  const feed = feedFees(projIds);
  const sheets = new Map<string, FactsheetExpense[] | null>();
  let next = 0;
  const reader = async () => {
    while (next < projIds.length) {
      const id = projIds[next++];
      const text = await factsheetText(id);
      sheets.set(
        id,
        text === null ? null : readFactsheetExpenses(text, classNames.get(id) ?? ["main"]),
      );
    }
  };
  await Promise.all(Array.from({ length: 6 }, reader));

  const rows = [...classes].map(([key, c]) => {
    const sheet = sheets.get(c.projId);
    const check: FeeCheck = sheet
      ? checkFee(c.ter, feed.get(key), sheet, c.className)
      : { result: "unchecked", reason: "no readable factsheet file" };
    return {
      code: c.ticker,
      projId: c.projId,
      terPct: c.ter,
      feed: feed.get(key) ?? null,
      ...check,
    };
  });

  const checked = rows.filter((r) => r.result !== "unchecked");
  const differs = rows.flatMap((r) => (r.result === "differs" ? [r] : []));
  const tally = (labels: string[]) => {
    const n = new Map<string, number>();
    for (const l of labels) n.set(l, (n.get(l) ?? 0) + 1);
    return [...n].sort((a, b) => b[1] - a[1]);
  };

  console.log(`\n${rows.length} classes of ${projIds.length} funds; checked ${checked.length}.`);
  console.log(
    `Within ${TOLERANCE_PP} pp: ${checked.length - differs.length}. Differ: ${differs.length}.`,
  );
  console.log("\nNot checked:");
  for (const [reason, n] of tally(
    rows.flatMap((r) => (r.result === "unchecked" ? [r.reason] : [])),
  ))
    console.log(`  ${n}  ${reason}`);
  for (const [cause, n] of tally(differs.map((d) => d.cause ?? ""))) {
    console.log(`\n${n} differ: ${cause}`);
    for (const d of differs
      .filter((x) => x.cause === cause)
      .sort((a, b) => Math.abs(b.diffPp) - Math.abs(a.diffPp)))
      console.log(
        `  ${d.code.padEnd(24)} Macrotide ${String(d.terPct).padEnd(8)} factsheet ${String(
          d.factsheet.chargedPct,
        ).padEnd(8)} (${d.factsheet.asOf ?? "no date"}; feed from ${d.feed?.from ?? "none"})`,
      );
  }
  if (args.json) {
    writeFileSync(args.json, JSON.stringify(rows, null, 1));
    console.log(`\nWrote every row to ${args.json}`);
  }
}

// Run only when invoked directly, so tests can import the rules above.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  void main().catch((err) => {
    console.error("Error:", err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
