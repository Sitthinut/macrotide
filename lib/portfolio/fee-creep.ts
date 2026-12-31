// Fee-creep analysis layer.
//
// For each share class the user holds, if the catalog contains a cheaper one with
// the same exposure in the same tax wrapper, surface a finding. "Same exposure" is the
// same index when the held fund's is known, else the same master fund or the same asset
// class, region and style (`basis` says which). This is the product's headline promise:
// "comparable exposure, lower fee." The analysis is deterministic — no AI calls.
//
// Data flow:
//   holdings (listHoldings)
//   → share class + parent fund via resolveFundClass, with that class's own fee
//   → cheaper peers from getCheaperAlternatives over a per-asset-class pool
//
// Holdings that have no catalog match, no published TER, or no cheaper peers are
// silently omitted — the caller only sees actionable findings.

import {
  type AlternativeBasis,
  alternativesPool,
  getCheaperAlternatives,
  resolveFundClass,
  type ShareClassListItem,
} from "@/lib/db/queries/funds";
import { listHoldings } from "@/lib/db/queries/holdings";

/** One cheaper share class, as the fee check shows it. */
export interface FeeCreepAlternative {
  projId: string;
  /** The share-class code the user would hold. */
  ticker: string;
  englishName: string | null;
  assetClass: string | null;
  ter: number;
  /** Another class of the fund already held, not a different fund. */
  sameFund: boolean;
  /** Why it is comparable: the same fund, index or master fund, or only a similar exposure. */
  basis: AlternativeBasis;
  /** False when only its own fee is known to be lower, not the cost with a master fund's. */
  cheaperInTotal: boolean;
}

export interface FeeCreepFinding {
  /** The share-class code the user holds. */
  heldTicker: string;
  /** Display name for the held fund (englishName from catalog, else ticker). */
  heldName: string;
  /** Current TER (%) being paid. */
  heldTer: number;
  /** Asset class (equity / bond / alternative / cash). Null when catalog entry has no class. */
  assetClass: string | null;
  /**
   * Cheaper classes with the same exposure and tax wrapper, capped at 3: those known to
   * cost less in total first, each group cheapest-first.
   */
  alternatives: FeeCreepAlternative[];
  /**
   * Potential annual saving on the own fee in percentage-points against the first
   * alternative: heldTer − alternatives[0].ter.
   */
  savingsPp: number;
}

/**
 * Compute fee-creep findings for the caller's current portfolio. Must be called
 * inside a DB context (route handler or test).
 *
 * Returns one finding per held share class that has:
 *   - a catalog match
 *   - a published TER of its own
 *   - at least one strictly cheaper active peer with the same exposure in the same
 *     tax wrapper (see getCheaperAlternatives)
 *
 * Sorted by `savingsPp` descending so the biggest potential saving is first.
 */
export function computeFeeCreep(): FeeCreepFinding[] {
  // Deduplicate tickers — a user might hold the same fund across multiple buckets.
  // A cash account is named by the user and a US holding has its own catalog, so
  // neither may match a Thai fund that happens to share its name.
  const holdings = new Map(
    listHoldings()
      .filter((h) => h.quoteSource !== "cash" && h.quoteSource !== "market")
      .map((h) => [h.ticker, h]),
  );

  // The cheaper-peer pool depends only on asset class, so build ONE per distinct
  // class rather than one per holding.
  const pools = new Map<string | null, ShareClassListItem[]>();
  const poolFor = (assetClass: string | null) => {
    let pool = pools.get(assetClass);
    if (!pool) {
      pool = alternativesPool(assetClass);
      pools.set(assetClass, pool);
    }
    return pool;
  };

  const findings: FeeCreepFinding[] = [];
  for (const [ticker, holding] of holdings) {
    const held = resolveFundClass(holding)?.item;
    if (held?.ter == null) continue;
    const alternatives = getCheaperAlternatives(held, 3, poolFor(held.assetClass)).map((c) => ({
      projId: c.projId,
      ticker: c.ticker,
      englishName: c.englishName,
      assetClass: c.assetClass,
      ter: c.ter as number, // the pool holds only classes with a published fee
      sameFund: c.projId === held.projId,
      basis: c.basis,
      cheaperInTotal: c.cheaperInTotal,
    }));
    if (alternatives.length === 0) continue; // already among the cheapest — nothing to flag

    findings.push({
      heldTicker: ticker,
      heldName: held.englishName ?? ticker,
      heldTer: held.ter,
      assetClass: held.assetClass,
      alternatives,
      savingsPp: Math.round((held.ter - alternatives[0].ter) * 100) / 100,
    });
  }

  // Biggest saving first.
  findings.sort((a, b) => b.savingsPp - a.savingsPp);
  return findings;
}
