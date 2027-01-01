import { afterEach, describe, expect, it, vi } from "vitest";
import { etfFeeReader, parseExpenseRatios, parseProspectusFeed } from "./etf-expense";
import { __resetMfTickerMapCache } from "./providers/edgar-nport";

const member = (dimension: string, value: string) =>
  `<xbrldi:explicitMember dimension="${dimension}">${value}</xbrldi:explicitMember>`;
/** A context as filers write it: the fund is in its body, whatever its id. */
const context = (id: string, members: string) =>
  `<context id="${id}"><entity><identifier scheme="http://www.sec.gov/CIK">0000000001</identifier>` +
  `<segment>${members}</segment></entity><period><startDate>2026-02-01</startDate>` +
  `<endDate>2026-02-01</endDate></period></context>`;
const fund = (id: string, series: string, cls: string, axis = "oef:ClassAxis") =>
  context(
    id,
    member("dei:LegalEntityAxis", `ck0000000001:${series}Member`) +
      member(axis, `ck0000000001:${cls}Member`),
  );
const fact = (ctx: string, value: string, tag = "oef:ExpensesOverAssets") =>
  `<${tag}\n      contextRef="${ctx}"\n      decimals="4"\n      unitRef="pure">${value}</${tag}>`;
const xbrl = (...parts: string[]) => `<xbrl>${parts.join("\n")}</xbrl>`;

const S1 = "S000000001";
const S2 = "S000000002";
const C1 = "C000000001";
const C2 = "C000000002";

describe("parseExpenseRatios", () => {
  it("finds the fund in the context's body, so an opaque context id works", () => {
    const fees = parseExpenseRatios(
      xbrl(fund("c-3", S1, C1), fund("c-4", S2, C2), fact("c-3", "0.0035"), fact("c-4", "0.0056")),
    );
    expect([...fees]).toEqual([
      [C1, 0.0035],
      [C2, 0.0056],
    ]);
  });

  it("stores the fee before a waiver, and nothing when only the net fee is given", () => {
    const net = "oef:NetExpensesOverAssets";
    const fees = parseExpenseRatios(
      xbrl(
        fund("c-1", S1, C1),
        fund("c-2", S2, C2),
        fact("c-1", "0.0086"),
        fact("c-1", "0.0057", net),
        fact("c-2", "0.0020", net),
      ),
    );
    expect([...fees]).toEqual([[C1, 0.0086]]);
  });

  it("reads the older tag prefix too", () => {
    const xml = xbrl(
      fund("c-1", S1, C1, "rr:ProspectusShareClassAxis"),
      fact("c-1", "0.0045", "rr:ExpensesOverAssets"),
    );
    expect(parseExpenseRatios(xml).get(C1)).toBe(0.0045);
  });

  it("files a fee by series only when its context names no class", () => {
    const xml = xbrl(
      context("a", member("dei:LegalEntityAxis", `x:${S1}Member`)),
      context("b", member("oef:ClassAxis", `x:${C2}Member`)),
      fact("a", "0.0009"),
      fact("b", "0.0075"),
    );
    expect([...parseExpenseRatios(xml)]).toEqual([
      [S1, 0.0009],
      [C2, 0.0075],
    ]);
  });

  it("gives no fee where a fund has two different ones, and one where it is repeated", () => {
    const xml = xbrl(
      fund("old", S1, C1),
      fund("new", S1, C1),
      fund("same", S2, C2),
      fact("old", "0.0095"),
      fact("new", "0.0075"),
      fact("same", "0.0010"),
      fact("same", "0.001"),
    );
    expect(parseExpenseRatios(xml).get(C1)).toBeNull();
    expect(parseExpenseRatios(xml).get(C2)).toBe(0.001);
  });

  it("corrects a percent tagged as a fraction only when the cost example proves it", () => {
    const example = (ctx: string, usd: string) => fact(ctx, usd, "oef:ExpenseExampleYear01");
    const read = (...facts: string[]) =>
      parseExpenseRatios(xbrl(fund("c", S1, C1), ...facts)).get(C1);
    expect(read(fact("c", "0.35"), example("c", "35"))).toBeCloseTo(0.0035, 10);
    // A tiny fund really can cost this much before its waiver.
    expect(
      read(fact("c", "0.35"), fact("c", "0.0035", "oef:NetExpensesOverAssets"), example("c", "36")),
    ).toBe(0.35);
    expect(read(fact("c", "0.1244"), example("c", "1,203"))).toBe(0.1244);
    expect(read(fact("c", "35"))).toBeNull();
  });

  it("skips empty facts and contexts it can't find", () => {
    expect(parseExpenseRatios(xbrl(fact("gone", "0.0035"), fact("c", ""))).size).toBe(0);
  });
});

const entry = (form: string, filedOn: string, accession: string, tagged = true) =>
  `<entry><content type="text/xml"><accession-number>${accession}</accession-number>` +
  `<filing-date>${filedOn}</filing-date><filing-type>${form}</filing-type>` +
  `${tagged ? "<xbrl_href>https://www.sec.gov/x</xbrl_href>" : ""}</content></entry>`;

describe("parseProspectusFeed", () => {
  it("keeps tagged prospectuses and supplements, newest first, each once", () => {
    const feed = [
      entry("485BPOS", "2026-04-29", "0000000001-26-000001"),
      entry("485BPOS", "2026-04-29", "0000000001-26-000001"),
      entry("497", "2026-07-27", "0000000001-26-000002"),
      entry("497", "2026-08-01", "0000000001-26-000003", false),
      entry("497K", "2026-08-02", "0000000001-26-000004"),
      entry("N-CSR", "2026-09-01", "0000000001-26-000005"),
    ].join("");
    expect(parseProspectusFeed(feed)).toEqual([
      { accession: "0000000001-26-000002", filedOn: "2026-07-27" },
      { accession: "0000000001-26-000001", filedOn: "2026-04-29" },
    ]);
  });
});

describe("etfFeeReader", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    __resetMfTickerMapCache();
  });

  const YEARLY = "0000000001-26-000001";
  const SUPPLEMENT = "0000000001-26-000002";
  const directory = JSON.stringify({
    fields: ["cik", "seriesId", "classId", "symbol"],
    data: [
      [1, S1, C1, "AAA"],
      [1, S2, C2, "BBB"],
    ],
  });

  /** SEC, answering by URL part; anything else is a 404. */
  function sec(pages: Record<string, string>) {
    const urls: string[] = [];
    vi.stubGlobal("fetch", async (input: string) => {
      urls.push(input);
      const hit = Object.keys(pages).find((part) => input.includes(part));
      return hit ? new Response(pages[hit]) : new Response("", { status: 404 });
    });
    return urls;
  }
  const filing = (accession: string, xml: string) => {
    const dir = accession.replace(/-/g, "");
    return {
      [`${dir}/index.json`]: JSON.stringify({
        directory: { item: [{ name: "x_lab.xml" }, { name: "x_htm.xml" }] },
      }),
      [`${dir}/x_htm.xml`]: xml,
    };
  };

  it("takes the newest filing that names the class, and reads a shared one once", async () => {
    const urls = sec({
      "company_tickers_mf.json": directory,
      [`CIK=${S1}`]:
        entry("497", "2026-07-27", SUPPLEMENT) + entry("485BPOS", "2026-04-29", YEARLY),
      [`CIK=${S2}`]:
        entry("497", "2026-07-27", SUPPLEMENT) + entry("485BPOS", "2026-04-29", YEARLY),
      ...filing(SUPPLEMENT, xbrl(fund("c", S1, C1), fact("c", "0.0099"))),
      ...filing(
        YEARLY,
        xbrl(fund("c", S1, C1), fund("d", S2, C2), fact("c", "0.0069"), fact("d", "0.0040")),
      ),
    });
    const read = etfFeeReader();
    expect(await read("AAA")).toEqual({ status: "ok", ter: 0.0099, filedOn: "2026-07-27" });
    expect(await read("bbb")).toEqual({ status: "ok", ter: 0.004, filedOn: "2026-04-29" });
    expect(urls.filter((u) => u.includes("x_htm.xml"))).toHaveLength(2);
    // EDGAR refuses a count its own form doesn't offer.
    expect(urls.find((u) => u.includes("browse-edgar"))).toContain("count=100&");
  });

  it("tells a fund without a fee from SEC not answering", async () => {
    sec({
      "company_tickers_mf.json": directory,
      [`CIK=${S1}`]: entry("485BPOS", "2026-04-29", YEARLY, false),
      [`CIK=${S2}`]: entry("485BPOS", "2026-04-29", YEARLY),
    });
    const read = etfFeeReader();
    expect(await read("NOTAFUND")).toEqual({ status: "none" });
    expect(await read("AAA")).toEqual({ status: "none" });
    expect(await read("BBB")).toEqual({ status: "error" });
    sec({ "company_tickers_mf.json": directory, [`CIK=${S1}`]: "<feed></feed>" });
    expect(await read("AAA")).toEqual({ status: "error" });
  });

  it("gives no fee from an older filing when a newer one can't be looked into", async () => {
    sec({
      "company_tickers_mf.json": directory,
      [`CIK=${S1}`]:
        entry("485BPOS", "2026-02-26", SUPPLEMENT) + entry("485BPOS", "2025-02-26", YEARLY),
      [`${SUPPLEMENT.replace(/-/g, "")}/index.json`]: JSON.stringify({
        directory: { item: [{ name: "x.htm" }, { name: "x.xsd" }] },
      }),
      ...filing(YEARLY, xbrl(fund("c", S1, C1), fact("c", "0.0097"))),
    });
    expect(await etfFeeReader()("AAA")).toEqual({ status: "none" });
  });

  it("is an error when the ticker directory can't be read", async () => {
    sec({});
    expect(await etfFeeReader()("AAA")).toEqual({ status: "error" });
  });
});
