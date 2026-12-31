// Matching a master fund to the US ETF it names. Pure, no DB.
//
// The SEC files a feeder's master as text, typed by each fund company: "กองทุน iShares
// Core S&P 500 ETF", "State Street® SPDR® S&P 500® ETF Trust". Only spelling is levelled
// here (marks, dots, case, the Thai word for "fund", an issuer rebrand), and the caller
// drops a key two securities share, so a match is the same name and never a near one.

/** The comparable form of a fund's name; "" when there is nothing to compare. */
export function fundNameKey(name: string | null | undefined): string {
  if (!name) return "";
  return name
    .normalize("NFKC")
    .replace(/ชื่อกองทุนหลัก|กองทุน/g, " ")
    .replace(/[®™©]/g, "")
    .replace(/\./g, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}&%$]+/gu, " ")
    .trim()
    .replace(/^state street spdr /, "spdr ")
    .replace(/ index etf$/, " etf");
}

/** The SEC writes a master's country in Thai. */
export function isUsCountry(country: string | null | undefined): boolean {
  return !!country && /สหรัฐอเมริกา|united states/i.test(country);
}
