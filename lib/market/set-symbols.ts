// The Stock Exchange of Thailand's codes as Macrotide keeps them. A SET-listed
// security is stored as its code plus ".BK" (PTT.BK), the suffix the price feed uses,
// so it never shares a position, a price series or a currency with a US ticker or a
// Thai fund of the same code. People and agents give the plain code; the suffix is
// added when a row is recorded (lib/db/queries/listed-codes.ts).
//
// Pure + client-safe: no DB, no network.

export const SET_SUFFIX = ".BK";

/** A SET code: letters, digits, "&" and "-" (S&J, SE-ED). */
const SET_CODE = /^[A-Z0-9][A-Z0-9&-]{0,19}$/;

/** Whether a stored ticker is a SET-listed security. An index (^SET.BK) is not. */
export function isSetTicker(ticker: string): boolean {
  const t = ticker.trim().toUpperCase();
  return t.endsWith(SET_SUFFIX) && SET_CODE.test(t.slice(0, -SET_SUFFIX.length));
}

/** The plain code of a ticker given either way: PTT.BK → PTT, ptt → PTT. */
export function setCodeOf(ticker: string): string {
  const t = ticker.trim().toUpperCase();
  return t.endsWith(SET_SUFFIX) ? t.slice(0, -SET_SUFFIX.length) : t;
}

/** The ticker a SET code is stored under: PTT → PTT.BK. */
export function setTickerOf(code: string): string {
  return `${setCodeOf(code)}${SET_SUFFIX}`;
}

/** Whether text could be a SET code at all, before asking anyone about it. */
export function looksLikeSetCode(text: string): boolean {
  return SET_CODE.test(setCodeOf(text));
}
