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
  fundChoice,
  previewLink,
  rowFundChoice,
} from "@/lib/portfolio/reused-code";
import { makeTestDbContext } from "@/tests/db-helpers";

// A code two funds have carried: an old fund that closed, and a live one that took
// the code later. An entry is linked to the fund the dates say, unless the operator
// picks the other one, and every write says which fund it linked to. Synthetic codes.

const CODE = "EXAMPLE-REUSED";
const day = (daysAgo: number) =>
  new Date(Date.now() - daysAgo * 86_400_000).toISOString().slice(0, 10);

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

  const closedOpt = {
    projId: "P-CLOSED",
    label: "Closed · Jan 15, 2020 – Sep 30, 2024",
    classes: [],
  };
  const liveOpt = { projId: "P-ACTIVE", label: "Live · since Nov 1, 2024", classes: [] };
  const title = `Two funds use ${CODE}`;

  // Two live funds open together beyond any offering fortnight: nothing decides.
  const twoLive = () =>
    code({
      funds: [
        { ...closed, closed: false, closedOn: null, until: "9999-12-31", datedAndClosed: false },
        live,
      ],
    });
  const closedLive = { ...closedOpt, label: "Live · since Jan 15, 2020" };

  it("reads an entry by its date, with no switch, when the dates decide it", () => {
    expect(previewLink(code(), ["2022-03-01"])).toMatchObject({
      fund: { projId: "P-CLOSED" },
      by: "date",
      undecidable: false,
    });
    // A fund's cancel date is in its window.
    expect(previewLink(code(), ["2024-09-30"])?.fund.projId).toBe("P-CLOSED");
    for (const d of ["2022-03-01", "2026-01-10"])
      expect(fundChoice(code(), [d]), d).toMatchObject({
        shown: false,
        options: [],
        callout: null,
      });
    expect(fundChoice(code(), ["2026-01-10"])?.preview.fund.projId).toBe("P-ACTIVE");
  });

  it("subscribes to the newer fund in its offering fortnight, with no switch", () => {
    const overlapping = code({
      funds: [{ ...closed, closedOn: "2024-11-01", until: "2024-11-01" }, live],
    });
    expect(fundChoice(overlapping, ["2024-10-25"])).toMatchObject({
      shown: false,
      preview: { fund: { projId: "P-ACTIVE" } },
    });
  });

  it("shows the switch only when nothing in the dates tells the funds apart", () => {
    expect(fundChoice(twoLive(), ["2025-03-01"])).toMatchObject({
      shown: true,
      preview: { fund: { projId: "P-ACTIVE" }, undecidable: true },
      options: [closedLive, liveOpt],
      selected: "P-ACTIVE",
      callout: {
        title,
        body: "Nothing in your date tells these funds apart, so this goes to the fund marked “Live · since Nov 1, 2024” until you pick one.",
      },
    });
  });

  it("follows the operator's pick on an undecidable entry", () => {
    expect(fundChoice(twoLive(), ["2025-03-01"], "P-CLOSED")).toMatchObject({
      preview: { fund: { projId: "P-CLOSED" }, by: "choice" },
      selected: "P-CLOSED",
      callout: { body: "You picked the fund marked “Live · since Jan 15, 2020”." },
    });
    // A pick on an entry the dates decide is not offered, so it is dropped.
    expect(fundChoice(code(), ["2022-03-01"], "P-ACTIVE")).toMatchObject({
      shown: false,
      preview: { fund: { projId: "P-CLOSED" }, by: "date" },
    });
  });

  it("labels funds that have both closed by their own windows", () => {
    const ended = code({
      funds: [
        {
          ...closed,
          startedOn: "2016-03-02",
          from: "2016-02-17",
          closedOn: "2018-05-03",
          until: "2018-05-03",
        },
        {
          ...live,
          closed: true,
          startedOn: "2016-03-09",
          from: "2016-02-24",
          datedAndClosed: false,
        },
      ],
      defaultProjId: "P-ACTIVE",
    });
    const read = { projId: "P-ACTIVE", flag: "needs_pick" as const };
    expect(rowFundChoice(ended, { kind: "buy", tradeDate: "2017-03-01" }, read)).toMatchObject({
      options: [
        { projId: "P-CLOSED", label: "Mar 2, 2016 – May 3, 2018" },
        { projId: "P-ACTIVE", label: "Mar 9, 2016 – end unknown" },
      ],
      callout: {
        body: "Nothing in this entry's date tells these funds apart, so it counts toward the fund marked “Mar 9, 2016 – end unknown” until you pick one.",
      },
    });
    // The Record sheet's switch labels them the same way.
    expect(fundChoice(ended, ["2017-03-01"])?.options.map((o) => o.label)).toEqual([
      "Mar 2, 2016 – May 3, 2018",
      "Mar 9, 2016 – end unknown",
    ]);
  });

  it("goes by every entry's date when none adds units", () => {
    expect(fundChoice(twoLive(), [], null, ["2025-03-01"])?.shown).toBe(true);
    expect(fundChoice(code(), [], null, ["2022-03-01"])?.shown).toBe(false);
  });

  it("asks for a class when the dates point to a live fund sold only as classes", () => {
    const classOnly = code({
      funds: [closed, { ...live, holdable: false, classes: ["EXAMPLE-A", "EXAMPLE-B"] }],
    });
    expect(fundChoice(classOnly, ["2026-01-10"])).toMatchObject({
      shown: true,
      selected: "P-ACTIVE",
      options: [{ projId: "P-ACTIVE", classes: ["EXAMPLE-A", "EXAMPLE-B"] }],
      callout: { body: "Pick a class to save this to the fund that's open now." },
    });
    // History from the closed fund's life stays with it.
    expect(fundChoice(classOnly, ["2022-03-01"])?.shown).toBe(false);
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

/** The closed fund runs on to 25 days ago, into the live fund's offering fortnight. */
const overlap = () =>
  run(() =>
    ctx()
      .marketDb.update(fundCatalog)
      .set({ cancelDate: day(25) })
      .where(eq(fundCatalog.projId, "P-CLOSED"))
      .run(),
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

  it("refuses a pick of a fund that wasn't open on the row's date", () => {
    // The live fund's window starts 34 days ago (its start less the offering period).
    expect(() => record(row(60, { fundProjId: "P-ACTIVE" }))).toThrow(
      /Example Live Fund opened on .*, so it can't be the fund of EXAMPLE-REUSED on/,
    );
    expect(() => record(row(5, { units: undefined, fundProjId: "P-CLOSED" }))).toThrow(
      /Example Closed Fund ran from .* to .*, so it can't be/,
    );
    expect(listHoldingsIn("b1")).toEqual([]);
  });

  it("takes a sale's pick of a fund the portfolio could still hold after it closed", () => {
    record(row(60));
    record(row(5, { kind: "sell", units: 4, fundProjId: "P-CLOSED" }));
    expect(boundTo()).toBe("P-CLOSED");
  });

  it("takes a pick of the live fund once the held closed fund is sold out", () => {
    record(row(60));
    expect(boundTo()).toBe("P-CLOSED");
    // Sold out and bought again in one write: the holdings row lives on.
    record(row(50, { kind: "sell" }), row(5, { fundProjId: "P-ACTIVE" }));
    expect(boundTo()).toBe("P-ACTIVE");
  });

  it("refuses a pick of the closed fund for a buy after it closed", () => {
    record(row(60));
    expect(() => record(row(50, { kind: "sell" }), row(5, { fundProjId: "P-CLOSED" }))).toThrow(
      FundChoiceError,
    );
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

  it("links to the fund the operator picked, either way, when both were open", () => {
    overlap();
    record(row(30, { fundProjId: "P-ACTIVE" }));
    expect(boundTo()).toBe("P-ACTIVE");
    run(() => deleteHoldingViaLedger(listHoldings("b1")[0].id));
    record(row(30, { fundProjId: "P-CLOSED" }));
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
    expect(record(row(50)).linkedTo).toMatchObject([{ projId: "P-CLOSED", by: "date" }]);
    expect(record(row(48, { kind: "sell" })).linkedTo).toMatchObject([
      { projId: "P-CLOSED", by: "holding" },
    ]);
  });

  it("reports a pick as the operator's", () => {
    overlap();
    expect(record(row(30, { fundProjId: "P-CLOSED" })).linkedTo).toMatchObject([
      { projId: "P-CLOSED", status: "closed", by: "choice" },
    ]);
  });

  it("reports nothing for a code only one fund has carried", () => {
    expect(record(row(5, { ticker: "EXAMPLE-OTHER" })).linkedTo).toEqual([]);
  });

  it("refuses a fund that never carried the code", () => {
    expect(() => record(row(5, { fundProjId: "P-OTHER" }))).toThrow(FundChoiceError);
    expect(listHoldingsIn("b1")).toEqual([]);
  });

  it("holds two funds under one code in one portfolio apart", () => {
    const { linkedTo } = record(
      row(60, { fundProjId: "P-CLOSED" }),
      row(5, { fundProjId: "P-ACTIVE" }),
    );
    expect(linkedTo.map((l) => l.projId).sort()).toEqual(["P-ACTIVE", "P-CLOSED"]);
    expect(listHoldingsIn("b1")).toHaveLength(2);
  });

  it("adds a second fund to a code the portfolio already holds", () => {
    overlap();
    record(row(5));
    record(row(30, { fundProjId: "P-CLOSED" }));
    expect(listHoldingsIn("b1")).toHaveLength(2);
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
        fundProjId: "P-ACTIVE",
      }),
    );
    expect(result.ok).toBe(true);
    expect(result.linkedTo).toMatchObject([{ projId: "P-ACTIVE", by: "choice" }]);
    expect(boundTo()).toBe("P-ACTIVE");
  });

  it("refuses an Advisor holding of a fund that closed before today", async () => {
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
      message: expect.stringContaining("so it can't be the fund of EXAMPLE-REUSED"),
    });
    // Refused before the write: only the first buy is there.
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

    it("sets aside a live fund's start no later than the closed fund's, as copied", () => {
      run(() =>
        ctx()
          .marketDb.update(fundCatalog)
          .set({ initDate: day(500), regisDate: day(490) })
          .where(eq(fundCatalog.projId, "P-ACTIVE"))
          .run(),
      );
      record(row(60));
      expect(boundTo()).toBe("P-CLOSED");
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
