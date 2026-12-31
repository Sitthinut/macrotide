// Reading the SEC factsheet figures honestly. Pure, no DB.
//
// The feed has no "not reported" value. Fund companies send 0, 999 or a huge negative
// number instead, so a figure is only passed on when it can be told from those. Each
// function returns null for "unknown"; nothing here fills a gap.

/** A figure older than this is marked: factsheets are monthly, most within weeks. */
export const STALE_AFTER_DAYS = 183;

const DAY_MS = 86_400_000;

/** The date part of an SEC timestamp, or null. */
export const dateOnly = (d: string | null | undefined): string | null =>
  d && /^\d{4}-\d{2}-\d{2}/.test(d) ? d.slice(0, 10) : null;

/** Too old to stand for today; a figure with no date can't be shown to be current. */
export function isStale(asOf: string | null | undefined, today: string): boolean {
  const d = dateOnly(asOf);
  if (!d) return true;
  return Date.parse(today) - Date.parse(d) > STALE_AFTER_DAYS * DAY_MS;
}

/** Whole years and months between two dates, as years to one decimal. */
export function yearsBetween(from: string | null | undefined, to: string): number | null {
  const d = dateOnly(from);
  if (!d) return null;
  const years = (Date.parse(to) - Date.parse(d)) / (365.25 * DAY_MS);
  return years >= 0 ? Math.round(years * 10) / 10 : null;
}

/**
 * How much of the foreign currency is hedged, %. 0 is what a company sends when it
 * reports nothing, so it only counts for a fund whose stated policy is not to hedge.
 */
export function hedgeRatio(
  value: number | null | undefined,
  policy: string | null | undefined,
): number | null {
  if (value == null || value < 0 || value > 200) return null;
  if (value === 0) return policy === "none" ? 0 : null;
  return value;
}

/** How far returns strayed from the benchmark, % a year. 0 and 999.99 are placeholders. */
export const trackingError = (v: number | null | undefined): number | null =>
  v != null && v > 0 && v <= 100 ? v : null;

/** Largest fall from a peak, as a negative %. 0 is a placeholder. */
export const maxDrawdown = (v: number | null | undefined): number | null =>
  v != null && v < 0 && v >= -100 ? v : null;

/**
 * A return over `years`, %. 0 is sent for a period the fund hasn't lived through, and a
 * fund younger than the period can't have one whatever was sent.
 */
export function periodReturn(
  value: string | number | null | undefined,
  years: number,
  asOf: string | null | undefined,
  fundStart: string | null | undefined,
): number | null {
  if (value == null || value === "") return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n === 0 || n <= -100 || n > 1000) return null;
  const end = dateOnly(asOf);
  const age = end ? yearsBetween(fundStart, end) : null;
  // A tenth of a year of slack: factsheets close on the month's last working day.
  if (age != null && age < years - 0.1) return null;
  return n;
}

/**
 * A buy or sell fee, % of the money moved. 0 means "not charged", but a class whose
 * total fee isn't published sends 0 everywhere, and there it means nothing.
 */
export function transactionFee(
  value: number | null | undefined,
  classFeeIsPublished: boolean,
): number | null {
  if (value == null || value < 0 || value > 10) return null;
  return value === 0 && !classFeeIsPublished ? null : value;
}

/** A US ETF's expense ratio as a %, from the stored fraction; implausible ones are unknown. */
export function etfFeePct(fraction: number | null | undefined): number | null {
  if (fraction == null || fraction <= 0 || fraction > 0.05) return null;
  return Math.round(fraction * 1e6) / 1e4;
}

// Property and infrastructure units are the asset itself, not a fund that charges on top.
const PROPERTY_UNITS = /อสังหา|โครงสร้างพ|ทรัสต์|REIT|real estate|infrastructure/i;
// "Equities and units" is one line on stock funds' factsheets, so it can't be split.
const STOCKS_AND_UNITS = /^ตราสารทุนและหน่วย/;
const FUND_UNITS = /หน่วยลงทุน|หน่วยของกองทุน|หน่วย CIS|unit trust|exchange traded fund|\bETFs?\b/i;
/** Below this share of the fund, other funds' fees hardly move its cost. */
export const FUND_UNITS_MATERIAL_PCT = 10;

/** The share of a fund held in other funds, % of its value, by its asset breakdown. */
export function fundUnitsPct(
  rows: readonly { assetName: string | null; assetRatio: number | null }[],
): number {
  return rows
    .filter(
      (r) =>
        r.assetName &&
        FUND_UNITS.test(r.assetName) &&
        !PROPERTY_UNITS.test(r.assetName) &&
        !STOCKS_AND_UNITS.test(r.assetName),
    )
    .reduce((sum, r) => sum + (r.assetRatio ?? 0), 0);
}
