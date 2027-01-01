// What a holding says about its index: proof only from a fund that really tracks one, and
// looser evidence kept apart, so nothing downstream takes a comparison for tracking.
import { expect, it } from "vitest";
import { getMarketDb, runWithDbContext } from "@/lib/db/context";
import { createBucket } from "@/lib/db/queries/buckets";
import { listHoldings } from "@/lib/db/queries/holdings";
import { createHoldingViaLedger } from "@/lib/db/queries/project-holdings";
import { fundCatalog, fundShareClasses, usSecurities } from "@/lib/db/schema";
import { makeTestDbContext } from "@/tests/db-helpers";

it("tells a fund that tracks an index from one that only compares itself with it", () => {
  const facts = runWithDbContext(makeTestDbContext(), () => {
    const db = getMarketDb();
    const fund = (abbr: string, style: string, master: string | null) => {
      const projId = `P-${abbr}`;
      db.insert(fundCatalog)
        .values({
          projId,
          abbrName: abbr,
          englishName: abbr,
          status: "active",
          assetClass: "equity",
          managementStyle: style,
          isFeederFund: master != null,
          feederMasterFund: master,
          regionFocus: "global",
          indexFamily: "MSCI World",
        })
        .run();
      db.insert(fundShareClasses).values({ projId, className: "main", ticker: abbr }).run();
    };
    fund("EXAMPLE-TRACKER", "PN", "iShares MSCI World ETF");
    fund("EXAMPLE-QUALITY", "PN", "iShares Edge MSCI World Quality Factor UCITS ETF");
    fund("EXAMPLE-ACTIVE", "AN", "Example World Growth Fund");
    for (const [symbol, name] of [
      ["XWLD", "iShares MSCI World ETF"],
      ["XEQW", "Example S&P 500 Equal Weight ETF"],
    ])
      db.insert(usSecurities).values({ symbol, name, securityType: "etf", status: "active" }).run();
    createBucket({ id: "b", name: "B", typeLabel: null, icon: null, color: null, brokerage: "X" });
    const hold = (ticker: string, quoteSource: string) =>
      createHoldingViaLedger({
        bucketId: "b",
        ticker,
        englishName: ticker,
        quoteSource,
        units: 1,
        avgCost: 1,
      });
    for (const t of ["EXAMPLE-TRACKER", "EXAMPLE-QUALITY", "EXAMPLE-ACTIVE"])
      hold(t, "thai_mutual_fund");
    hold("XWLD", "market");
    hold("XEQW", "market");
    hold("Savings", "cash");
    return Object.fromEntries(listHoldings().map((h) => [h.ticker, h.indexFacts]));
  }) as Record<string, unknown>;

  expect(facts["EXAMPLE-TRACKER"]).toEqual({
    tracks: "MSCI World",
    family: "MSCI World",
    region: "global",
  });
  expect(facts["EXAMPLE-QUALITY"]).toMatchObject({ tracks: "MSCI World Quality Factor" });
  expect(facts["EXAMPLE-ACTIVE"]).toEqual({
    tracks: null,
    family: "MSCI World",
    region: "global",
  });
  expect(facts.XWLD).toMatchObject({ tracks: "MSCI World" });
  expect(facts.XEQW).toMatchObject({ tracks: "S&P 500 Example Equal Weight" });
  expect(facts.Savings).toBeUndefined();
});
