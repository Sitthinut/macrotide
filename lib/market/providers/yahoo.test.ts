import { afterEach, describe, expect, it, vi } from "vitest";
import { yahooProvider } from "./yahoo";

describe("yahooProvider timeouts", () => {
  afterEach(() => vi.restoreAllMocks());

  it("gives up on a timed-out request instead of retrying it", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockRejectedValue(new DOMException("The operation timed out", "TimeoutError"));

    await expect(yahooProvider.fetchSeries("^GSPC", "1mo", "1d")).rejects.toThrow(/timed out/);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
});

describe("a full history", () => {
  afterEach(() => vi.restoreAllMocks());
  const answer = (dataGranularity: string) =>
    vi.spyOn(globalThis, "fetch").mockImplementation(
      async () =>
        new Response(
          JSON.stringify({
            chart: {
              result: [
                {
                  meta: {
                    symbol: "EXUS",
                    currency: "USD",
                    dataGranularity,
                    regularMarketPrice: 10,
                  },
                  timestamp: [Date.UTC(2025, 0, 6) / 1000],
                  indicators: { quote: [{ close: [10] }] },
                },
              ],
            },
          }),
        ),
    );

  it("is asked for by dates, since range=max answers in months", async () => {
    const spy = answer("1d");
    await yahooProvider.fetchSeries("EXUS", "max", "1d");
    const url = new URL(String(spy.mock.calls[0][0]));
    expect(url.searchParams.get("range")).toBeNull();
    expect(url.searchParams.get("period1")).toBe("0");
  });

  it("is refused in monthly bars", async () => {
    answer("1mo");
    await expect(yahooProvider.fetchSeries("EXUS", "max", "1d")).rejects.toThrow(/1mo bars/);
  });
});
