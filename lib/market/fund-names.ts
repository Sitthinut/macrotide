// Matching a master fund to the US ETF it names. Pure, no DB.
//
// The SEC files a feeder's master as text, typed by each fund company: "กองทุน iShares
// Core S&P 500 ETF", "State Street® SPDR® S&P 500® ETF Trust". Only spelling is levelled
// here (marks, dots, case, "&" for "and", the Thai word for "fund", an issuer rebrand), and
// the caller drops a key two securities share, so a match is the same name and never a near
// one. A fund renamed on its own is listed by hand in ETF_BY_OTHER_NAME.

/** The comparable form of a fund's name; "" when there is nothing to compare. */
export function fundNameKey(name: string | null | undefined): string {
  if (!name) return "";
  return name
    .replace(/[®™©]/g, "") // before NFKC, which spells ™ out as "TM"
    .normalize("NFKC")
    .replace(/ชื่อกองทุนหลัก|กองทุน/g, " ")
    .replace(/\./g, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}&%$]+/gu, " ")
    .trim()
    .replace(/ & /g, " and ")
    .replace(/^state street spdr /, "spdr ")
    .replace(/^vaneck vectors /, "vaneck ")
    .replace(/ index etf$/, " etf");
}

/**
 * US ETFs under a name the US listing doesn't show: a former one, or the registered one
 * where the listing is out of date. By {@link fundNameKey}. Each is the name SEC's own
 * filings give, or gave, the series of that ticker; add one only after checking it there.
 */
export const ETF_BY_OTHER_NAME: Readonly<Record<string, string>> = {
  "invesco dynamic leisure and entertainment etf": "PEJ",
  "ishares msci emerging markets etf": "EEM",
  "ishares russell 2000 etf": "IWM",
  "ishares semiconductor etf": "SOXX",
  "kraneshares global humanoid and embodied intelligence etf": "KOID",
  "spdr bridgewater all weather etf": "ALLW",
};

/** The SEC writes a master's country in Thai. */
export function isUsCountry(country: string | null | undefined): boolean {
  return !!country && /สหรัฐอเมริกา|united states/i.test(country);
}
