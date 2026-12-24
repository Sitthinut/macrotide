// Reads the total expense line out of a published fund factsheet's text, to check the
// SEC fee feed against the document an investor sees. Pure: text in, figures out.
//
// Factsheets come from many typesetters. Thai vowels and tone marks are often moved,
// doubled or dropped in the extracted text while the consonants survive, so labels are
// matched on consonants alone. A multi-class fund's file holds one factsheet per class,
// one after the other, with the class code printed on the page.

/** The total expenses one factsheet states for one share class, % a year of NAV incl. VAT. */
export interface FactsheetExpense {
  /** The share class the page names, or null when none or several could be meant. */
  className: string | null;
  /** The highest total the prospectus allows. */
  maxPct: number | null;
  /** The total actually charged. */
  chargedPct: number | null;
  /** The factsheet's own "as of" date (ISO), or null when unreadable. */
  asOf: string | null;
}

const consonants = (s: string) => s.replace(/[^\u0e01-\u0e2e]/g, "");

// "รวมค่าใช้จ่าย" (total expenses) down to its consonants; one typesetter's font loses two.
const TOTAL_EXPENSE = /^รวมค?ชจ?ย/;

// "เก็บจริง" (charged), the heading over the second column of the fee table.
const CHARGED_HEADING =
  /ก[^\u0e01-\u0e2e\n]*บ[^\u0e01-\u0e2e\n]*จ[^\u0e01-\u0e2e\n]*ร[^\u0e01-\u0e2e\n]*ง/;
/** How far above the total the heading can be, in lines. */
const HEADING_REACH = 14;
/** How far a charged figure can sit from its heading, in characters. */
const COLUMN_SLACK = 30;

// Thai months, full then abbreviated, down to their consonants.
const MONTHS: ReadonlyArray<readonly [string, string]> = [
  ["มกรคม", "มค"],
  ["กมภพนธ", "กพ"],
  ["มนคม", "มค"],
  ["มษยน", "มย"],
  ["พฤษภคม", "พค"],
  ["มถนยน", "มย"],
  ["กรกฎคม", "กค"],
  ["สงหคม", "สค"],
  ["กนยยน", "กย"],
  ["ตลคม", "ตค"],
  ["พฤศจกยน", "พย"],
  ["ธนวคม", "ธค"],
];

/** The first "ณ วันที่ 30 ตุลาคม 2569" (as of) date in the text, as ISO. */
function readAsOf(text: string): string | null {
  for (const m of text.matchAll(/ณ[^\d\n]{0,16}(\d{1,2})\s+([^\d\n]{2,20}?)\s*(25\d\d)(?!\d)/g)) {
    const name = consonants(m[2]);
    // Two pairs of abbreviations share their consonants, so only a full name or an
    // abbreviation that means one month counts.
    const hits = MONTHS.flatMap(([full, short], i) => (name === full || name === short ? [i] : []));
    if (hits.length !== 1) continue;
    const day = Number(m[1]);
    if (day < 1 || day > 31) continue;
    return `${Number(m[3]) - 543}-${String(hits[0] + 1).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  }
  return null;
}

/** The two figures after the total expense label on line `at`: allowed, then charged. */
function readExpenseLine(
  lines: readonly string[],
  at: number,
): { max: number | null; charged: number | null } | null {
  const line = lines[at];
  // The label can share its line with another column, so find where it starts.
  for (const m of line.matchAll(/รวม/g)) {
    const figures = [...line.matchAll(/(?<![\d.,])\d{1,2}\.\d+(?![\d,])/g)].filter(
      (x) => x.index > m.index,
    );
    if (!TOTAL_EXPENSE.test(consonants(line.slice(m.index, figures[0]?.index)))) continue;
    // A fee not charged yet leaves its cell empty, and the next figure on the line then
    // belongs to another column: keep only one that sits under the heading.
    const heading = lines
      .slice(Math.max(0, at - HEADING_REACH), at)
      .reverse()
      .find((l) => CHARGED_HEADING.test(l))
      ?.search(CHARGED_HEADING);
    const charged = figures[1];
    const inColumn =
      charged && (heading === undefined || Math.abs(charged.index - heading) <= COLUMN_SLACK);
    return {
      max: figures[0] ? Number(figures[0][0]) : null,
      charged: inColumn ? Number(charged[0]) : null,
    };
  }
  return null;
}

/** The known class codes printed in `text`; a code inside a longer one doesn't count. */
function codesIn(text: string, classNames: readonly string[]): string[] {
  // Some fonts extract a hyphen as a soft hyphen or a dash.
  let hay = text.replace(/[\u00ad\u2010-\u2014]/g, "-").toUpperCase();
  const found: string[] = [];
  for (const name of [...classNames].sort((a, b) => b.length - a.length)) {
    const code = name.toUpperCase();
    const re = new RegExp(
      `(?<![A-Z0-9(-])${code.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![A-Z0-9(-])`,
      "g",
    );
    if (!re.test(hay)) continue;
    found.push(name);
    hay = hay.replace(re, " ");
  }
  return found;
}

/**
 * Every total expense line in a factsheet's text (`pdftotext -layout`, pages split by
 * form feeds), each with the class it belongs to. `classNames` are the fund's live class
 * codes; a fund with one class needs no code on the page.
 */
export function readFactsheetExpenses(
  text: string,
  classNames: readonly string[],
): FactsheetExpense[] {
  const pages = text.split("\f");
  const out: FactsheetExpense[] = [];
  let sectionStart = 0;
  pages.forEach((page, i) => {
    const lines = page.split("\n");
    const totals = lines.flatMap((_, at) => readExpenseLine(lines, at) ?? []);
    if (totals.length === 0) return;
    // The page itself names its class; else the pages since the last fee table do.
    let codes = codesIn(page, classNames);
    if (codes.length !== 1) codes = codesIn(pages.slice(sectionStart, i).join("\n"), classNames);
    const className =
      classNames.length === 1 ? classNames[0] : codes.length === 1 ? codes[0] : null;
    const asOf = readAsOf(pages.slice(sectionStart, i + 1).join("\n"));
    for (const t of totals) out.push({ className, maxPct: t.max, chargedPct: t.charged, asOf });
    sectionStart = i + 1;
  });
  return out;
}
