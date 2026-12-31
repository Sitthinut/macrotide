// Which security a code means, when Thai funds, US stocks and SET stocks can share it.
//
// People and agents give a SET stock's plain code (PTT). It is recorded as PTT.BK
// (lib/market/set-symbols.ts) when nothing else uses the code. A code that is also a
// Thai fund or a US ticker (TOP, AP, SMART) is never settled by a guess: the position
// the portfolio already holds decides, or the row's own foreign currency, or the
// caller's `listedOn`; otherwise the row is refused with the choices.

import "server-only";
import { and, eq, ne } from "drizzle-orm";
import { mayFetchMarketData } from "@/lib/market/lookup-limit";
import { lookUpSetSecurity } from "@/lib/market/providers/yahoo";
import { setSecurityType } from "@/lib/market/set-directory";
import { isSetTicker, looksLikeSetCode, setCodeOf, setTickerOf } from "@/lib/market/set-symbols";
import { type QuoteSource, tickerKey } from "@/lib/market/sources";
import { cleanUsSecurityName } from "@/lib/market/us-security-name";
import { getDb } from "../context";
import { transactions } from "../schema";
import { FundChoiceError } from "./fund-links";
import { catalogQuoteSource } from "./funds";
import { setSecuritiesByCode, upsertSetSecurities } from "./set-securities";
import { usSecuritiesByKey } from "./us-securities";

/** Where a code is meant to be looked up, when more than one place has it. */
export const LISTED_ON = ["SET", "US", "fund"] as const;
export type ListedOn = (typeof LISTED_ON)[number];

/** A code more than one security uses, with nothing to say which one is meant. `hint`
 * says how a connected app settles it; the message alone is for a person. */
export class ListingChoiceError extends FundChoiceError {
  constructor(
    message: string,
    readonly hint = "",
  ) {
    super(message);
  }
}

/** What a code can mean. `set` and `us` are the listed names. */
interface CodeUses {
  set: string | null;
  us: string | null;
  fund: boolean;
}

function usesOf(tickers: readonly string[]): Map<string, CodeUses> {
  const codes = [...new Set(tickers.map(setCodeOf).filter(Boolean))];
  const set = setSecuritiesByCode(codes);
  const us = usSecuritiesByKey(codes);
  const sources = catalogQuoteSource(codes);
  return new Map(
    codes.map((code) => {
      const s = set.get(code);
      const u = us.get(code);
      return [
        code,
        {
          set: s?.status === "active" ? s.name : null,
          us: u?.status === "active" ? cleanUsSecurityName(u.name) : null,
          fund: sources.get(code) === "thai_mutual_fund",
        },
      ];
    }),
  );
}

/**
 * Each symbol's price source, as `catalogQuoteSource` answers it, knowing SET stocks
 * too. `setOnly` lists the plain codes that can only be a SET stock.
 */
export function listedQuoteSources(tickers: readonly string[]): {
  sources: Map<string, QuoteSource>;
  setOnly: Set<string>;
} {
  const sources = catalogQuoteSource([...tickers]);
  const unknown = [...sources].filter(([, s]) => s === "manual").map(([t]) => t);
  const listed = setSecuritiesByCode(unknown);
  const setOnly = new Set<string>();
  for (const t of unknown) {
    const row = listed.get(setCodeOf(t));
    if (isSetTicker(t) ? !row : row?.status !== "active") continue;
    sources.set(t, "market");
    if (!isSetTicker(t)) setOnly.add(t);
  }
  return { sources, setOnly };
}

/** A row whose code a SET stock uses: what it was recorded as, and what else has it. */
export interface ListedAs {
  ticker: string;
  recordedAs: string;
  name: string;
  /** `only`: nothing else uses the code. `held`: the portfolio already holds it as this.
   * `currency`: the row isn't in baht. `stated`: the caller said so. */
  because: "only" | "held" | "currency" | "stated";
  /** The other securities under the same plain code. */
  also: string[];
}

interface ListableRow {
  ticker: string;
  quoteSource?: string | null;
  tradeCurrency?: string | null;
  fundProjId?: string | null;
  listedOn?: ListedOn;
}

const usLabel = (code: string, name: string) => `${name} (US-listed ${code})`;
const setLabel = (code: string, name: string) =>
  `${name} (${setTickerOf(code)}, Stock Exchange of Thailand)`;
const fundLabel = (code: string) => `the Thai fund ${code}`;

/**
 * Settle the codes in `rows` that a SET stock uses. Rows of cash and self-priced assets,
 * and codes no SET stock uses, pass through untouched. Throws {@link ListingChoiceError}
 * when a code can't be settled, unless `onUnclear` takes it (the row then stays as given).
 * A row settled as the US security comes back with `listedOn: "US"`: a Thai fund of the
 * same code must not claim it afterwards.
 *
 * `stated`: whether a row's `thai_mutual_fund` source and foreign currency are the
 * caller's own word (a connected app's) or only what a form inferred from the code.
 */
export function resolveListings<T extends ListableRow>(
  bucketId: string,
  rows: readonly T[],
  isCash: (row: T) => boolean,
  opts: { stated?: boolean; onUnclear?: (code: string, choices: string[]) => void } = {},
): { rows: T[]; listedAs: ListedAs[] } {
  const candidates = rows.filter((r) => !isCash(r) && r.quoteSource !== "manual");
  const uses = usesOf(candidates.map((r) => r.ticker));
  const relevant = candidates.some(
    (r) => r.listedOn === "SET" || isSetTicker(r.ticker) || uses.get(setCodeOf(r.ticker))?.set,
  );
  if (!relevant) return { rows: [...rows], listedAs: [] };

  // What each code is held as here. A cash account's name is not a code.
  const held = new Map(
    getDb()
      .selectDistinct({ ticker: transactions.ticker, quoteSource: transactions.quoteSource })
      .from(transactions)
      .where(and(eq(transactions.bucketId, bucketId), ne(transactions.quoteSource, "cash")))
      .all()
      .map((t) => [tickerKey(t.ticker), t.quoteSource]),
  );
  const listedAs = new Map<string, ListedAs>();
  const out = rows.map((r) => {
    if (isCash(r) || r.quoteSource === "manual") return r;
    const code = setCodeOf(r.ticker);
    const use = uses.get(code);
    if (isSetTicker(r.ticker)) {
      return { ...r, ticker: setTickerOf(code), quoteSource: "market", listedOn: undefined };
    }
    if (!use?.set) {
      if (r.listedOn === "SET") {
        throw new ListingChoiceError(
          `${r.ticker.trim()} isn't a code Macrotide knows on the Stock Exchange of Thailand.`,
        );
      }
      return r;
    }

    const labels = {
      SET: setLabel(code, use.set),
      US: use.us && usLabel(code, use.us),
      fund: use.fund ? fundLabel(code) : null,
    };
    const settle = (on: ListedOn, because: ListedAs["because"]): T => {
      const ticker = on === "SET" ? setTickerOf(code) : r.ticker;
      listedAs.set(`${code} ${ticker}`, {
        ticker: r.ticker.trim(),
        recordedAs: ticker.trim(),
        name: labels[on] ?? `the ${code} this portfolio already holds`,
        because,
        also: LISTED_ON.filter((k) => k !== on).flatMap((k) => labels[k] ?? []),
      });
      if (on === "SET") return { ...r, ticker, quoteSource: "market" };
      return on === "US" ? { ...r, quoteSource: "market", listedOn: on } : r;
    };

    if (r.listedOn) {
      if (!labels[r.listedOn]) {
        const known = LISTED_ON.flatMap((k) => labels[k] ?? []).join(", ");
        throw new ListingChoiceError(`${code} is not listed there. It is ${known}.`);
      }
      return settle(r.listedOn, "stated");
    }
    if (r.fundProjId || (opts.stated && r.quoteSource === "thai_mutual_fund" && use.fund)) {
      return settle("fund", "stated");
    }
    const holdsPlain = held.has(code);
    const holdsSet = held.has(setTickerOf(code));
    if (holdsSet && !holdsPlain) return settle("SET", "held");
    // Held under the plain code: it stays one position, whatever it was recorded as.
    if (holdsPlain && !holdsSet) {
      const asUs = held.get(code) === "market";
      const settled = settle(asUs ? "US" : "fund", "held");
      return asUs && use.us ? settled : r;
    }
    if (!use.us && !use.fund) return settle("SET", "only");
    if (opts.stated && r.tradeCurrency && r.tradeCurrency !== "THB" && use.us)
      return settle("US", "currency");

    const choices = LISTED_ON.flatMap((k) => labels[k] ?? []);
    if (opts.onUnclear) {
      opts.onUnclear(code, choices);
      return r;
    }
    const others = [use.us && '"US"', use.fund && '"fund"'].filter(Boolean).join(" or ");
    throw new ListingChoiceError(
      `${code} is the code of more than one security: ${choices.join("; ")}. Choose which one it is.`,
      `Ask the user, then give ${setTickerOf(code)} for the Thai stock, or listedOn ${others}.`,
    );
  });
  return { rows: out, listedAs: [...listedAs.values()] };
}

/** What was recorded under a SET stock's code, for a connected app to relay. */
export function listingText(listedAs: readonly ListedAs[]): string {
  return listedAs
    .map((l) => {
      const why = {
        only: "",
        held: ", which this portfolio already holds",
        currency: ", as the row isn't in baht",
        stated: "",
      }[l.because];
      const also = l.also.length > 0 ? ` The code is also ${l.also.join(" and ")}.` : "";
      return `${l.ticker} was recorded as ${l.recordedAs}: ${l.name}${why}.${also}`;
    })
    .join(" ");
}

/** Warnings for rows saved under a code no catalog has: they are priced as a US ticker
 * of that name, if one exists, or not at all. Index and pair symbols (^SET.BK, GC=F) are
 * priced without a catalog. */
export function unlistedWarnings(rows: readonly ListableRow[]): string[] {
  const codes = rows
    .filter((r) => (r.quoteSource ?? "market") === "market" && looksLikeSetCode(r.ticker))
    .map((r) => r.ticker);
  return [...listedQuoteSources(codes).sources]
    .filter(([, s]) => s === "manual")
    .map(
      ([t]) =>
        `Macrotide doesn't know "${t}" as a Thai fund, a US ticker or a Thai stock, so it may show no price. Check the code with the user.`,
    );
}

/** Whether an active US security uses this code. */
export const isUsListed = (ticker: string): boolean =>
  usSecuritiesByKey([ticker]).get(tickerKey(ticker))?.status === "active";

/** One code outside a ledger write (a holding's new code, an import preview): PTT.BK for
 * a code only a SET stock uses, else as given. */
export function listedTicker(ticker: string, setOnly?: ReadonlySet<string>): string {
  if (isSetTicker(ticker)) return setTickerOf(ticker);
  const only = setOnly ?? listedQuoteSources([ticker]).setOnly;
  return only.has(tickerKey(ticker)) ? setTickerOf(ticker) : ticker;
}

// Codes Yahoo said aren't on the SET, so a typo isn't asked about on every keystroke.
const NOT_LISTED_MS = 24 * 60 * 60_000;
const MAX_NOT_LISTED = 5_000;
const notListed = new Map<string, number>();
// After a refusal, leave the feed alone a while: this lookup is a convenience.
const REFUSED_MS = 10 * 60_000;
let refusedAt = 0;

/** The longest codes on the SET are depositary receipts' (AIINFRA24). */
const LONGEST_CODE = 10;

/** Most unknown codes one call asks the price feed about. */
const MAX_LOOKUPS = 5;

/**
 * Add to the catalog any code that no catalog has but the price feed lists on the SET:
 * the directory lacks infrastructure funds and the newest listings. A refusal teaches
 * nothing, and the code stays unknown.
 */
export async function learnSetCodes(tickers: readonly string[]): Promise<void> {
  const { sources } = listedQuoteSources(tickers);
  const now = Date.now();
  if (now - refusedAt < REFUSED_MS) return;
  const ask = [...sources]
    .filter(([, s]) => s === "manual")
    .map(([t]) => setCodeOf(t))
    .filter(
      (c) =>
        c.length <= LONGEST_CODE &&
        looksLikeSetCode(c) &&
        now - (notListed.get(c) ?? 0) > NOT_LISTED_MS,
    )
    .slice(0, MAX_LOOKUPS);
  for (const code of ask) {
    if (!mayFetchMarketData()) return;
    try {
      const found = await lookUpSetSecurity(setTickerOf(code));
      if (found) {
        const row = { code, name: found.name, securityType: setSecurityType(found.name) };
        upsertSetSecurities([row], new Date().toISOString(), "yahoo");
      } else {
        if (notListed.size >= MAX_NOT_LISTED) notListed.clear();
        notListed.set(code, now);
      }
    } catch {
      refusedAt = now;
      return;
    }
  }
}
