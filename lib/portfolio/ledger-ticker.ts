// A renamed fund shows its current code, but its ledger rows keep the code they were
// recorded under. Activity recorded for that held position goes under the ledger
// code, so it offsets those units instead of opening a second position.

/** The code a held position's ledger rows carry, and the portfolio it is held in. */
export interface HeldLedgerCode {
  ticker: string;
  bucketId: string;
}

/** The code a fund row is saved under in `bucketId`: the held position's ledger code
 * when the row was opened for it in that portfolio, else the symbol shown. */
export function savedTicker(
  row: { ticker: string; ledger?: HeldLedgerCode },
  bucketId: string,
): string {
  const ledger = row.ledger;
  return ledger?.bucketId === bucketId ? ledger.ticker : row.ticker;
}
