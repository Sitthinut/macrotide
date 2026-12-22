// "No target" follows the money when a ledger write moves a holding to another code or
// portfolio, and a cash account's purpose goes with its last row. Synthetic data only.
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { appDb, appSqlite, marketDb, marketSqlite } from "@/lib/db/client";
import { runWithDbContext } from "@/lib/db/context";
import { createBucket } from "@/lib/db/queries/buckets";
import { listEarmarks, setAccountEarmark } from "@/lib/db/queries/earmarks";
import { listHoldings, setHoldingNoTarget } from "@/lib/db/queries/holdings";
import { editHoldingViaLedger } from "@/lib/db/queries/project-holdings";
import {
  deleteTransaction,
  deleteTransactionBatch,
  deleteTransactionsByExternalAccount,
  insertTransactions,
  remapExternalAccountToBucket,
  type TransactionInsert,
  updateTransaction,
  updateTransactions,
} from "@/lib/db/queries/transactions";
import { user as userTable } from "@/lib/db/schema";

const X = "EXAMPLE-FUND-X";
const Y = "EXAMPLE-FUND-Y";

/** Run `fn` as a new user with two portfolios. */
function book(fn: (main: string, other: string) => void) {
  const userId = `user-${randomUUID()}`;
  const now = new Date();
  appDb
    .insert(userTable)
    .values({
      id: userId,
      name: "Test",
      email: `${userId}@example.invalid`,
      emailVerified: true,
      createdAt: now,
      updatedAt: now,
    })
    .run();
  const [main, other] = [`main-${userId}`, `other-${userId}`];
  runWithDbContext(
    { appDb, appSqlite, marketDb, marketSqlite, isDemo: false, sessionId: "owner", userId },
    () => {
      for (const id of [main, other]) {
        createBucket({
          id,
          name: id,
          typeLabel: null,
          icon: null,
          color: null,
          brokerage: "EXAMPLE",
        });
      }
      fn(main, other);
    },
  );
}

const buy = (bucketId: string, ticker: string, more: Partial<TransactionInsert> = {}) => ({
  bucketId,
  ticker,
  quoteSource: "market",
  kind: "buy",
  tradeDate: "2026-01-05",
  units: 10,
  amount: -100,
  ...more,
});
const cash = (bucketId: string, ticker: string, more: Partial<TransactionInsert> = {}) =>
  buy(bucketId, ticker, { quoteSource: "cash", kind: "deposit", amount: 10, ...more });

const find = (bucketId: string, ticker: string) =>
  listHoldings(bucketId).find((h) => h.ticker === ticker);
function mark(bucketId: string, ticker: string) {
  const h = find(bucketId, ticker);
  if (!h) throw new Error(`${ticker} isn't held`);
  setHoldingNoTarget(h.id, true);
  return h.id;
}
/** Each holding's code and mark, by code. */
const marks = (bucketId: string) =>
  Object.fromEntries(listHoldings(bucketId).map((h) => [h.ticker, h.noTarget]));

describe("a marked holding recoded in its form", () => {
  it("marks the holding it merges into", () => {
    book((b) => {
      insertTransactions([buy(b, X), buy(b, Y)]);
      const updated = editHoldingViaLedger(mark(b, X), { ticker: Y });
      expect(updated).toMatchObject({ ticker: Y, units: 20, noTarget: true });
      expect(marks(b)).toEqual({ [Y]: true });
    });
  });

  it("leaves the other unmarked when the same edit clears the mark", () => {
    book((b) => {
      insertTransactions([buy(b, X), buy(b, Y)]);
      editHoldingViaLedger(mark(b, X), { ticker: Y, noTarget: false });
      expect(marks(b)).toEqual({ [Y]: false });
    });
  });

  it("keeps the mark of the holding an unmarked one merges into", () => {
    book((b) => {
      insertTransactions([buy(b, X), buy(b, Y)]);
      mark(b, Y);
      editHoldingViaLedger(find(b, X)?.id ?? 0, { ticker: Y });
      expect(marks(b)).toEqual({ [Y]: true });
    });
  });

  it("never marks cash", () => {
    book((b) => {
      insertTransactions([buy(b, X), cash(b, "Savings")]);
      editHoldingViaLedger(mark(b, X), { ticker: "Savings", quoteSource: "cash" });
      expect(marks(b)).toEqual({ Savings: false });
    });
  });
});

describe("a marked holding whose rows are corrected in the ledger", () => {
  it("moves the mark to the new code with the whole position", () => {
    book((b) => {
      const [row] = insertTransactions([buy(b, X)]);
      mark(b, X);
      updateTransaction(row.id, [b], { ticker: Y });
      expect(marks(b)).toEqual({ [Y]: true });
    });
  });

  it("stays put while part is held, and follows with the last row", () => {
    book((b) => {
      const [first, second] = insertTransactions([buy(b, X), buy(b, X)]);
      mark(b, X);
      updateTransaction(first.id, [b], { ticker: Y });
      expect(marks(b)).toEqual({ [X]: true, [Y]: false });
      updateTransaction(second.id, [b], { ticker: Y });
      expect(marks(b)).toEqual({ [Y]: true });
    });
  });

  it("follows several rows moved at once, onto a holding already there", () => {
    book((b) => {
      const rows = insertTransactions([buy(b, X), buy(b, X), buy(b, Y)]);
      mark(b, X);
      updateTransactions(
        rows.slice(0, 2).map((r) => ({ id: r.id, patch: { ticker: Y } })),
        [b],
      );
      expect(marks(b)).toEqual({ [Y]: true });
    });
  });

  it("doesn't touch marks when nothing moves", () => {
    book((b) => {
      const [x] = insertTransactions([buy(b, X), buy(b, Y)]);
      mark(b, X);
      updateTransaction(x.id, [b], { units: 5 });
      expect(marks(b)).toEqual({ [X]: true, [Y]: false });
    });
  });
});

describe("a broker account sent to another portfolio", () => {
  const synced = (b: string, ref: string) =>
    buy(b, X, { externalId: `example:ACC:${ref}`, externalAccount: "ACC", source: "Example" });

  it("takes the mark with it", () => {
    book((a, b) => {
      insertTransactions([synced(a, "1"), synced(a, "2")]);
      mark(a, X);
      expect(remapExternalAccountToBucket("example", "ACC", b, [a, b]).moved).toBe(2);
      expect(marks(a)).toEqual({});
      expect(marks(b)).toEqual({ [X]: true });
    });
  });

  it("leaves the mark where the holding also has rows of its own", () => {
    book((a, b) => {
      insertTransactions([synced(a, "1"), buy(a, X)]);
      mark(a, X);
      remapExternalAccountToBucket("example", "ACC", b, [a, b]);
      expect(marks(a)).toEqual({ [X]: true });
      expect(marks(b)).toEqual({ [X]: false });
    });
  });
});

describe("a reserved cash account with no rows left", () => {
  const reserve = (bucketId: string, ticker: string) =>
    setAccountEarmark({ bucketId, ticker, role: "reserved", amount: null });
  const reserved = () => listEarmarks().map((e) => [e.bucketId, e.ticker]);

  it("loses its purpose with its last row only, and only in its own portfolio", () => {
    book((a, b) => {
      const rows = insertTransactions([cash(a, "Savings"), cash(a, "Savings"), cash(b, "Savings")]);
      reserve(a, "Savings");
      reserve(b, "Savings");
      deleteTransaction(rows[0].id, [a, b]);
      expect(reserved()).toHaveLength(2);
      deleteTransaction(rows[1].id, [a, b]);
      expect(reserved()).toEqual([[b, "Savings"]]);

      insertTransactions([cash(a, "Savings")]);
      expect(find(a, "Savings")?.reservedUnits).toBeUndefined();
    });
  });

  it("does so when an import or a broker account is removed too", () => {
    book((a, b) => {
      insertTransactions([
        cash(a, "Imported", { importBatchId: `batch-${a}` }),
        cash(a, "Broker cash", { externalId: "example:ACC:1", externalAccount: "ACC" }),
      ]);
      reserve(a, "Imported");
      reserve(a, "Broker cash");
      deleteTransactionBatch(`batch-${a}`, [a, b]);
      expect(reserved()).toEqual([[a, "Broker cash"]]);
      deleteTransactionsByExternalAccount("example", "ACC", [a, b]);
      expect(reserved()).toEqual([]);
    });
  });
});

describe("saving a purpose unchanged", () => {
  it("keeps its time, so it still reads as last changed then", async () => {
    let first: ReturnType<typeof setAccountEarmark> | undefined;
    book((b) => {
      const set = () =>
        setAccountEarmark({ bucketId: b, ticker: "Savings", role: "reserved", amount: null });
      insertTransactions([cash(b, "Savings")]);
      first = set();
      const until = Date.now() + 3;
      while (Date.now() < until);
      expect(set()).toEqual(first);
    });
    expect(first?.role).toBe("reserved");
  });
});
