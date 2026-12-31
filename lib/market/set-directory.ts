// The directory of securities listed on the Stock Exchange of Thailand.
//
// Source: Twelve Data's reference endpoints, which need no key and spend no credits
// (its SET *prices* need a paid plan; those come from Yahoo). The exchange's own list
// sits behind bot protection, so it isn't used.
//
// Left out on purpose: NVDRs (PTT.R) and foreign-board lines, which are the same
// company under another settlement form. Infrastructure funds are missing upstream;
// one is added when somebody records it (lib/db/queries/listed-codes.ts).

import { providerFetch } from "./providers/http";
import { looksLikeSetCode } from "./set-symbols";

const BASE_URL = "https://api.twelvedata.com";

export type SetSecurityType = "stock" | "etf" | "reit" | "dr";

export interface SetListing {
  code: string;
  name: string;
  securityType: SetSecurityType;
}

interface DirectoryRow {
  symbol?: string;
  name?: string;
  type?: string;
}

/** A trust or fund that owns property or infrastructure, whatever the directory calls it. */
const PROPERTY =
  /\breit\b|real estate investment trust|\b(property|infrastructure|storage) fund\b/i;

/** What kind of security a listing is, from the directory's own type and the name. */
export function setSecurityType(name: string, type?: string): SetSecurityType {
  if (type === "Depositary Receipt") return "dr";
  if (type === "ETF") return "etf";
  return type === "REIT" || PROPERTY.test(name) ? "reit" : "stock";
}

/** Directory rows → listings. The directory writes a code's hyphen as a dot (SE.ED for
 * SE-ED) and marks an NVDR with a final .R, a foreign-board line with .F. */
export function parseSetDirectory(rows: readonly DirectoryRow[]): SetListing[] {
  const out = new Map<string, SetListing>();
  for (const r of rows) {
    const symbol = r.symbol?.trim().toUpperCase();
    const name = r.name?.trim();
    if (!symbol || !name || /\.[RF]$/.test(symbol)) continue;
    const code = symbol.replaceAll(".", "-");
    if (!looksLikeSetCode(code) || out.has(code)) continue;
    out.set(code, { code, name, securityType: setSecurityType(name, r.type) });
  }
  return [...out.values()];
}

async function fetchRows(path: string, type?: string): Promise<DirectoryRow[]> {
  const res = await providerFetch(new URL(`${BASE_URL}/${path}?exchange=SET`), {
    headers: { Accept: "application/json" },
    cache: "no-store",
  });
  if (!res.ok) throw new Error(`SET directory (${path}) returned ${res.status}`);
  const json = (await res.json()) as { data?: DirectoryRow[] };
  if (!Array.isArray(json.data)) throw new Error(`SET directory (${path}) sent no list`);
  return type ? json.data.map((r) => ({ ...r, type })) : json.data;
}

/** Every SET listing. An ETF wins a code both lists carry. */
export async function fetchSetDirectory(): Promise<SetListing[]> {
  const [etfs, stocks] = await Promise.all([fetchRows("etfs", "ETF"), fetchRows("stocks")]);
  return parseSetDirectory([...etfs, ...stocks]);
}
