// Which index a passive fund tracks, exactly. Pure, no DB.
//
// `fund_catalog.index_family` answers a looser question: it is the first index name
// found in a fund's benchmark or master, so an equal-weight, a momentum and a sector
// fund all sit in the "S&P 500" family. They don't hold the same thing, so a fee
// comparison needs the exact index. Here the evidence is the master fund's name (a
// feeder tracks what its master tracks) or the declared benchmark. The index name, the
// issuer and the fund-structure words are taken out, and whatever is left names a
// variant ("S&P 500 Momentum"). An unknown word therefore separates two funds that may
// be alike, and never joins two that differ.

import { isIndexStyle } from "./fund-classify";

interface IndexDef {
  name: string;
  re: RegExp;
  /** What the index holds, in words that don't go stale. */
  covers: string;
  /** Words that add nothing for this index. */
  noise?: string[];
}

// First match wins, so a more specific index comes before the one its name contains.
const INDEXES: readonly IndexDef[] = [
  {
    name: "SET50FF",
    re: /SET\s?50\s?FF|SET\s?50 Free Float Adjusted Market Capitalization Weighted/gi,
    covers:
      "the 50 largest, most traded Thai stocks, weighted by the shares free to trade (SET50 weights by full market value)",
  },
  {
    name: "SET100FF",
    re: /SET\s?100\s?FF|SET\s?100 Free Float Adjusted Market Capitalization Weighted/gi,
    covers:
      "the 100 largest, most traded Thai stocks, weighted by the shares free to trade (SET100 weights by full market value)",
  },
  { name: "SET50", re: /SET\s?50\b/gi, covers: "the 50 largest, most traded Thai stocks" },
  { name: "SET100", re: /SET\s?100\b/gi, covers: "the 100 largest, most traded Thai stocks" },
  {
    name: "SETHD",
    re: /SETHD|SET High Dividend 30/gi,
    covers: "30 large Thai stocks with high dividend yields",
  },
  { name: "SET ESG", re: /SET ESG/gi, covers: "Thai stocks that pass the exchange's ESG rating" },
  { name: "sSET", re: /\bsSET\b/g, covers: "smaller Thai stocks outside the SET50 and SET100" },
  {
    name: "SET",
    re: /ตลาดหลักทรัพย์แห่งประเทศไทย|\bSET\b/g,
    covers: "every common stock on Thailand's main exchange",
  },
  { name: "S&P 500", re: /S\s?&\s?P\s?500/gi, covers: "about 500 large US companies" },
  {
    name: "NASDAQ-100",
    re: /NASDAQ[\s-]?100|\bQQQ\b/gi,
    covers: "the 100 largest non-financial companies on Nasdaq, mostly US technology",
  },
  {
    name: "Dow Jones",
    re: /Dow Jones Industrial Average|\bDJIA\b/gi,
    covers: "30 large US companies, weighted by share price",
  },
  { name: "Russell 2000", re: /Russell 2000/gi, covers: "about 2,000 smaller US companies" },
  {
    name: "MSCI EM ex China",
    re: /MSCI Emerging Markets ex[\s-]China/gi,
    covers: "large and mid-sized companies in emerging markets, without China",
  },
  {
    name: "MSCI India",
    re: /MSCI (Emerging Markets )?India/gi,
    covers: "large and mid-sized Indian companies",
  },
  {
    name: "MSCI EM",
    re: /MSCI Emerging Markets?/gi,
    covers: "large and mid-sized companies in emerging markets, China included",
  },
  {
    name: "FTSE Emerging Markets",
    re: /FTSE Emerging Markets?/gi,
    covers: "large and mid-sized companies in emerging markets, without South Korea",
  },
  {
    name: "MSCI AC Asia ex Japan",
    re: /MSCI (AC|All Country) Asia ex[\s-]Japan/gi,
    covers: "large and mid-sized companies in Asia, developed and emerging, without Japan",
  },
  {
    name: "MSCI AC Asia Pacific ex Japan",
    re: /MSCI AC Asia[\s-]Pacific ex[\s-]Japan/gi,
    covers: "large and mid-sized companies in Asia and Australasia, without Japan",
  },
  {
    name: "MSCI ACWI ex USA",
    re: /MSCI (ACWI|AC World|All Country World) ex[\s-]?U\.?S\.?A?\b/gi,
    covers: "large and mid-sized companies in developed and emerging markets, without the US",
  },
  {
    name: "MSCI ACWI",
    re: /MSCI (ACWI|AC World)/gi,
    covers: "large and mid-sized companies in developed and emerging markets",
  },
  {
    name: "MSCI World ex USA",
    re: /MSCI World ex[\s-]?U\.?S\.?A?\b/gi,
    covers: "large and mid-sized companies in developed markets, without the US",
  },
  {
    name: "MSCI World",
    re: /MSCI World/gi,
    covers: "large and mid-sized companies in developed markets only, no emerging markets",
  },
  // Vanguard's Total World and Total International funds don't name their index.
  {
    name: "FTSE Global All Cap ex US",
    re: /FTSE Global All[\s-]?Cap ex[\s-]?U\.?S\.?A?\b|Vanguard Total International Stock\b/gi,
    covers:
      "large, mid-sized and small companies in developed and emerging markets, without the US",
  },
  {
    name: "FTSE Global All Cap",
    re: /FTSE Global All[\s-]?Cap|Vanguard Total World Stock\b/gi,
    covers: "large, mid-sized and small companies in developed and emerging markets",
  },
  {
    name: "FTSE All-World ex US",
    re: /FTSE All[\s-]?World ex[\s-]?U\.?S\.?A?\b/gi,
    covers: "large and mid-sized companies in developed and emerging markets, without the US",
  },
  {
    name: "FTSE All-World",
    re: /FTSE All[\s-]?World/gi,
    covers: "large and mid-sized companies in developed and emerging markets",
  },
  {
    name: "MSCI China A",
    re: /MSCI China A\b/gi,
    covers: "large and mid-sized Chinese companies listed in Shanghai and Shenzhen",
  },
  { name: "MSCI China", re: /MSCI China/gi, covers: "large and mid-sized Chinese companies" },
  { name: "MSCI Japan", re: /MSCI Japan/gi, covers: "large and mid-sized Japanese companies" },
  {
    name: "MSCI Europe",
    re: /MSCI Europe/gi,
    covers: "large and mid-sized companies in developed Europe, the UK included",
  },
  { name: "Nikkei 225", re: /Nikkei[\s-]?225/gi, covers: "225 large Japanese companies" },
  { name: "TOPIX", re: /TOPIX/gi, covers: "a broad set of Japanese companies" },
  {
    name: "CSI 300",
    re: /CSI\s?300/gi,
    covers: "300 large companies listed in Shanghai and Shenzhen",
    noise: ["china"],
  },
  {
    name: "Hang Seng TECH",
    re: /Hang Seng TECH(NOLOGY)?\b/gi,
    covers: "30 large technology companies listed in Hong Kong",
  },
  {
    name: "Hang Seng China Enterprises",
    re: /Hang Seng China Enterprises?|HSCEI/gi,
    covers: "50 large mainland Chinese companies listed in Hong Kong",
  },
  { name: "Hang Seng", re: /Hang Seng/gi, covers: "large companies listed in Hong Kong" },
  { name: "VN30", re: /VN\s?30/gi, covers: "30 large companies listed in Ho Chi Minh City" },
  { name: "Nifty 50", re: /Nifty\s?50/gi, covers: "50 large Indian companies" },
  {
    name: "STOXX Europe 600",
    re: /STOXX Europe 600/gi,
    covers: "600 large, mid-sized and small European companies, the UK included",
  },
  { name: "EURO STOXX 50", re: /EURO ?STOXX 50/gi, covers: "50 large euro-area companies" },
  { name: "DAX", re: /\bDAX\b/g, covers: "40 large German companies" },
  {
    name: "Bloomberg Global Aggregate",
    re: /(Bloomberg )?Global Aggregate/gi,
    covers: "investment-grade government and company bonds worldwide",
  },
];

/** Benchmark names some callers use for an index named differently above. */
const ALIASES: Readonly<Record<string, string>> = {
  "euro stoxx": "EURO STOXX 50",
  "msci emerging markets": "MSCI EM",
  "nasdaq 100": "NASDAQ-100",
  "s&p500": "S&P 500",
  hscei: "Hang Seng China Enterprises",
};

// Issuers, fund-structure words and return conventions: none says what is held.
const NOISE = new Set(
  (
    "ishares spdr state street vanguard invesco amundi xtrackers hsbc csop chinaamc next franklin " +
    "lyxor dcvfm dcvfmvn wise sp core edge portfolio series etf etfs ucits fund funds trust index " +
    "tracker exchange traded acc dist accumulating distributing usd eur jpy hkd thb de ii class " +
    "total return returns tr tri ntr net gross daily notional price hedged unhedged the of tax in"
  ).split(" "),
);

// Thai for "index", "total return", "net" and "of", as benchmarks run them together.
const THAI_NOISE = /ชื่อกองทุนหลัก|กองทุน(รวม)?|ผลตอบแทนรวม|ดัชนี|สุทธิ|ของ/g;

/** One index: its canonical name, or the plain index plus what makes it a variant. */
interface ReadIndex {
  name: string;
  covers: string | null;
}

/** The index one benchmark or master-fund name states, or null when it names none. */
export function readIndexName(text: string): ReadIndex | null {
  const clean = text
    .normalize("NFKC")
    .replace(/[®™©]|\(R\)|\bTM\b|\bGlobal X\b/g, "")
    // "Value" alone is a style index; in these phrases it says nothing about what is held.
    .replace(/\b(notional|net asset) value\b/gi, " ")
    .replace(/\s+/g, " ");
  for (const def of INDEXES) {
    // `match` and `replace` ignore a global regex's lastIndex, so sharing one is safe.
    if (!clean.match(def.re)) continue;
    const rest = clean
      .replace(def.re, " ")
      .replace(THAI_NOISE, " ")
      .replace(/(\p{L})\.(?=\p{L}|\s|$)/gu, "$1")
      .split(/[^\p{L}\p{M}\p{N}]+/u)
      .filter((w) => {
        const k = w.toLowerCase();
        return w && k !== "1" && !(k.length === 1) && !NOISE.has(k) && !def.noise?.includes(k);
      });
    if (rest.length === 0) return { name: def.name, covers: def.covers };
    return { name: `${def.name} ${rest.join(" ")}`, covers: null };
  }
  return null;
}

export interface TrackedIndex {
  /** Two funds with the same name here track the same index. */
  name: string;
  /** What the index holds; null for a variant, whose name is all that is known. */
  covers: string | null;
}

export interface TrackedIndexInput {
  managementStyle: string | null;
  indexFamily: string | null;
  isFeederFund: boolean;
  feederMasterFund: string | null;
  /** The declared benchmark rows, in order. */
  benchmarks: readonly string[];
}

/**
 * The exact index a passive fund tracks, or null when the data doesn't settle it: an
 * active fund, a blend of several indexes, or an index this list doesn't know.
 */
export function trackedIndexOf(f: TrackedIndexInput): TrackedIndex | null {
  if (!isIndexStyle(f.managementStyle)) return null;
  // A feeder can declare a benchmark its master doesn't track, so only the master counts.
  if (f.isFeederFund && f.feederMasterFund) return readIndexName(f.feederMasterFund);
  if (f.benchmarks.length > 0) {
    const read = f.benchmarks.map(readIndexName);
    const first = read[0];
    return first && read.every((r) => sameIndex(r?.name, first.name)) ? first : null;
  }
  // No text to read: the official peer group can still name the index.
  if (!f.indexFamily) return null;
  return readIndexName(f.indexFamily) ?? { name: f.indexFamily, covers: null };
}

export function sameIndex(a: string | null | undefined, b: string | null | undefined): boolean {
  return !!a && !!b && a.toLowerCase() === b.toLowerCase();
}

const plain = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");

/** Known indexes whose name holds the typed text, punctuation aside ("sp500"). */
export function findIndexNames(typed: string, limit = 4): string[] {
  const q = plain(typed);
  if (q.length < 2) return [];
  const alias = ALIASES[typed.trim().toLowerCase()];
  const found = INDEXES.map((d) => d.name).filter((n) => n === alias || plain(n).includes(q));
  return found.sort((a, b) => +!plain(a).startsWith(q) - +!plain(b).startsWith(q)).slice(0, limit);
}

/** Whether the typed text is exactly a known index's name, or another way to write it. */
export function isKnownIndex(typed: string): boolean {
  const t = typed.trim().replace(/\s+/g, " ");
  return t.toLowerCase() in ALIASES || INDEXES.some((d) => plain(d.name) === plain(t));
}

/** The name used here for an index as a caller typed it. */
export function canonicalIndexName(typed: string): string {
  const t = typed.trim().replace(/\s+/g, " ");
  const known =
    INDEXES.find((d) => plain(d.name) === plain(t))?.name ??
    ALIASES[t.toLowerCase()] ??
    readIndexName(t)?.name;
  return known ?? t;
}
