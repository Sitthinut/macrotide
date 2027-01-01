// A US ETF's yearly fee (expense ratio) from the prospectus its company files with the SEC.
//
// The filing tags the fee table in XBRL: `ExpensesOverAssets` is the total annual fund
// operating expense BEFORE any fee waiver, as a fraction (0.0003 = 0.03%), one fact per
// share class. `NetExpensesOverAssets`, the fee after a waiver, is left alone.
//
// Flow: ticker → registrant CIK, series and class id (company_tickers_mf.json) → the
// series' filings, newest first → the XBRL instance in the filing's folder (*_htm.xml) →
// the fact whose context names the class.
//
// A fund whose filings carry no such fact has no fee here. Commodity pools, and trusts
// that hold metal or coins, file no fund prospectus; unit trusts (SPY, DIA) file one
// without tags.

import { loadMfTickerMap, resolveEtfClass } from "./providers/edgar-nport";
import { secEdgarGet } from "./sec-fetch";

const ARCHIVES = "https://www.sec.gov/Archives/edgar/data";
const BROWSE_EDGAR = "https://www.sec.gov/cgi-bin/browse-edgar";

/** The yearly prospectus (485BPOS) and the supplements (497) that can change its fee. */
const PROSPECTUS_FORMS = new Set(["485BPOS", "497"]);
/** How many tagged prospectus filings back to look for the class. */
const MAX_FILINGS = 4;

const FACT =
  /<(?:[\w-]+:)?(ExpensesOverAssets|NetExpensesOverAssets|ExpenseExampleYear01)\b([^>]*)>([^<]*)</g;
const CONTEXT = /<(?:[\w-]+:)?context\b([^>]*)>([\s\S]*?)<\/(?:[\w-]+:)?context>/g;
const MEMBER = /<[\w-]+:explicitMember\b[^>]*>([^<]*)</g;
const SERIES_ID = /(?<![A-Za-z0-9])S\d{9}(?!\d)/g;
const CLASS_ID = /(?<![A-Za-z0-9])C\d{9}(?!\d)/g;

/** The one fund a context is about: its class id, or its series id where no class is named. */
function fundOf(contextBody: string): string | null {
  const members = [...contextBody.matchAll(MEMBER)].map((m) => m[1]).join(" ");
  const ids = new Set(members.match(CLASS_ID) ?? members.match(SERIES_ID) ?? []);
  return ids.size === 1 ? [...ids][0] : null;
}

/**
 * The gross expense ratio of every share class in a prospectus's XBRL instance, by class
 * id, or by series id where the fee table names no class. The fund is read from the
 * context a fact points at, since what the context is called is up to the filer ("c-3").
 * Null where one fund has two different fees: neither can be told to be the current one.
 */
export function parseExpenseRatios(xml: string): Map<string, number | null> {
  const facts: { tag: string; context: string; value: number }[] = [];
  for (const [, tag, attrs, text] of xml.matchAll(FACT)) {
    const context = attrs.match(/\bcontextRef="([^"]*)"/)?.[1];
    const value = Number.parseFloat(text.replace(/,/g, ""));
    if (context && Number.isFinite(value)) facts.push({ tag, context, value });
  }
  const wanted = new Set(facts.map((f) => f.context));
  const funds = new Map<string, string | null>();
  if (wanted.size > 0)
    for (const [, attrs, body] of xml.matchAll(CONTEXT)) {
      const id = attrs.match(/\bid="([^"]*)"/)?.[1];
      if (id && wanted.has(id)) funds.set(id, fundOf(body));
    }
  const valuesOf = (tag: string) => {
    const out = new Map<string, Set<number>>();
    for (const f of facts) {
      const fund = f.tag === tag ? funds.get(f.context) : null;
      if (fund) out.set(fund, (out.get(fund) ?? new Set()).add(f.value));
    }
    return out;
  };
  const waived = valuesOf("NetExpensesOverAssets");
  const examples = valuesOf("ExpenseExampleYear01");
  const out = new Map<string, number | null>();
  for (const [fund, ratios] of valuesOf("ExpensesOverAssets")) {
    const [ratio] = ratios;
    out.set(
      fund,
      ratios.size > 1 ? null : asFraction(ratio, [...(examples.get(fund) ?? [])], waived.has(fund)),
    );
  }
  return out;
}

/**
 * Some filers tag 0.35% as 0.35, which reads as 35%. The same fee table says what $10,000
 * costs in the first year ($35), so a fee a hundred times that, with no waiver to explain
 * it, is a percent. Over 1 it can't be a fraction, and without that proof it isn't known.
 */
function asFraction(ratio: number, firstYearCosts: number[], waived: boolean): number | null {
  const times = firstYearCosts.length === 1 ? (ratio * 10_000) / firstYearCosts[0] : 0;
  if (!waived && times > 90 && times < 110) return ratio / 100;
  return ratio > 1 ? null : ratio;
}

export interface ProspectusFiling {
  accession: string;
  filedOn: string;
}

/** The tagged prospectus filings in EDGAR's filing feed, newest first, each once. */
export function parseProspectusFeed(atom: string): ProspectusFiling[] {
  const out = new Map<string, ProspectusFiling>();
  for (const [, entry] of atom.matchAll(/<entry>([\s\S]*?)<\/entry>/g)) {
    const tag = (name: string) => entry.match(new RegExp(`<${name}>([^<]+)</${name}>`))?.[1].trim();
    const accession = tag("accession-number");
    const filedOn = tag("filing-date");
    if (!accession || !filedOn || !tag("xbrl_href")) continue;
    if (!PROSPECTUS_FORMS.has(tag("filing-type") ?? "")) continue;
    out.set(accession, { accession, filedOn });
  }
  return [...out.values()].sort((a, b) => b.filedOn.localeCompare(a.filedOn));
}

export type EtfFeeResult =
  /** `ter` is a fraction (0.0003 = 0.03%), before any waiver. */
  | { status: "ok"; ter: number; filedOn: string }
  /** SEC was read, and its filings give no fee for this ETF. */
  | { status: "none" }
  /** SEC couldn't be read, so nothing is known either way. */
  | { status: "error" };

class SecUnavailable extends Error {}

async function getText(url: string, accept: string): Promise<string> {
  const res = await secEdgarGet(url, accept);
  if (!res) throw new SecUnavailable(url);
  return res.text();
}

/** The fees in one filing, or null when SEC has no instance of it, as with the largest. */
type FilingFees = Map<string, number | null> | null;

async function readFiling(cik: string, accession: string): Promise<FilingFees> {
  const dir = `${ARCHIVES}/${cik}/${accession.replace(/-/g, "")}`;
  const index = JSON.parse(await getText(`${dir}/index.json`, "application/json")) as {
    directory?: { item?: { name?: string }[] };
  };
  const names = (index.directory?.item ?? []).map((i) => i.name ?? "");
  const instances = names.filter((name) => /_htm\.xml$/i.test(name));
  if (instances.length === 0) return null;
  const out = new Map<string, number | null>();
  for (const name of instances) {
    for (const [fund, ratio] of parseExpenseRatios(await getText(`${dir}/${name}`, "*/*")))
      out.set(fund, out.has(fund) && out.get(fund) !== ratio ? null : ratio);
  }
  return out;
}

/**
 * A reader of ETF fees. One filing often covers a company's whole range and runs to
 * several MB, so a reader keeps each filing's fees: use one for a batch, then drop it.
 */
export function etfFeeReader(): (symbol: string) => Promise<EtfFeeResult> {
  const filings = new Map<string, Promise<FilingFees>>();
  const read = (cik: string, accession: string) => {
    let fees = filings.get(accession);
    if (!fees) {
      fees = readFiling(cik, accession);
      filings.set(accession, fees);
      fees.catch(() => filings.delete(accession));
    }
    return fees;
  };
  return async (symbol) => {
    try {
      if ((await loadMfTickerMap()).size === 0) return { status: "error" };
      const ref = await resolveEtfClass(symbol);
      if (!ref) return { status: "none" };
      // `count` takes only the values EDGAR's own form offers; any other is refused.
      const feed = await getText(
        `${BROWSE_EDGAR}?action=getcompany&CIK=${ref.seriesId}&type=&dateb=&owner=include&count=100&output=atom`,
        "application/atom+xml",
      );
      // A series always has filings, so an empty list is an answer SEC didn't mean.
      if (!feed.includes("<entry>")) return { status: "error" };
      for (const { accession, filedOn } of parseProspectusFeed(feed).slice(0, MAX_FILINGS)) {
        const fees = await read(ref.cik, accession);
        // It may have changed the fee, so an older filing's can't be given as current.
        if (!fees) return { status: "none" };
        const ter = fees.has(ref.classId) ? fees.get(ref.classId) : fees.get(ref.seriesId);
        if (ter === null) return { status: "none" };
        if (ter !== undefined) return { status: "ok", ter, filedOn };
      }
      return { status: "none" };
    } catch {
      return { status: "error" };
    }
  };
}
