import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchSetDividends, lookUpSetSecurity, yahooProvider } from "./yahoo";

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

const at = (day: string, hour = 3) => Date.parse(`${day}T0${hour}:00:00Z`) / 1000;

/** A chart answer for a made-up SET stock that split 10-for-1 on 2025-05-06. */
function chart(over: { meta?: object; events?: object; days?: [string, number | null][] } = {}) {
  const days = over.days ?? [
    ["2025-05-02", 9.8],
    ["2025-05-06", 10.1],
    ["2025-05-07", 10.3],
  ];
  return {
    chart: {
      result: [
        {
          meta: {
            symbol: "EXTH.BK",
            currency: "THB",
            exchangeName: "SET",
            longName: "Example Thailand PCL",
            dataGranularity: "1d",
            regularMarketPrice: 10.3,
            chartPreviousClose: 10.1,
            regularMarketTime: at("2025-05-07", 9),
            ...over.meta,
          },
          timestamp: days.map(([d]) => at(d)),
          indicators: { quote: [{ close: days.map(([, c]) => c) }] },
          events: over.events ?? {
            splits: { a: { date: at("2025-05-06"), numerator: 10, denominator: 1 } },
          },
        },
      ],
    },
  };
}
const answer = (body: unknown, status = 200) =>
  vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async () => new Response(JSON.stringify(body), { status }));

describe("Yahoo prices", () => {
  afterEach(() => vi.restoreAllMocks());

  it("asks for a full history by dates, since range=max answers in months", async () => {
    const spy = answer(chart());
    await yahooProvider.fetchSeries("EXTH.BK", "max", "1d");
    const url = new URL(String(spy.mock.calls[0][0]));
    expect(url.searchParams.get("range")).toBeNull();
    expect(url.searchParams.get("period1")).toBe("0");
    expect(url.searchParams.get("interval")).toBe("1d");
  });

  it("refuses monthly bars rather than dating a month-end price at its start", async () => {
    answer(chart({ meta: { dataGranularity: "1mo" } }));
    await expect(yahooProvider.fetchSeries("EXTH.BK", "max", "1d")).rejects.toThrow(/1mo bars/);
  });

  it("refuses a SET stock priced in another currency", async () => {
    answer(chart({ meta: { currency: "USD" } }));
    await expect(yahooProvider.fetchSeries("EXTH.BK", "1y", "1d")).rejects.toThrow(/not THB/);
  });

  it("puts a SET stock's prices from before a split back to what was quoted", async () => {
    answer(chart());
    const { series } = await yahooProvider.fetchSeries("EXTH.BK", "max", "1d");
    expect(series.map((p) => p.close)).toEqual([98, 10.1, 10.3]);
  });

  it("leaves other symbols' prices as Yahoo sends them", async () => {
    answer(chart({ meta: { symbol: "EXUS", currency: "USD" } }));
    const { series } = await yahooProvider.fetchSeries("EXUS", "max", "1d");
    expect(series.map((p) => p.close)).toEqual([9.8, 10.1, 10.3]);
  });
});

describe("SET dividends from Yahoo", () => {
  afterEach(() => vi.restoreAllMocks());

  it("restates a dividend from before a split, and keeps later ones", async () => {
    answer(
      chart({
        events: {
          splits: { a: { date: at("2025-05-06"), numerator: 10, denominator: 1 } },
          dividends: {
            b: { date: at("2025-03-03"), amount: 0.4 },
            c: { date: at("2025-09-10"), amount: 0.25 },
          },
        },
      }),
    );
    const r = await fetchSetDividends("EXTH.BK");
    expect(r.fetched).toBe(true);
    expect(r.dividends.map((d) => [d.exDate, d.cashAmount])).toEqual([
      ["2025-09-10", 0.25],
      ["2025-03-03", 4],
    ]);
    expect(r.splits).toEqual([{ exDate: "2025-05-06", ratio: 10 }]);
    expect(r.dividends[0].payableDate).toBeNull();
  });

  it("counts a dividend listed on its ex-date and record date once, on the ex-date", async () => {
    answer(
      chart({
        events: {
          dividends: {
            a: { date: at("2024-01-26"), amount: 0.2 },
            b: { date: at("2024-01-30"), amount: 0.2 },
            c: { date: at("2024-02-01"), amount: 0.5 },
          },
        },
      }),
    );
    const { dividends } = await fetchSetDividends("EXTH.BK");
    expect(dividends.map((d) => [d.exDate, d.cashAmount])).toEqual([
      ["2024-02-01", 0.5],
      ["2024-01-26", 0.2],
    ]);
  });

  it("reads a refusal as not fetched, never as no dividends", async () => {
    answer({ chart: { error: { code: "x", description: "y" } } }, 403);
    expect(await fetchSetDividends("EXTH.BK")).toEqual({ fetched: false, dividends: [] });
  });
});

describe("asking Yahoo whether a code is on the SET", () => {
  afterEach(() => vi.restoreAllMocks());

  it("names a listed one, denies an unknown one, and throws when refused", async () => {
    answer(chart());
    expect(await lookUpSetSecurity("EXTH.BK")).toEqual({ name: "Example Thailand PCL" });
    vi.restoreAllMocks();
    answer({ chart: { result: null, error: { code: "Not Found", description: "none" } } }, 404);
    expect(await lookUpSetSecurity("NOPE.BK")).toBeNull();
    vi.restoreAllMocks();
    answer("Too Many Requests", 429);
    await expect(lookUpSetSecurity("EXTH.BK")).rejects.toThrow(/429/);
  });
});
