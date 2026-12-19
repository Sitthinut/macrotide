import { describe, expect, it } from "vitest";
import { dropReshapedDuplicates, type SyncedOrderRow, sameBrokerOrder } from "./broker-dedupe";

const row = (o: Partial<SyncedOrderRow> = {}): SyncedOrderRow => ({
  kind: "buy",
  ticker: "EXAMPLE-FUND-B",
  tradeDate: "2025-02-03",
  units: 143.2109,
  amount: -1234.56,
  externalId: "example-broker:000000000001:c:2025-02-03|EXAMPLE-FUND-A|switch|1234.56:in",
  ...o,
});
const legs = row({
  tradeDate: "2025-02-10",
  externalId: "example-broker:000000000001:c:2025-02-10|EXAMPLE-FUND-B|buy|1234.56",
});

describe("sameBrokerOrder", () => {
  it("matches one trade reported on its order day and on its allotment day", () => {
    expect(sameBrokerOrder(row(), legs)).toBe(true);
  });

  it("needs the same broker account", () => {
    expect(sameBrokerOrder(row(), { ...legs, externalId: "example-broker:000000000002:x" })).toBe(
      false,
    );
    expect(sameBrokerOrder(row(), { ...legs, externalId: null })).toBe(false);
  });

  it("needs units, and the same units, amount, kind and fund", () => {
    expect(sameBrokerOrder(row({ units: null }), legs)).toBe(false);
    expect(sameBrokerOrder(row({ units: 143.22 }), legs)).toBe(false);
    expect(sameBrokerOrder(row({ amount: -1234.57 }), legs)).toBe(false);
    expect(sameBrokerOrder(row({ kind: "sell" }), legs)).toBe(false);
    expect(sameBrokerOrder(row({ ticker: "example-fund-b" }), legs)).toBe(true);
    expect(sameBrokerOrder(row({ ticker: "EXAMPLE-FUND-C" }), legs)).toBe(false);
  });

  it("stops at two weeks apart", () => {
    expect(sameBrokerOrder(row(), { ...legs, tradeDate: "2025-02-17" })).toBe(true);
    expect(sameBrokerOrder(row(), { ...legs, tradeDate: "2025-02-18" })).toBe(false);
  });

  it("never matches a dividend", () => {
    expect(sameBrokerOrder(row({ kind: "dividend" }), { ...legs, kind: "dividend" })).toBe(false);
  });
});

describe("dropReshapedDuplicates", () => {
  it("lets each ledger row absorb one incoming row", () => {
    const twin = row({ externalId: `${row().externalId}-2` });
    expect(dropReshapedDuplicates([row(), twin], [legs])).toEqual({ rows: [twin], skipped: 1 });
  });

  it("leaves a row whose id the ledger has to the id check, and keeps its ledger row for it", () => {
    const sameId = row({ externalId: legs.externalId, tradeDate: legs.tradeDate });
    const lookAlike = row();
    const { rows } = dropReshapedDuplicates([lookAlike, sameId], [legs]);
    expect(rows).toEqual([lookAlike, sameId]);
  });

  it("passes rows no broker sent", () => {
    const manual = row({ externalId: null });
    expect(dropReshapedDuplicates([manual], [legs]).rows).toEqual([manual]);
  });
});
