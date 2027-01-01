// CLI entry point for the US ETF refresh job.
//
// Two passes over SEC filings (public-domain, no key), each picking its own ETFs: the
// top-N holdings from the latest N-PORT, then the yearly fee from the prospectus. Both
// are bounded per run; the long tail fills in via JIT warm-on-open from the detail page.
//
// Usage:
//   npm run jobs:refresh-etf-holdings [-- [--limit=N] [--symbols=A,B] [--top=N] [--stale-days=N]
//     [--fees-only]]
// --limit and --symbols apply to both passes, --top and --stale-days to holdings only.

import { fileURLToPath } from "node:url";
import { refreshEtfFees } from "../lib/jobs/refresh-etf-fees";
import { refreshEtfHoldings } from "../lib/jobs/refresh-etf-holdings";

export interface CliArgs {
  limit: number;
  symbols?: string[];
  topN: number;
  staleDays?: number;
  feesOnly: boolean;
}

/** Parse CLI argv into typed options. Pure — safe to unit-test. */
export function parseArgs(argv: string[]): CliArgs {
  let limit = 50;
  let topN = 50;
  let symbols: string[] | undefined;
  let staleDays: number | undefined;
  for (const arg of argv) {
    const limitM = arg.match(/^--limit=(\d+)$/);
    const symbolsM = arg.match(/^--symbols=(.+)$/);
    const topM = arg.match(/^--top=(\d+)$/);
    const staleM = arg.match(/^--stale-days=(\d+)$/);
    if (limitM) {
      limit = Number.parseInt(limitM[1], 10);
    } else if (symbolsM) {
      symbols = symbolsM[1]
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    } else if (topM) {
      topN = Number.parseInt(topM[1], 10);
    } else if (staleM) {
      staleDays = Number.parseInt(staleM[1], 10);
    }
  }
  return { limit, symbols, topN, staleDays, feesOnly: argv.includes("--fees-only") };
}

async function main() {
  if (process.env.DISABLE_JOBS === "1") {
    console.log("DISABLE_JOBS=1 — skipping ETF holdings refresh.");
    return;
  }
  const { limit, symbols, topN, staleDays, feesOnly } = parseArgs(process.argv.slice(2));
  const staleBefore =
    staleDays != null ? new Date(Date.now() - staleDays * 86_400_000).toISOString() : undefined;
  const scope = symbols ? `${symbols.length} explicit symbols` : `limit=${limit}`;

  if (!feesOnly) {
    console.log(`Refreshing ETF holdings (${scope}, top=${topN})…`);
    const r = await refreshEtfHoldings({ limit, symbols, topN, staleBefore });
    console.log(`  Selected:      ${r.selected}`);
    console.log(`  With holdings: ${r.withHoldings}`);
    console.log(`  Classified:    ${r.classified}`);
    console.log(`  Errored:       ${r.errored}`);
  }

  console.log(`Refreshing ETF fees (${scope})…`);
  const f = await refreshEtfFees({ limit, symbols });
  console.log(`  Selected:      ${f.selected}`);
  console.log(`  With a fee:    ${f.withFee}`);
  console.log(`  No fee at SEC: ${f.withoutFee}`);
  console.log(`  Errored:       ${f.errored}`);
  // SEC changing what it accepts looks like this, and would otherwise pass unnoticed.
  if (f.selected > 0 && f.errored === f.selected)
    throw new Error("No ETF's fee could be read from SEC.");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
