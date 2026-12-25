/** Longest any of a holding's text fields may be; the longest fund names are under half of it. */
export const MAX_HOLDING_TEXT = 500;

const TEXT_FIELDS = [
  "ticker",
  "englishName",
  "thaiName",
  "category",
  "assetClass",
  "region",
  "source",
  "quoteSource",
] as const;

/** Whether a request to add or edit a holding carries text no real holding has. */
export function holdingTextTooLong(body: Record<string, unknown>): boolean {
  return TEXT_FIELDS.some((f) => {
    const v = body?.[f];
    return typeof v === "string" && v.length > MAX_HOLDING_TEXT;
  });
}
