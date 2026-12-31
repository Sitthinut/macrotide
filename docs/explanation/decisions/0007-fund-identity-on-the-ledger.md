# ADR 0007 — Fund identity is a fact on the ledger; positions are keyed by fund

**Status:** Accepted (2026-12-21). **Builds on [ADR 0004](./0004-unified-ledger-positions-derived.md)**
(one ledger, positions derived) and its facts-only rule, and refines the "Fund symbol
renames" pick in the [decisions log](./README.md#fund-data--catalog).

**Context:** Thai fund codes are reused. A fixed-term fund closes and a new fund
registers under its code, so one code can name two funds, each with its own prices.
The app already tells them apart by date: an entry dated in the closed fund's life
links to the closed fund, anything later to the live one, and the operator (or an
agent) can pick the fund instead
([data-model.md, parent fund vs. share classes](../../reference/data-model.md#parent-fund-vs-share-classes)).
But the way that answer is kept breaks the ledger's own rule.

## The problem

Macrotide stores facts and derives the rest on read
([Balances and History](../balances-and-history.md#the-rules-that-hold-everywhere)):
the ledger keeps what the user, an agent or a broker entered, and every figure that
regenerable data can produce is computed at the fold. Fund identity under a reused
code does not follow it.

1. **A pick is a fact, stored in the wrong place.** "This row is the closed fund" is
   the operator's input, but it is not kept on the ledger row. It goes to the rebuild
   as a bind hint and ends up as the **holding** row's catalog anchor
   (`catalog_proj_id`, `catalog_class_name`, `catalog_isin`), next to anchors nobody
   picked.
2. **A derived answer is frozen.** With no pick, the fund comes from the date rule
   against the catalog (`datedClosedFund` in `lib/portfolio/reused-code.ts`), but only
   once: the result is written to the holding's anchor and "holdings already linked
   never move" (`closedFundBehind`, `endedBeforeReuse` and the `rebind` guard in
   `lib/db/queries/project-holdings.ts`; `resolveFundToBind` in
   `lib/db/queries/funds.ts`). A later catalog correction, or a trade whose date is
   corrected, leaves the holding on the fund first chosen; the only fix is to delete
   and re-record.
3. **Positions are keyed by (portfolio, code).** So one code means one fund per
   portfolio. Closed-fund history followed by a live-fund buy in the same portfolio is
   counted as one position under the live fund, and amount-only rows from the closed
   period are priced at the wrong fund's NAV, or can't derive units at all. Today the
   Record sheet warns, and the only workaround is recording the two funds in separate
   portfolios.

These share a cause: the fold reads fund identity from the holding row, which is a
projection, instead of from the ledger and the catalog.

## Decision

**Fund identity is a fact on the ledger when someone states it, and derived on read
when nobody does. Positions are keyed by fund, not by code. The date decides the
fund; the operator is asked only when the evidence can't.**

### 1. The ledger carries the stated fund

`transactions` gains an optional fund reference: `fund_proj_id` and
`fund_class_name` (the SEC `(proj_id, class_name)` of the share class meant). It is
set only by an explicit pick: the operator's (the Record sheet's fund switch, the
Advisor's holding card) or an agent's (`record_transactions`' `fundProjId`).

It is never filled in by the app from the date rule, the code's current owner, or
any other read of the catalog. Empty means "nobody said", and that is the common case.

Broker rows never carry a pick. A broker sends a code, and its row resolves by the
rule below like any unpicked row. The broker duplicate check keeps comparing the code
the broker sent, so a re-synced order still matches the row it created whichever
fund that row resolves to.

### 2. Each row's fund is derived on read

The result is never stored. It is recomputed on every read, the same way an
amount-only row's units are ([resolve-derived-units.ts](../../../lib/db/queries/resolve-derived-units.ts)).
The NAV a row's units are derived from is its own resolved fund's NAV on its date.

#### Each fund's life under a code

Every fund (share class) that has carried a code gets a window: from its **start**
minus a 14-day offering period, to its **end**, inclusive of the end day. The
catalog's dates are often missing or copied from the fund before, so each end of the
window is filled from the first evidence that holds, in this order:

| | Start | End (a closed fund; a live fund's window is open) |
| --- | --- | --- |
| 1 | **SEC dates**: the earlier of inception and registration. Set aside when implausible: before January 1 of the year in the fund's `proj_id` (its registration year, in Thai years: `_2569` is 2026), or, for a live fund, no later than the start of a fund that already ended under the code (a copied inception; its registration date is used if that is plausible) | **SEC cancel date**, unless it is before the fund's start |
| 2 | **Its own NAV history**: the first priced day | **Its own NAV history**: the last priced day |
| 3 | **The `proj_id` year**: January 1, or the day after the previous fund's end if later | **The next fund's start**, minus one day |
| 4 | none: the fund has no dated window | none: the window stays open |

When they disagree: a first priced day earlier than the SEC start wins (the fund
traded, so it existed). An SEC cancel date wins over a later last priced day,
because prices kept under a shared code can run on with the next fund's. "Own NAV
history" is only prices that are this fund's alone: a class ticker no other fund
carries, or a retired class's moved history; prices under a code two funds shared
are no evidence for either.

#### Picking among the windows

For an unpicked row, in this order:

1. **A row that takes units away or pays out** (sell, dividend, fee, split,
   reinvest) acts on the position it belongs to: the one fund under the code that
   holds a position in that portfolio on the row's date. A liquidation payout dated
   after a fund's cancel date still goes to the closed fund. When none or more than
   one does, step 2 decides.
2. **The date.** One window holds the row's date: that fund. Two hold it only
   because the newer fund is in its offering fortnight, or opens on the older
   fund's cancel day: a subscription (buy, opening) goes to the newer fund; a Balance
   and anything else to the older one, which is still held while the newer is not yet
   allotted.
3. **No window holds the date.** Before the first fund: the first fund. After the
   last: the latest fund. In a gap between two funds: a subscription goes to the next
   fund, a Balance and anything else to the one that just ended.
4. **Undecidable.** Two windows hold the date beyond the offering fortnight and the
   handover day, or the funds under the code have no dated windows and not exactly
   one of them is live. The Record sheet shows the fund switch for this row. Until someone
   picks, the row reads as the live fund (else the latest), and is flagged as
   needing a pick.

A row with a pick uses it, if the picked fund could have been meant: its window
holds the row's date, or, for a row that takes units away or pays out, it holds a
position in the portfolio on that date. If corrected data later says it couldn't,
the read follows the rule above, flags the row, and keeps the pick stored: the pick
is still what someone said, and it applies again if the data changes back. A pick
the current data already shows impossible is refused when it is written.

#### Every case

| Case | Resolves to | Why |
| --- | --- | --- |
| **Row kinds** | | |
| Buy, units given or amount-only | The fund whose window holds the date; in an offering overlap, the newer fund | A buy is a subscription; only the fund taking subscriptions could have sold units. Amount-only: units = amount ÷ that fund's NAV on the date, or the row waits for NAV as today |
| Opening (a transfer in, no cost) | As a buy | It adds units the same way |
| Balance, units or value given | The fund whose window holds the date; in an offering overlap or on the handover day, the older fund | A statement reports what is held; the newer fund holds nothing until it allots units |
| Sell, dividend, fee, split, reinvest | The fund holding a position in the portfolio on the date; else by date, the older fund in an overlap | These act on an existing position, so the position names the fund, even after its cancel date |
| A switch between funds | Each leg by its own kind: the sell leg as a sell, the buy leg as a buy | A switch is a sell and a buy; nothing ties their funds together |
| Deposit, withdraw, cash balance | No fund | Cash rows are never a catalog fund, and never carry a pick |
| **Dates** | | |
| On a closed fund's cancel day | The closed fund | Windows include their end day |
| The newer fund opens on that cancel day | By kind, as an offering overlap | Both are open for one day; the handover is not ambiguous |
| Inside the newer fund's offering fortnight | By kind: subscriptions to the newer fund, everything else to the older | Two funds overlap only here when the data is right |
| Before the first fund under the code existed | The first fund | No other fund could be meant; the date is most likely a typo |
| Between two funds (a gap) | A subscription to the next fund; anything else to the one that just ended | A subscription buys what is opening; a statement or payout reports what was held |
| Future-dated, or after the last window | The latest fund (the live one) | It is the only fund still open |
| **Missing or wrong data** | | |
| Closed fund with no cancel date | Its last own priced day, else the day before the next fund starts | The next fund taking the code means the old one had ended |
| Newer fund copied the older fund's inception date | Its registration date, else its first own priced day, else its `proj_id` year | A live fund can't start before the fund it replaced |
| No registration date | Inception, if plausible; else the next evidence | Either SEC date alone is enough |
| No SEC dates at all | Its own NAV history, else its `proj_id` year, else undecidable unless one fund is live | Later evidence fills in; with none, only a live fund is a safe default |
| Own NAV history present or absent | Used when present; skipped when absent | Most closed funds have no stored prices; the rule never depends on them |
| A live fund missing from the catalog | Rows after the last known fund's end stay keyed by the code, as an unknown fund, until the catalog lists it; then they move to it | Inventing a fund is worse than waiting for one |
| The catalog corrects a date or adds a fund later | The next read uses the corrected data; unpicked rows can move | Nobody said which fund those rows were; the current data gives the best answer |
| **Renames, handovers, more funds** | | |
| A fund renamed its code | Its rows under both codes resolve to it, as one position | The code log (section 4) keeps the old code under the fund |
| A code moved from one share class to another | Each class's window from its own NAV history, then the dates the class refresh saw it carry the code; else the live class | Classes of one fund share the fund's SEC dates, so only their own prices and the code log separate them |
| A live fund renamed away, and another fund took its old code | Under the old code, the renamed fund's window ends the day before the taker starts; rows since then are the taker's by date, and the default is the fund carrying the code now | A live fund has no cancel date, and its own prices run on under its new code, so the taker opening is the evidence that it left |
| More than two funds over a code's life | The windows in start order; each neighbouring pair is judged as above | Every overlap is between neighbours |
| **Picks and the switch** | | |
| The evidence decides | No switch shown | Asking would only let the operator contradict the data |
| Undecidable | The switch is shown; the row reads as the live fund and is flagged until picked | The one case the data can't answer |
| A pick the data supports | The picked fund | The pick is the fact |
| A pick corrected data no longer supports | The date rule; the row is flagged; the pick stays stored | The ledger never loses what someone said, and never follows it into an impossible answer |
| A pick the current data shows impossible | Refused at write | Storing it would only create a flagged row |
| A Balance written by editing a holding's units | The holding's fund, stated on the row; a stated Balance fits while that fund holds a position, even after it closed | The operator edited that holding, so its fund is the fact; the edit is dated today, which the date alone could read as another fund |
| **Broker rows** | | |
| Any broker row | The rule above; never a pick | A broker sends a code, not a fund; its duplicate check keeps comparing that code |

### 3. Positions are keyed by (portfolio, fund, class)

The fold keys a catalog fund's position by its resolved share class, not by the
code it was recorded under. The old and the live fund under one code become two
positions in the same portfolio, each with its own units, cost, NAV and history.
A row that resolves to no catalog fund (a custom asset, a US security, a cash
account, a fund the catalog doesn't list yet) keeps today's key: the case-folded
code.

The class in the key is the share class as it is **now** (followed through its ISIN
and the class refresh's successor rules, as `resolveCatalogSymbol` does), so a
multi-class rebrand that changes the class name keeps one position.

### 4. Codes a fund has carried are kept as catalog history

The holding row's anchor does a second job today: it remembers which fund a code
named after the code has left the catalog. A single-class fund that renames its
code has its share-class row's ticker overwritten in place, so nothing in the
catalog says the old code was ever that fund. Without the anchor, ledger rows under
the old code would resolve to nothing.

That memory is a fact about the fund, not about the user, and the SEC does not
republish it, so it moves to the market database as an append-only log of every
code each share class has carried and when it was seen (`fund_code_claims`). The
class refresh writes it; nothing deletes from it, like `fund_share_classes` itself
and the NAV history. `listFundsUnderCode` reads it, so a renamed fund's old code
resolves to its fund by the same rule as a reused one. It is seeded once from the
current catalog and from every existing holding anchor, which is today's only record
of renames that happened before the log existed.

### 5. Holding rows keep only metadata

A `holdings` row stays the home for what the operator sets and the ledger can't
hold (colour, source label, a custom asset's names and facts, a cash account's
currency), now keyed by the same position key as the fold. It no longer decides
which fund a position is: the fold never reads its anchor. The anchor columns stay
during the move (written, unread) so the change can be reverted, and are dropped in
a later, separate step.

US holdings are out of scope: they keep their FIGI anchor (`catalog_figi`) and their
code key until a separate decision.

## The trade-off, stated plainly

**A catalog correction can move an unpicked past row to the other fund.** If the SEC
corrects a fund's cancel or registration date, or a live fund that was missing from
the catalog appears, the next read applies the rule to the corrected data and an
unpicked row on the boundary can change funds, with its position's units, cost and
return. That is correct under the facts-only rule: the row never said which fund it
was, and the best answer is the one the current data gives. The same holds for a
trade whose date the operator corrects.

**The operator is rarely asked.** The switch appears only when the evidence can't
decide, so most rows near a boundary carry no pick and follow the data. A row that
does carry one keeps it; if corrected data makes it impossible, the row is flagged
for the operator rather than silently following the pick or silently dropping it.

## Options considered

- **Keep the frozen binding and fix only the grouping** (key positions by the
  holding's anchor). Rejected: it keeps a derived answer stored on a projection and
  keeps "delete and re-record" as the only fix for a wrong link.
- **Write the derived fund onto every ledger row at save.** Rejected: it freezes
  regenerable catalog data into the precious ledger, the exact mistake the
  facts-only rule exists to prevent (a lagging class refresh would bake a wrong fund
  into history), and it erases the difference between "the operator said" and "the
  app guessed".
- **Keep code history in app.db instead of the market database.** Rejected for now:
  it is fund data, the same for every user, written by the market jobs. app.db is the
  per-user system of record, and every demo session gets its own in-memory app.db, so
  each would need its own copy of the log. The market database already holds the
  never-pruned NAV history the app depends on; the cost is the same for both (a
  rebuilt market database loses what the SEC no longer serves), stated under
  Consequences.
- **Show the fund switch whenever a row's date makes a closed fund possible** (the
  behaviour this replaces). Rejected: on the catalog checked when this was accepted,
  almost every apparent overlap between two funds under one code was a missing or
  copied date, not two funds open at once, so the question went to rows the evidence
  already answers.

## Consequences

- **The known limit is gone.** A portfolio can hold a closed fund and the live fund
  that reused its code at the same time, as two positions; the Record sheet's merge
  warning and the "already holds this code as another fund" refusal go away.
- **The fund switch is the exception.** The Record sheet and the Advisor's holding
  card offer it only for an undecidable row. Flagged rows (undecidable and unpicked,
  or a pick corrected data no longer supports) are listed for the operator to settle.
- **Renamed-fund routing simplifies.** A sale recorded under a fund's new code and
  its history under the old code resolve to the same fund, so they are one position
  without moving the row to the code it was first recorded under. The routing step
  (`routeToLedgerCodes`, `heldLedgerCodes`) can retire once the fold keys by fund.
- **Readers address positions by key, not code.** NAV reads (`navTickerFor`, the
  anchor-scoped ticker of a retired class), look-through, the Advisor and MCP read
  tools, and the position screen and detail sheets, which open a position by ticker
  today, take the position key (or a code plus fund) where a code can name two
  positions.
- **One app.db migration**, additive: the two ledger columns and the holdings
  position key. The market database gains `fund_code_claims`. Nothing is backfilled
  onto the ledger: no existing row carries a stated fund, since none was stored.
- **A rebuilt market database loses renames it can't see again.** Its code history
  is as durable as its NAV history. The anchor columns are dropped only after the log
  is confirmed to cover every holding they anchor.
- **Removing the old anchor columns is a later, separate step.** Dropping stored data
  can't be undone by reverting code, so it waits until the new fold has run cleanly
  and is approved on its own.

---

> **Note (2026-12-31).** The Advisor and its holding card, named above, were removed with the
> in-app chat. The decision is unchanged: a fund is picked in the Record sheet, in History's
> editor, or by a connected agent.
