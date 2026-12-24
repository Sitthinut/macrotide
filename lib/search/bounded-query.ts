/** Longest search text used, about 30 words. */
export const MAX_QUERY_CHARS = 200;

/**
 * A search text cut to what a search box is for. The cost of a search grows with its
 * number of words, and SQLite refuses an expression of too many.
 */
export function boundedQuery(query: string): string {
  return query.trim().slice(0, MAX_QUERY_CHARS).trim();
}
