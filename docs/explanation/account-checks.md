# Account checks

*Last updated: 2026-12-31*

How Macrotide compares an account with what its broker or bank shows, and how it
knows when each one last matched. For the ledger being checked, see
[Balances and History](./balances-and-history.md) and [Cash](./cash.md); for the
tools' inputs, see the [MCP reference](../reference/mcp.md#checking-an-account).

## Why a check, and not a new Balance

A ledger is right only if nothing is missing from it, and a missing entry makes no
noise. Entering a new Balance hides one: the total looks right again, while the buy
that was missed is still missing, so cost and return stay wrong. A check does the
opposite. It shows the difference first, changes nothing, and leaves the fix to the
entry that was wrong or missing.

Bank accounts are the exception: they are kept by
[Set balance](./cash.md#cash-kinds-and-the-fold) alone, so once the user has seen the
difference, recording the new balance is the normal fix.

Accounts are checked when it matters, not on a fixed date: after a move or a sync,
and before a decision that relies on them. An agent asks only for the accounts that
bear on the question.

## What is compared

**Units and cash balances, never value.** Value moves with prices, so two different
positions can show the same one. The record is read as it was at the end of the day the
broker's figures are from: entries dated later don't count.

| Case | How it is read |
|---|---|
| Fund or stock | Units. Equal within 0.01 units, when that is also at most 0.1% of the holding: screens show fewer decimals than the record keeps, but 0.01 of a coin can be real money |
| Cash | The full balance in the account's own currency, equal to within 0.01. Reserved money is included: a purpose is a label on the money, not a separate balance. A foreign account's figure must name its currency, so a baht figure is never read as dollars |
| One bank account kept as several here (a part [moved out to reserve it](./cash.md#moving-money-between-accounts)) | Named together, and compared with their total |
| A partial list | Only what is listed. The rest is reported as not compared |
| A complete list | A holding left out is one the broker doesn't have. A cash account left out never is: a list of funds rarely shows cash |
| A renamed fund, or a code two funds have used | The figure is read as the fund a Balance under that code on that date would be ([ADR 0007](./decisions/0007-fund-identity-on-the-ledger.md)). If the portfolio holds both and the dates can't decide, it asks which |
| Units worked out from a baht figure | Compared like any other, and named as a possible reason when they differ |
| An entry still waiting for its price | Not compared, naming the entry: its units aren't known, and unknown is never counted as zero |
| A record that starts with a Balance after the date | Not compared: it says nothing about earlier days |

## Possible reasons

Each difference comes with a few reasons to look into, those with evidence in the
ledger first: an order that may still be settling, an entry dated after the figures,
the same entry twice, a trade whose cash never moved in the account, a split, another
share class or an old code, a closed fund's payout, a figure rounded on the screen,
or a dividend taken as units. An unrecorded buy, sale, deposit or withdrawal always
comes last, with the date of the last entry to look from.

They are suggestions. Macrotide never picks one or fixes the record: the user agrees to
the cause, and the entry is added or edited with the usual tools.

## When it last matched

Saving a check stores a result for each holding and cash account it compared: matched
or not, the date of the figures, when the check ran, and whether they came from a sync,
a screenshot or typing. Macrotide makes the comparison itself when saving, so an app
can't declare a match.

**Whether a match still holds is worked out each time it's read.** It holds while the
entries dated on or before it are the same facts and give the same units. So any change
to them breaks it, wherever it was made (the app, a connected app, a sync), and undoing
the change restores it. An older match that still holds then counts instead. A note or
the name of a cash account isn't such a fact, but a cost is: it changes the return.

| Status | Meaning |
|---|---|
| `matched` | Matched in the last 35 days, with nothing recorded since |
| `moved` | Matched, then more was recorded: check after the move |
| `old` | Matched more than 35 days ago |
| `never` | Never matched |
| `changed` | An entry behind its last check was added, edited or deleted, or a corrected price moved its units |
| `differs` | Its last check found a difference that is still there |

**A portfolio's status is its parts'.** It is `matched` only when every holding and cash
account is, and its date is the oldest of theirs. `partly` means some never matched. A
holding the broker has and the record doesn't counts as a part until it is recorded and
matches, or a later complete list no longer has it.

**Recent means 35 days** (`RECENT_MATCH_DAYS`): a month plus a few days, so someone who
buys monthly and checks afterwards isn't told their record is old just before the next
buy, while a missed order or dividend still surfaces within about one statement.

## Synced brokers

A broker sync brings in completed orders, not what the broker says is held now, so
there is nothing to compare after one: orders that add up to the record say nothing
about an order the sync never received. A synced portfolio is checked like any other,
from the broker's own list of holdings.

## Where this lives

- The comparison's rules, reasons, statuses and their numbers (pure):
  [`lib/portfolio/account-check.ts`](../../lib/portfolio/account-check.ts).
- Reading the ledger on a date, saving, and what still holds:
  [`lib/db/queries/account-checks.ts`](../../lib/db/queries/account-checks.ts).
- The tools: [`lib/mcp/check-tools.ts`](../../lib/mcp/check-tools.ts).
