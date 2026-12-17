import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";

// The routes run in the test's own database.
vi.mock("@/lib/api/with-db", () => ({ withDb: (fn: () => unknown) => fn() }));

import { GET as getUnderCode } from "@/app/api/fund-classes/under-code/route";
import { POST as postProposal } from "@/app/api/holdings/propose/route";
import { POST as postTransactions } from "@/app/api/transactions/route";
import { runWithDbContext } from "@/lib/db/context";
import { createBucket } from "@/lib/db/queries/buckets";
import { listHoldings } from "@/lib/db/queries/holdings";
import { deleteHoldingViaLedger } from "@/lib/db/queries/project-holdings";
import { fundCatalog, fundShareClasses, holdings as holdingsTable } from "@/lib/db/schema";
import { applyHoldingProposal } from "@/lib/portfolio/apply-holding-proposal";
import {
  FundChoiceError,
  fundChoicesFor,
  recordTransactions,
  type TransactionInput,
  txnInput,
} from "@/lib/portfolio/record-transactions";
import {
  type CodeFund,
  type CodeFunds,
  datedClosedFund,
  fundChoice,
  previewLink,
} from "@/lib/portfolio/reused-code";
import { makeTestDbContext } from "@/tests/db-helpers";

// A code two funds have carried: an old fund that closed, and a live one that took
// the code later. An entry is linked to the fund the dates say, unless the operator
// picks the other one, and every write says which fund it linked to. Synthetic codes.

const CODE = "EXAMPLE-REUSED";
const day = (daysAgo: number) =>
  new Date(Date.now() - daysAgo * 86_400_000).toISOString().slice(0, 10);

describe("the date rule", () => {
  const windows = (closedUntil: string, liveFrom: string) => [
    { id: "closed", from: day(400), until: closedUntil, datedAndClosed: true },
    { id: "live", from: liveFrom, until: "9999-12-31", datedAndClosed: false },
  ];

  it("is the closed fund before its cancel date and the live fund's start", () => {
    expect(datedClosedFund(windows(day(45), day(34)), day(60))?.id).toBe("closed");
  });

  it("is the closed fund on its cancel date, as its last NAV is", () => {
    expect(datedClosedFund(windows(day(45), day(34)), day(45))?.id).toBe("closed");
  });

  it("is never the closed fund after its cancel date", () => {
    expect(datedClosedFund(windows(day(45), day(34)), day(44))).toBeNull();
    expect(datedClosedFund(windows(day(45), day(34)), day(40))).toBeNull();
  });

  it("leaves a date both funds cover to the live fund", () => {
    expect(datedClosedFund(windows(day(30), day(34)), day(32))).toBeNull();
  });

  it("leaves a fund with unknown dates to the live fund", () => {
    const funds = [
      { id: "closed", from: day(400), until: day(45), datedAndClosed: false },
      { id: "live", from: day(34), until: "9999-12-31", datedAndClosed: false },
    ];
    expect(datedClosedFund(funds, day(60))).toBeNull();
  });
});

/** A preview the test expects to exist. */
function must<T>(v: T | null): T {
  if (v === null) throw new Error("expected a preview");
  return v;
}

describe("the preview of which fund an entry links to", () => {
  const closed: CodeFund = {
    projId: "P-CLOSED",
    name: "Example Closed Fund",
    closed: true,
    closedOn: "2024-09-30",
    startedOn: "2020-01-15",
    from: "2020-01-01",
    until: "2024-09-30",
    datedAndClosed: true,
    holdable: true,
    classes: [],
  };
  const live: CodeFund = {
    projId: "P-ACTIVE",
    name: "Example Live Fund",
    closed: false,
    closedOn: null,
    startedOn: "2024-11-01",
    from: "2024-10-18",
    until: "9999-12-31",
    datedAndClosed: false,
    holdable: true,
    classes: [],
  };
  const code = (over: Partial<CodeFunds> = {}): CodeFunds => ({
    ticker: CODE,
    funds: [closed, live],
    defaultProjId: "P-ACTIVE",
    heldAs: null,
    ...over,
  });

  const closedOpt = { projId: "P-CLOSED", label: "Closed · until Sep 30, 2024", classes: [] };
  const liveOpt = { projId: "P-ACTIVE", label: "Live · since Nov 1, 2024", classes: [] };
  const title = `Two funds use ${CODE}`;

  it("links history from the closed fund's life to the closed fund, and says why", () => {
    const p = previewLink(code(), ["2022-03-01"]);
    expect(p).toMatchObject({ fund: { projId: "P-CLOSED" }, by: "date", mergedFrom: null });
    // The live fund didn't exist then, so it isn't offered.
    expect(fundChoice(code(), ["2022-03-01"])).toMatchObject({
      options: [closedOpt],
      selected: "P-CLOSED",
      heldLine: null,
      callout: {
        title,
        body: "Your date is on or before Sep 30, 2024, so this goes to the fund that closed then.",
      },
    });
    // Nor on its cancel date, the day of its last NAV.
    expect(fundChoice(code(), ["2024-09-30"])?.preview.fund.projId).toBe("P-CLOSED");
  });

  // The closed fund's last days overlap the live fund's offering period.
  const overlapping = () =>
    code({ funds: [{ ...closed, closedOn: "2024-11-01", until: "2024-11-01" }, live] });

  it("says nothing when only the live fund can have been bought on the date", () => {
    const hidden = {
      preview: { fund: { projId: "P-ACTIVE" }, by: "date" },
      shown: false,
      options: [],
      heldLine: null,
      callout: null,
    };
    // A Balance as of today, a date after the cancel date (before the live fund's
    // start), and one after the live fund's start, outside the closed fund's life.
    for (const d of [day(0), "2024-10-05", "2024-12-01"])
      expect(fundChoice(code(), [d]), d).toMatchObject(hidden);
    // Nor for a portfolio already holding the live fund.
    expect(fundChoice(code({ heldAs: "P-ACTIVE" }), [day(0)])).toMatchObject({
      shown: false,
      heldLine: null,
      callout: null,
    });
  });

  it("drops a pick once the date leaves only the live fund possible", () => {
    expect(fundChoice(code(), [day(0)], "P-CLOSED")).toMatchObject({
      preview: { fund: { projId: "P-ACTIVE" }, by: "date" },
      shown: false,
      selected: "P-ACTIVE",
    });
  });

  it("shows the choice in the overlap with the live fund's offering period", () => {
    expect(fundChoice(overlapping(), ["2024-10-25"])).toMatchObject({
      preview: { fund: { projId: "P-ACTIVE" }, by: "date" },
      shown: true,
      selected: "P-ACTIVE",
      callout: { title, body: "This goes to the fund that's open now, since Nov 1, 2024." },
    });
  });

  it("shows the choice when the catalog has no cancel date to tell by", () => {
    const undated = code({ funds: [{ ...closed, closedOn: null, until: "9999-12-31" }, live] });
    expect(fundChoice(undated, [day(0)])).toMatchObject({ shown: true, selected: "P-ACTIVE" });
  });

  it("goes by every entry's date, not only those that add units", () => {
    // A sell dated in the closed fund's life makes it possible; one today doesn't.
    expect(fundChoice(code(), [], null, ["2022-03-01"])?.shown).toBe(true);
    expect(fundChoice(code(), [], null, [day(0)])?.shown).toBe(false);
  });

  it("follows the operator's pick over the dates, and says what the date would pick", () => {
    const p = previewLink(code(), ["2022-03-01"], "P-ACTIVE");
    expect(p).toMatchObject({ fund: { projId: "P-ACTIVE" }, by: "choice", mergedFrom: null });
    // A fund not open on the date isn't offered, so its pick doesn't apply.
    expect(fundChoice(code(), ["2022-03-01"], "P-ACTIVE")).toMatchObject({
      preview: { fund: { projId: "P-CLOSED" }, by: "date" },
      options: [closedOpt],
      selected: "P-CLOSED",
    });
    expect(fundChoice(overlapping(), ["2024-10-25"], "P-CLOSED")?.callout?.body).toBe(
      "You picked the fund that closed on Nov 1, 2024; by its date alone this would go to the fund that's open now.",
    );
    // With no dated entry (a sell), the date says nothing.
    expect(fundChoice(code(), [], "P-CLOSED")?.callout?.body).toBe(
      "You picked the fund that closed on Sep 30, 2024; otherwise this would go to the fund that's open now.",
    );
    // Picking what the dates already say is no override.
    expect(fundChoice(code(), ["2022-03-01"], "P-CLOSED")?.callout?.body).toBe(
      "Your date is on or before Sep 30, 2024, so this goes to the fund that closed then.",
    );
  });

  it("warns in the same sentence when closed-fund history will be counted under the live fund", () => {
    const p = previewLink(code(), ["2022-03-01", day(3)]);
    expect(p).toMatchObject({ fund: { projId: "P-ACTIVE" }, mergedFrom: { projId: "P-CLOSED" } });
    expect(fundChoice(code(), ["2022-03-01", day(3)])?.callout).toEqual({
      title,
      body: "Some of these entries are dated in the time of the fund that closed on Sep 30, 2024, but a portfolio holds one fund per code, so they will all be counted with the fund that's open now; to keep them apart, record the earlier ones in another portfolio.",
    });
  });

  it("names the fund the portfolio already holds, with nothing to choose", () => {
    const held = code({ heldAs: "P-ACTIVE" });
    const p = previewLink(held, ["2022-03-01"]);
    expect(p).toMatchObject({ fund: { projId: "P-ACTIVE" }, by: "holding" });
    expect(fundChoice(held, ["2022-03-01"])).toMatchObject({
      options: [],
      heldLine: null,
      callout: {
        title,
        body: `This portfolio holds ${CODE} as the fund that's open now, so entries dated in the time of the fund that closed on Sep 30, 2024 will be counted with it; to keep them apart, record them in another portfolio.`,
      },
    });
    expect(fundChoice(held, [])).toMatchObject({
      shown: true,
      options: [],
      heldLine: `Adds to your ${CODE} holding (live fund, since Nov 1, 2024).`,
      callout: null,
    });
  });

  it("tells two funds with the same name apart by when they closed or opened", () => {
    const same = code({
      funds: [
        { ...closed, name: "Example Fund" },
        { ...live, name: "Example Fund", startedOn: null },
      ],
    });
    expect(fundChoice(same, [])).toMatchObject({
      options: [closedOpt, { ...liveOpt, label: "Live · open now" }],
      callout: { title, body: "This goes to the fund that's open now." },
    });
  });

  it("warns of nothing for a payout from a closed-fund holding (no units added)", () => {
    const held = code({ heldAs: "P-CLOSED" });
    const p = must(previewLink(held, []));
    expect(p).toMatchObject({ fund: { projId: "P-CLOSED" }, by: "holding", mergedFrom: null });
    expect(fundChoice(held, [])).toMatchObject({
      options: [],
      heldLine: `Adds to your ${CODE} holding (closed fund, until Sep 30, 2024).`,
      callout: null,
    });
  });

  it("offers a class-only live fund's classes when the code stays with the closed fund", () => {
    const classOnly = code({
      funds: [closed, { ...live, holdable: false, classes: [`${CODE}-A`, `${CODE}-D`] }],
      defaultProjId: "P-CLOSED",
    });
    const p = previewLink(classOnly, [day(0)]);
    expect(p).toMatchObject({ fund: { projId: "P-CLOSED" }, by: "date" });
    const liveClasses = {
      ...liveOpt,
      label: "Live · pick a class",
      classes: [`${CODE}-A`, `${CODE}-D`],
    };
    // Shown even today: the bare code still goes to the closed fund.
    expect(fundChoice(classOnly, [day(0)])).toMatchObject({
      shown: true,
      // The bare code still goes to the closed fund, so it stays on offer.
      options: [closedOpt, liveClasses],
      selected: "P-CLOSED",
      callout: {
        title,
        body: "The fund that's open now is held only under its class codes, so this goes to the fund that closed on Sep 30, 2024.",
      },
    });
    // Choosing the live fund asks for its class; the entry still saves nowhere new.
    expect(fundChoice(classOnly, [day(0)], "P-ACTIVE")).toMatchObject({
      preview: { fund: { projId: "P-CLOSED" } },
      // The closed fund stays on offer, so the pick can be taken back.
      options: [closedOpt, liveClasses],
      selected: "P-ACTIVE",
      callout: { title, body: "Pick a class to save this to the fund that's open now." },
    });
  });
});

const h = vi.hoisted(() => ({ ctx: null as ReturnType<typeof makeTestDbContext> | null }));
function ctx() {
  if (!h.ctx) throw new Error("no ctx");
  return h.ctx;
}
function run<T>(fn: () => T): T {
  return runWithDbContext(ctx(), fn) as T;
}

function bucket(id: string) {
  return {
    id,
    name: `Portfolio ${id}`,
    typeLabel: "Free",
    icon: "○",
    color: "#3b82f6",
    brokerage: "Example Broker",
    notes: null,
    goalText: null,
    targetModelId: null,
    targetAllocation: null,
  };
}

const row = (daysAgo: number, over: Partial<TransactionInput> = {}): TransactionInput =>
  txnInput.parse({
    tradeDate: day(daysAgo),
    kind: "buy",
    ticker: CODE,
    units: 10,
    amount: 100,
    quoteSource: "thai_mutual_fund",
    ...over,
  });
const record = (...rows: TransactionInput[]) => run(() => recordTransactions("b1", rows));
const boundTo = (bucketId = "b1") =>
  run(
    () =>
      ctx().appDb.select().from(holdingsTable).where(eq(holdingsTable.bucketId, bucketId)).get()
        ?.catalogProjId,
  );

describe("recording under a reused code", () => {
  // The closed fund ran from 400 to 45 days ago; the live fund started 20 days ago
  // and has taken the code (the closed fund's class row gave it up).
  beforeEach(() => {
    h.ctx = makeTestDbContext();
    run(() => {
      createBucket(bucket("b1"));
      ctx()
        .marketDb.insert(fundCatalog)
        .values([
          {
            projId: "P-CLOSED",
            abbrName: CODE,
            englishName: "Example Closed Fund",
            status: "inactive",
            initDate: day(400),
            cancelDate: day(45),
          },
          {
            projId: "P-ACTIVE",
            abbrName: CODE,
            englishName: "Example Live Fund",
            status: "active",
            initDate: day(20),
          },
          { projId: "P-OTHER", abbrName: "EXAMPLE-OTHER", englishName: "Example Other Fund" },
        ])
        .run();
      ctx()
        .marketDb.insert(fundShareClasses)
        .values([
          { projId: "P-CLOSED", className: "main", ticker: null },
          { projId: "P-ACTIVE", className: "main", ticker: CODE },
          { projId: "P-OTHER", className: "main", ticker: "EXAMPLE-OTHER" },
        ])
        .run();
    });
  });

  it("links a Balance dated the closed fund's cancel date to the closed fund", () => {
    record(row(45, { kind: "opening", units: undefined, amount: 0, value: 100 }));
    expect(boundTo()).toBe("P-CLOSED");
  });

  it("links a buy the day after the cancel date to the live fund", () => {
    record(row(44));
    expect(boundTo()).toBe("P-ACTIVE");
  });

  it("refuses a pick that can't price an amount-only buy on its date", () => {
    // The live fund's window starts 34 days ago (its start less the offering period).
    expect(() => record(row(60, { units: undefined, fundProjId: "P-ACTIVE" }))).toThrow(
      /no price on .* to work out the units/,
    );
    // The closed fund has no price after its cancel date.
    expect(() => record(row(5, { units: undefined, fundProjId: "P-CLOSED" }))).toThrow(
      FundChoiceError,
    );
    expect(listHoldingsIn("b1")).toEqual([]);
    // With the units given there is nothing to price: the pick stands.
    record(row(60, { fundProjId: "P-ACTIVE" }));
    expect(boundTo()).toBe("P-ACTIVE");
  });

  it("takes a pick of the live fund once the held closed fund is sold out", () => {
    record(row(60));
    expect(boundTo()).toBe("P-CLOSED");
    // Sold out and bought again in one write: the holdings row lives on.
    record(row(50, { kind: "sell" }), row(5, { fundProjId: "P-ACTIVE" }));
    expect(boundTo()).toBe("P-ACTIVE");
  });

  it("doesn't let a pick of the sold-out closed fund claim later buys", () => {
    record(row(60));
    record(row(50, { kind: "sell" }), row(5, { fundProjId: "P-CLOSED" }));
    expect(boundTo()).toBe("P-ACTIVE");
  });

  it("drops a pick on a row moved to a renamed fund's ledger code", () => {
    // The pick names a fund under the code as given; the ledger code it moved to has
    // other funds, so the date rule decides there.
    const moved = {
      rows: [row(60, { ticker: "EXAMPLE-OTHER", fundProjId: "P-ACTIVE" })],
      moved: new Set([0]),
      recordedUnder: [],
    };
    expect(run(() => fundChoicesFor("b1", moved)).size).toBe(0);
  });

  it("links to the fund the operator picked, either way", () => {
    record(row(60, { fundProjId: "P-ACTIVE" }));
    expect(boundTo()).toBe("P-ACTIVE");
    run(() => deleteHoldingViaLedger(listHoldings("b1")[0].id));
    record(row(5, { fundProjId: "P-CLOSED" }));
    expect(boundTo()).toBe("P-CLOSED");
  });

  it("reports the fund each shared code linked to, and why", () => {
    const first = record(row(60));
    expect(first.linkedTo).toEqual([
      {
        ticker: CODE,
        projId: "P-CLOSED",
        fund: "Example Closed Fund",
        status: "closed",
        closedOn: day(45),
        startedOn: day(400),
        by: "date",
        otherFunds: [{ projId: "P-ACTIVE", fund: "Example Live Fund", status: "active" }],
      },
    ]);
    expect(record(row(50)).linkedTo).toMatchObject([{ projId: "P-CLOSED", by: "holding" }]);
  });

  it("reports a pick as the operator's", () => {
    expect(record(row(60, { fundProjId: "P-ACTIVE" })).linkedTo).toMatchObject([
      { projId: "P-ACTIVE", status: "active", by: "choice" },
    ]);
  });

  it("reports nothing for a code only one fund has carried", () => {
    expect(record(row(5, { ticker: "EXAMPLE-OTHER" })).linkedTo).toEqual([]);
  });

  it("refuses a fund that never carried the code", () => {
    expect(() => record(row(5, { fundProjId: "P-OTHER" }))).toThrow(FundChoiceError);
    expect(listHoldingsIn("b1")).toEqual([]);
  });

  it("refuses two different funds for one code in one portfolio", () => {
    expect(() =>
      record(row(60, { fundProjId: "P-CLOSED" }), row(5, { fundProjId: "P-ACTIVE" })),
    ).toThrow(FundChoiceError);
  });

  it("refuses a fund other than the one the portfolio holds the code as", () => {
    record(row(5));
    expect(() => record(row(60, { fundProjId: "P-CLOSED" }))).toThrow(
      /already holds EXAMPLE-REUSED as Example Live Fund/,
    );
  });

  it("refuses a pick through the API with a 400 and records nothing", async () => {
    const res = await run(() =>
      postTransactions(
        new Request("http://localhost/api/transactions", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            bucketId: "b1",
            transactions: [{ ...row(5), fundProjId: "P-OTHER" }],
          }),
        }),
      ),
    );
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe("fund_choice");
    expect(listHoldingsIn("b1")).toEqual([]);
  });

  it("returns the link from the API", async () => {
    const res = await run(() =>
      postTransactions(
        new Request("http://localhost/api/transactions", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ bucketId: "b1", transactions: [row(60)] }),
        }),
      ),
    );
    expect(res.status).toBe(201);
    expect((await res.json()).linkedTo).toMatchObject([{ projId: "P-CLOSED", by: "date" }]);
  });

  it("adds an Advisor holding to the picked fund and says which", () => {
    const result = run(() =>
      applyHoldingProposal({
        bucketId: "b1",
        ticker: CODE,
        englishName: "Example",
        units: 5,
        quoteSource: "thai_mutual_fund",
        fundProjId: "P-CLOSED",
      }),
    );
    expect(result.ok).toBe(true);
    expect(result.linkedTo).toMatchObject([{ projId: "P-CLOSED", by: "choice" }]);
    expect(boundTo()).toBe("P-CLOSED");
  });

  it("refuses an Advisor holding for a fund the portfolio doesn't hold the code as", async () => {
    record(row(5));
    const res = await run(() =>
      postProposal(
        new Request("http://localhost/api/holdings/propose", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            bucketId: "b1",
            ticker: CODE,
            englishName: "Example",
            units: 5,
            quoteSource: "thai_mutual_fund",
            fundProjId: "P-CLOSED",
          }),
        }),
      ),
    );
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({
      error: "fund_choice",
      message: expect.stringContaining("already holds EXAMPLE-REUSED as Example Live Fund"),
    });
    // The refused write is undone: only the first buy is left.
    expect(listHoldingsIn("b1")).toHaveLength(1);
    expect(boundTo()).toBe("P-ACTIVE");
  });

  it("refuses an Advisor holding for a fund that never carried the code", () => {
    const result = run(() =>
      applyHoldingProposal({
        bucketId: "b1",
        ticker: CODE,
        englishName: "Example",
        units: 5,
        quoteSource: "thai_mutual_fund",
        fundProjId: "P-OTHER",
      }),
    );
    expect(result).toMatchObject({ ok: false, error: "fund_choice" });
  });

  describe("the funds under a code, for the Record sheet", () => {
    const get = (query: string) =>
      run(() => getUnderCode(new Request(`http://localhost/api/fund-classes/under-code?${query}`)));

    it("lists each fund with its dates and the fund an undated entry goes to", async () => {
      const res = await get(`bucket=b1&tickers=${CODE},EXAMPLE-OTHER`);
      expect(res.status).toBe(200);
      const body = (await res.json()) as { codes: CodeFunds[] };
      expect(body.codes).toHaveLength(1);
      expect(body.codes[0]).toMatchObject({
        ticker: CODE,
        defaultProjId: "P-ACTIVE",
        heldAs: null,
      });
      expect(body.codes[0].funds.map((f) => [f.projId, f.closed, f.closedOn])).toEqual(
        expect.arrayContaining([
          ["P-CLOSED", true, day(45)],
          ["P-ACTIVE", false, null],
        ]),
      );
      expect(previewLink(body.codes[0], [day(60)])?.fund.projId).toBe("P-CLOSED");
    });

    it("names the fund the portfolio already holds the code as", async () => {
      record(row(5));
      const body = (await (await get(`bucket=b1&tickers=${CODE}`)).json()) as {
        codes: CodeFunds[];
      };
      expect(body.codes[0].heldAs).toBe("P-ACTIVE");
    });

    it("refuses a portfolio that isn't the caller's", async () => {
      expect((await get(`bucket=nope&tickers=${CODE}`)).status).toBe(404);
    });
  });

  describe("a live fund that inherited the closed fund's inception date", () => {
    // The catalog shape of a recycled code: the live fund carries the closed fund's
    // init_date, and only its registration (regis_date) shows when it really began.
    beforeEach(() => {
      run(() =>
        ctx()
          .marketDb.update(fundCatalog)
          .set({ initDate: day(400), regisDate: day(20) })
          .where(eq(fundCatalog.projId, "P-ACTIVE"))
          .run(),
      );
    });

    it("links history from the closed fund's life to the closed fund", () => {
      record(row(60));
      expect(boundTo()).toBe("P-CLOSED");
    });

    it("links a current balance to the live fund", () => {
      record(row(0, { kind: "opening", amount: 0 }));
      expect(boundTo()).toBe("P-ACTIVE");
    });

    it("dates the live fund from its registration", async () => {
      const body = (await (
        await run(() =>
          getUnderCode(new Request(`http://localhost/api/fund-classes/under-code?tickers=${CODE}`)),
        )
      ).json()) as { codes: CodeFunds[] };
      expect(body.codes[0].funds.find((f) => f.projId === "P-ACTIVE")?.startedOn).toBe(day(20));
    });

    it("keeps an older live fund's own start, so their overlap goes to it", () => {
      run(() =>
        ctx()
          .marketDb.update(fundCatalog)
          .set({ initDate: day(500), regisDate: day(490) })
          .where(eq(fundCatalog.projId, "P-ACTIVE"))
          .run(),
      );
      record(row(60));
      expect(boundTo()).toBe("P-ACTIVE");
    });
  });

  describe("a live fund sold only as named classes", () => {
    beforeEach(() => {
      run(() => {
        ctx()
          .marketDb.delete(fundShareClasses)
          .where(eq(fundShareClasses.projId, "P-ACTIVE"))
          .run();
        ctx()
          .marketDb.update(fundShareClasses)
          .set({ ticker: CODE })
          .where(eq(fundShareClasses.projId, "P-CLOSED"))
          .run();
        ctx()
          .marketDb.insert(fundShareClasses)
          .values([
            { projId: "P-ACTIVE", className: `${CODE}-A`, ticker: `${CODE}-A` },
            { projId: "P-ACTIVE", className: `${CODE}-D`, ticker: `${CODE}-D` },
          ])
          .run();
      });
    });

    it("keeps a current entry under the bare code on the closed fund and names the classes", () => {
      expect(record(row(0, { kind: "opening", amount: 0 })).linkedTo).toMatchObject([
        { projId: "P-CLOSED", by: "date", liveClasses: [`${CODE}-A`, `${CODE}-D`] },
      ]);
    });

    it("refuses the live fund as a pick under the bare code", () => {
      expect(() => record(row(0, { fundProjId: "P-ACTIVE" }))).toThrow(/class codes/);
    });
  });
});

function listHoldingsIn(bucketId: string) {
  return run(() => listHoldings(bucketId));
}
