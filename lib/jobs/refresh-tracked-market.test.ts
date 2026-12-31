// Unit tests for the tracked-market refresh job + the held-market deep-warm.
//
// Strategy: inject the held-ref lister and the refreshSymbols batcher so these
// run without a DB or network. Assertions are on the depth split: held `market`
// positions warm to "max" (processed first so they win the de-dup), while
// USD/THB and held funds/manual stay at the shallow range.

import { describe, expect, it, vi } from "vitest";
import { refreshTrackedMarket } from "./refresh-tracked-market";

type Ref = { source: string; ticker: string };
const okResults = (refs: Ref[]) => refs.map((r) => ({ ...r, ok: true }));

describe("refreshTrackedMarket — depth split", () => {
  it("warms held market positions at max and USD/THB at the shallow range", async () => {
    const refresh = vi.fn(async (refs: Ref[], _range?: string) => okResults(refs));
    const held: Ref[] = [{ source: "market", ticker: "VWO" }];

    await refreshTrackedMarket({
      range: "6mo",
      _listHeld: () => held,
      _listHeldCurrencies: () => [],
      _refreshSymbols: refresh,
    });

    // Two batches: deep (held market → max) first, then shallow (USD/THB, for the benchmarks).
    expect(refresh).toHaveBeenCalledTimes(2);
    const [deepRefs, deepRange] = refresh.mock.calls[0];
    const [shallowRefs, shallowRange] = refresh.mock.calls[1];
    expect(shallowRefs).toEqual([{ source: "market", ticker: "THB=X" }]);
    expect(deepRange).toBe("max");
    expect(deepRefs).toEqual([{ source: "market", ticker: "VWO" }]);
    expect(shallowRange).toBe("6mo");
  });

  it("USD/THB takes the max slot when a held position needs it, and is fetched once", async () => {
    const refresh = vi.fn(async (refs: Ref[], _range?: string) => okResults(refs));

    await refreshTrackedMarket({
      _listHeld: () => [{ source: "market", ticker: "VOO" }],
      _listHeldCurrencies: () => ["USD"],
      _refreshSymbols: refresh,
    });

    expect(refresh).toHaveBeenCalledTimes(1);
    expect(refresh.mock.calls[0][0]).toContainEqual({ source: "market", ticker: "THB=X" });
    expect(refresh.mock.calls[0][1]).toBe("max");
  });

  it("keeps held funds / manual positions at the shallow range (only market deepens)", async () => {
    const refresh = vi.fn(async (refs: Ref[], _range?: string) => okResults(refs));
    const held: Ref[] = [
      { source: "thai_mutual_fund", ticker: "FUND-A" },
      { source: "manual", ticker: "GOLD-BAR" },
    ];

    await refreshTrackedMarket({
      range: "1y",
      _listHeld: () => held,
      _listHeldCurrencies: () => [],
      _refreshSymbols: refresh,
    });

    // No held market refs → no deep batch; everything in one shallow call.
    expect(refresh).toHaveBeenCalledTimes(1);
    const [shallowRefs, shallowRange] = refresh.mock.calls[0];
    expect(shallowRange).toBe("1y");
    expect(shallowRefs).toContainEqual({ source: "thai_mutual_fund", ticker: "FUND-A" });
    expect(shallowRefs).toContainEqual({ source: "manual", ticker: "GOLD-BAR" });
  });

  it("aggregates ok/failed counts across both batches", async () => {
    const refresh = vi.fn(async (refs: Ref[], _range?: string) =>
      refs.map((r) => ({
        ...r,
        ok: r.ticker !== "BAD",
        error: r.ticker === "BAD" ? "no data" : undefined,
      })),
    );
    const held: Ref[] = [
      { source: "market", ticker: "VWO" },
      { source: "market", ticker: "BAD" },
    ];

    const res = await refreshTrackedMarket({
      _listHeld: () => held,
      _listHeldCurrencies: () => [],
      _refreshSymbols: refresh,
    });

    expect(res.requested).toBe(res.ok + res.failed);
    expect(res.failed).toBe(1);
    expect(res.errors).toContainEqual({ source: "market", ticker: "BAD", error: "no data" });
  });

  it("warms the FX series a held foreign currency needs, deep, alongside the NAV", async () => {
    const refresh = vi.fn(async (refs: Ref[], _range?: string) => okResults(refs));
    const held: Ref[] = [{ source: "market", ticker: "VOO" }];

    await refreshTrackedMarket({
      _listHeld: () => held,
      // A held USD position needs USD→THB (`THB=X`); USD converts directly, no `USD=X`.
      _listHeldCurrencies: () => ["USD", "THB"],
      _refreshSymbols: refresh,
    });

    const [deepRefs, deepRange] = refresh.mock.calls[0];
    expect(deepRange).toBe("max");
    expect(deepRefs).toContainEqual({ source: "market", ticker: "THB=X" });
    expect(deepRefs).not.toContainEqual({ source: "market", ticker: "USD=X" });
  });

  it("adds no FX ref to the deep batch when every holding is THB", async () => {
    const refresh = vi.fn(async (refs: Ref[], _range?: string) => okResults(refs));
    // A held market position gives us a deep batch to inspect; all-THB currencies.
    const held: Ref[] = [{ source: "market", ticker: "SET.BK" }];

    await refreshTrackedMarket({
      _listHeld: () => held,
      _listHeldCurrencies: () => ["THB"],
      _refreshSymbols: refresh,
    });

    // USD/THB stays in the shallow batch, where the benchmarks need it.
    const [deepRefs] = refresh.mock.calls[0];
    expect((deepRefs as Ref[]).some((r) => r.ticker.endsWith("=X"))).toBe(false);
  });
});
