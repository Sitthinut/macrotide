import "server-only";
// compare_funds: the same stored facts for several Thai fund classes, side by side, so an
// agent can choose between them without searching the web. Read only, catalog data only.
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  allInText,
  CLASS_ACCESS_NOTE,
  FX_HEDGING_LABEL,
  HEDGING_COST_NOTE,
  hedgingCostNote,
  pct,
} from "@/lib/advisor/shape";
import { fundRow } from "@/lib/advisor/tools";
import {
  byAllInCost,
  COST_SOURCES,
  type Dated,
  type FeeRank,
  type FundFacts,
  feeRanks,
  getFundFacts,
  isRankable,
  statedStyle,
} from "@/lib/db/queries/fund-facts";
import {
  resolveFundClass,
  type ShareClassListItem,
  sharedCodes,
  similarCandidates,
} from "@/lib/db/queries/funds";
import { listShareClassesByProjs } from "@/lib/db/queries/share-classes";
import { fundNameKey } from "@/lib/market/fund-names";
import { tickerKey } from "@/lib/market/sources";

/** Enough for a real shortlist, and few enough to read. */
export const MAX_COMPARED = 8;

const FACT_NOTES = {
  source: "Thai SEC open data (fund factsheets and daily NAV), unless a field says otherwise.",
  unknown: "null means the figure isn't published or can't be told from a placeholder, not zero.",
  stale: "stale: true marks a figure over half a year old.",
  returns:
    "After fees. 3- and 5-year figures are per year. Past returns don't predict future ones.",
  feeRank:
    "By the class's own fee, before any master fund's fee, among classes sold to the public.",
  hedging: HEDGING_COST_NOTE,
} as const;

interface Compared {
  item: ShareClassListItem;
  facts: FundFacts;
  rank: FeeRank;
  /** What the reader must know about how the code was read. */
  notes: string[];
}

/** Resolve what was typed to share classes, each once, and say what each code turned out to be. */
function readFunds(codes: readonly string[]): { funds: Compared[]; notFound: string[] } {
  const notFound: string[] = [];
  const picked = new Map<string, { item: ShareClassListItem; code: string; assumed: boolean }>();
  for (const code of codes) {
    const held = resolveFundClass({ ticker: code });
    if (!held) notFound.push(code);
    else if (!picked.has(held.item.ticker)) picked.set(held.item.ticker, { ...held, code });
  }
  const items = [...picked.values()].map((p) => p.item);
  const facts = getFundFacts(items, listShareClassesByProjs(items.map((i) => i.projId)));
  const ranks = feeRanks(items, similarCandidates);
  const reused = sharedCodes([...picked.values()].map((p) => tickerKey(p.code)));

  const funds: Compared[] = [];
  for (const { item, code, assumed } of picked.values()) {
    const f = facts.get(item.ticker);
    const rank = ranks.get(item.ticker);
    if (!f || !rank) continue;
    const notes: string[] = [];
    if (assumed)
      notes.push(
        `${code} has several share classes with their own fees; these are ${item.ticker}'s. Pass an exact class code for another.`,
      );
    if (f.closed)
      notes.push(
        `This fund is closed${f.closed.on ? ` (${f.closed.on})` : ""}: it can't be bought, and any figures are its last ones.`,
      );
    if (reused.has(tickerKey(code)))
      notes.push(
        `More than one fund has used the code ${code}. These facts are the ${f.closed ? "closed" : "live"} fund's${f.startedOn ? `, started ${f.startedOn}` : ""}, and nothing here is the other's.`,
      );
    funds.push({
      item,
      facts: f,
      notes,
      rank: f.closed ? { position: null, group: null, reason: "the fund is closed" } : rank,
    });
  }
  return { funds, notFound };
}

interface Difference {
  what: string;
  same: boolean;
  values: Record<string, string>;
}

/** How a fund is run, in words; "style not stated" where the SEC data doesn't say. */
function styleText(f: Compared): string {
  const style = statedStyle(f.item.managementStyle);
  return style === "active"
    ? "actively managed"
    : style === "index"
      ? "index fund"
      : (style ?? "style not stated");
}

/** What the funds track or hold, field by field: alike or not. Unknown is never "alike". */
function compareExposure(funds: readonly Compared[]): Difference[] {
  if (funds.length < 2) return [];
  const row = (
    what: string,
    show: (f: Compared) => string | null,
    key: (f: Compared) => string | null = show,
  ): Difference => {
    const keys = funds.map(key);
    return {
      what,
      same: keys.every((k) => k != null && k === keys[0]),
      values: Object.fromEntries(funds.map((f) => [f.item.ticker, show(f) ?? "not known"])),
    };
  };
  const rows = [
    row("index tracked", (f) =>
      statedStyle(f.item.managementStyle) === "active"
        ? "none (actively managed)"
        : (f.facts.tracks?.name ?? null),
    ),
    row(
      "master fund",
      (f) => (f.item.isFeederFund ? f.item.feederMasterFund : "none"),
      (f) => (f.item.isFeederFund ? fundNameKey(f.item.feederMasterFund) || null : "none"),
    ),
    row("asset class", (f) => f.item.assetClass),
    row("region", (f) => f.item.regionFocus ?? null),
    // An empty sector is "diversified or not stated", so it is shown but proves nothing.
    row("sector", (f) => f.item.sectorFocus ?? "none stated"),
    row("currency hedging", (f) =>
      f.item.investRegion === "domestic"
        ? "no foreign investment"
        : (f.item.fxHedgingPolicy ?? null),
    ),
    row("tax wrapper", (f) => f.item.taxIncentiveType ?? "none"),
    row("dividends", (f) => f.item.distributionPolicy),
  ];
  return rows;
}

// ─── text ────────────────────────────────────────────────────────────────────

const old = (f: { stale?: true } | null) => (f?.stale ? ", out of date" : "");
const on = (f: { asOf: string | null; stale?: true }) =>
  f.asOf ? ` (${f.asOf}${old(f)})` : " (date not known)";
const thb = (n: number) =>
  n >= 1e9
    ? `฿${(n / 1e9).toFixed(1)}bn`
    : n >= 1e6
      ? `฿${(n / 1e6).toFixed(1)}m`
      : `฿${Math.round(n).toLocaleString("en-US")}`;
/** One decimal, or two for a figure that would round to nothing. */
const one = (n: number | null) =>
  n == null
    ? "n/a"
    : `${n < 0 ? "−" : ""}${Math.abs(n).toFixed(n !== 0 && Math.abs(n) < 0.1 ? 2 : 1)}%`;
const charged = (n: number | null) => (n == null ? "not known" : n === 0 ? "none" : pct(n));

function rankText(r: FeeRank): string {
  if (r.position == null) return `Fee rank: none, ${r.reason}.`;
  return (
    `Fee rank: ${r.position} of ${r.of} by own fee, 1 being the lowest${r.tied > 0 ? ` (${r.tied} more on the same fee)` : ""}, ` +
    `among ${r.group}; ${r.funds} funds, median ${pct(r.medianPct)}.`
  );
}

function costText(f: FundFacts): string {
  const c = f.cost;
  if (c.ownFeePct == null) return "Cost: own yearly fee not published, so no all-in cost.";
  const from = [
    c.ownFeeAsOf ? `own fee as of ${c.ownFeeAsOf}` : null,
    c.masterFee?.filedOn ? `master's prospectus filed ${c.masterFee.filedOn}` : null,
  ].filter(Boolean);
  const extra = allInText({ ...c, stale: false });
  return `Cost: ${pct(c.ownFeePct)} a year own fee${extra ? `, ${extra}` : ", which is the all-in cost"}${
    from.length ? ` (${from.join(", ")}${c.stale ? ", out of date" : ""})` : ""
  }.`;
}

function hedgingText(f: FundFacts): string | null {
  if (!f.hedging.policy) return null;
  const label = (FX_HEDGING_LABEL[f.hedging.policy] ?? FX_HEDGING_LABEL.unknown).replace(
    /^currency: /,
    "",
  );
  const ratio = f.hedging.ratioPct;
  return `Currency: ${label}${ratio ? `; ${Math.round(ratio.value)}% hedged${on(ratio)}` : "; hedged share not published"}.`;
}

function returnsText(f: FundFacts): string {
  const r = f.returns;
  if (!r) return "Returns: none published for 1, 3 or 5 years.";
  const line = (x: { y1: number | null; y3: number | null; y5: number | null }) =>
    `${one(x.y1)} / ${one(x.y3)} / ${one(x.y5)}`;
  return `Returns 1 / 3 / 5 years, per year${on(r)}: ${line(r.fund)}; its benchmark ${line(r.benchmark)}.`;
}

function riskText(f: FundFacts): string {
  const figure = (d: Dated<number> | null, show: (n: number) => string) =>
    d ? `${show(d.value)}${on(d)}` : "not published";
  return `Largest fall in up to 5 years: ${figure(f.maxDrawdownPct, one)}. Tracking error: ${figure(f.trackingErrorPct, pct)}.`;
}

function buyingText(f: FundFacts): string {
  const t = f.tradingFees;
  const m = f.minimums;
  const money = (n: number | null) =>
    n == null
      ? "not reported"
      : n === 0
        ? "no minimum"
        : `${n.toLocaleString("en-US")} ${m?.currency ?? ""}`.trim();
  return [
    t
      ? `Buy fee ${charged(t.buyPct)}, sell fee ${charged(t.sellPct)}${on(t)}.`
      : "Buy and sell fees not published.",
    !m
      ? "Minimum purchase not published."
      : m.first === 0 && m.next === 0
        ? `No minimum purchase${on(m)}.`
        : `Minimum first purchase ${money(m.first)}, then ${money(m.next)}${on(m)}.`,
  ]
    .filter(Boolean)
    .join(" ");
}

function sizeText(f: FundFacts): string {
  const parts = [
    f.classSizeThb
      ? `class ${thb(f.classSizeThb.value)}${on(f.classSizeThb)}`
      : "class size not known",
    f.fundSizeThb && f.classSizeThb && thb(f.fundSizeThb.value) !== thb(f.classSizeThb.value)
      ? `whole fund ${thb(f.fundSizeThb.value)}`
      : null,
    f.startedOn ? `fund registered ${f.startedOn} (${f.ageYears} years)` : "start date not known",
  ];
  return `Size and age: ${parts.filter(Boolean).join(", ")}.`;
}

function fundText({ item, facts, rank, notes }: Compared): string {
  const row = fundRow(item);
  const what = facts.tracks
    ? `tracks ${facts.tracks.name}${facts.tracks.covers ? `: ${facts.tracks.covers}` : ""}`
    : `${styleText({ item, facts, rank, notes })}, ${
        facts.benchmarks.length > 0
          ? `benchmark: ${facts.benchmarks.slice(0, 3).join("; ")}`
          : "no benchmark stated"
      }`;
  const who = [row.availability, row.classNote].filter(Boolean).join("; ");
  return [
    `## ${item.ticker}${row.englishName ? `: ${row.englishName}` : ""}`,
    ...notes,
    `Holds: ${what}.${item.isFeederFund ? ` Invests through ${item.feederMasterFund}.` : ""}`,
    costText(facts),
    buyingText(facts),
    rankText(rank),
    hedgingText(facts),
    returnsText(facts),
    riskText(facts),
    sizeText(facts),
    who ? `Who can buy: ${who}.` : null,
  ]
    .filter(Boolean)
    .join("\n");
}

function costOrder(funds: readonly Compared[]) {
  const sorted = funds
    .filter((f) => !f.facts.closed)
    .sort((a, b) => byAllInCost(a.facts.cost, b.facts.cost));
  const ranked = sorted.filter((f) => isRankable(f.facts.cost));
  const why = (f: Compared) => {
    const c = f.facts.cost;
    if (c.status === "own-fee-unknown") return "its own fee isn't published";
    if (c.status === "master-fee-unknown") return "its master fund's fee isn't known";
    if (c.status === "held-funds-fees-unknown")
      return "the fees of any funds it holds aren't known";
    return "its fee is out of date";
  };
  return {
    lowestFirst: ranked.map((f) => ({
      abbr: f.item.ticker,
      totalPct: f.facts.cost.totalPct as number,
    })),
    notRanked: sorted
      .filter((f) => !isRankable(f.facts.cost))
      .map((f) => ({ abbr: f.item.ticker, reason: why(f) })),
  };
}

/** The dates the compared returns end on; more than one means they cover different spans. */
const returnDates = (funds: readonly Compared[]) =>
  [...new Set(funds.flatMap((f) => (f.facts.returns?.asOf ? [f.facts.returns.asOf] : [])))].sort();

function summaryText(
  funds: readonly Compared[],
  order: ReturnType<typeof costOrder>,
  differences: readonly Difference[],
  notFound: readonly string[],
): string {
  const lines: string[] = [];
  if (funds.length > 1) {
    if (order.lowestFirst.length > 0)
      lines.push(
        `All-in cost, lowest first: ${order.lowestFirst.map((o) => `${o.abbr} ${pct(o.totalPct)}`).join(", ")}.`,
      );
    if (order.notRanked.length > 0)
      lines.push(
        `Not ranked on cost: ${order.notRanked.map((o) => `${o.abbr} (${o.reason})`).join(", ")}.`,
      );
    const dates = returnDates(funds);
    if (dates.length > 1)
      lines.push(
        `Returns end on different dates (${dates.join(", ")}), so they don't compare like for like.`,
      );
    const alike = differences.filter((d) => d.same);
    const apart = differences.filter((d) => !d.same);
    if (alike.length > 0)
      lines.push(
        `The same for all: ${alike.map((d) => `${d.what} ${Object.values(d.values)[0]}`).join(", ")}.`,
      );
    for (const d of apart)
      lines.push(
        `Differs or not known, ${d.what}: ${Object.entries(d.values)
          .map(([code, v]) => `${code} ${v}`)
          .join("; ")}.`,
      );
  }
  if (notFound.length > 0)
    lines.push(
      `Not in the catalog: ${notFound.join(", ")}. Look the code up with find_funds and a query.`,
    );
  return [
    lines.join("\n"),
    ...funds.map(fundText),
    hedgingCostNote(
      funds.map((f) => (f.item.investRegion === "domestic" ? null : f.item.fxHedgingPolicy)),
    ),
    CLASS_ACCESS_NOTE,
  ]
    .filter(Boolean)
    .join("\n\n");
}

type ToolResult = {
  content: { type: "text"; text: string }[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

export function registerCompareTool(
  server: McpServer,
  inCtx: <T>(fn: () => T | Promise<T>) => Promise<T>,
  render: (
    output: Record<string, unknown>,
    detail: "summary" | "full" | undefined,
    summary: string,
    next: string[],
  ) => ToolResult,
  errorResult: (e: unknown) => ToolResult,
): void {
  server.registerTool(
    "compare_funds",
    {
      title: "Compare funds",
      description:
        "The stored facts of one to eight Thai fund share classes, side by side: all-in yearly " +
        "cost (own fee plus the master fund's, where known), buy and sell fees, fee rank among " +
        "similar classes, currency hedging, 1-, 3- and 5-year returns next to the benchmark's, " +
        "largest fall, tracking error, size, age, minimum purchase, any stated limit on who can " +
        "buy, and what differs in what they track or hold. Each figure carries its date. Use it " +
        "after find_funds to choose between a few, or with one code for that fund's full facts. " +
        "What isn't published is said to be so: pass that on, never fill it in or call such a " +
        "fund cheap.",
      inputSchema: z.object({
        codes: z
          .array(z.string().trim().min(1).max(64))
          .min(1)
          .max(MAX_COMPARED)
          .describe(
            "Share-class codes as find_funds gives them (e.g. ['EXAMPLE-FUND-A', 'EXAMPLE-FUND-B']). " +
              "Classes of one fund charge different fees, so pass the exact class.",
          ),
        detail: z
          .enum(["summary", "full"])
          .optional()
          .describe(
            "'summary' (default): compact text. 'full': every field as structured data, with sources, fee ceilings and top holdings.",
          ),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ codes, detail }) => {
      try {
        return await inCtx(() => {
          const { funds, notFound } = readFunds(codes);
          if (funds.length === 0)
            throw new Error(
              `No fund in the catalog has the code ${notFound.join(", ")}. Look it up with find_funds and a query.`,
            );
          const order = costOrder(funds);
          const differences = compareExposure(funds);
          const output = {
            count: funds.length,
            notFound,
            costOrder: order,
            differences,
            returnsEndOn: returnDates(funds),
            funds: funds.map(({ item, facts, rank, notes }) => {
              const { allInCost: _inFacts, ...row } = fundRow(item);
              return { ...row, notes, ...facts, feeRank: rank };
            }),
            sources: COST_SOURCES,
            notes: FACT_NOTES,
          };
          return render(output, detail, summaryText(funds, order, differences, notFound), [
            "find_cheaper_alternatives with one of these codes for lower-fee peers",
          ]);
        });
      } catch (e) {
        return errorResult(e);
      }
    },
  );
}
