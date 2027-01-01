---
name: verify
description: >-
  Check a Macrotide change in the running app on made-up data: figures agree between
  screens, charts and the agent tools, edits survive a reload, and screens fit. Use after
  changing anything a user or their agent sees (figures, entries, prices, funds, cash,
  targets, MCP tools, screens), before calling it done, and after a deploy.
---

# Verify a change

Tests and review come first. This finds what they miss, which has mostly been **one
figure worked out differently in two places**. Do the parts the change could affect, and
report the rest as not checked.

## Run it on made-up data

Use the `verify:` commands. They only open `data/verify/`, never the real `data/app.db`;
plain `npm run dev` opens the real one, and `npm run db:seed` wipes it. In a worktree, set
up `node_modules` first
([local development](../../../docs/how-to/local-development.md#working-in-a-git-worktree)).

```bash
npm run verify:data                                  # the demo's portfolios, plus the edge cases
AUTH_DISABLED=1 npm run verify:dev -- -p <a free port>
npm run verify:agent                                 # what a connected agent reads, as text
```

In a worktree, give `verify:data` the main checkout's fund catalog to copy:
`npm run verify:data -- <main checkout>/data/market.db`. Without one, the closed-fund case
is missing.

`verify:data` starts over each time it runs. Run it at the start of every check, with your
server stopped: after a day the app fetches real prices over the made-up ones.

## 1. Figures agree

For each figure the change touches, compare every place that shows it, for All and for each
portfolio: the headline, the end of the chart, the holdings list, the position page,
History's totals, and `verify:agent`. They should match to the satang.

Two figures may differ on purpose: the chart's return is time-weighted and History's is
money-weighted. Before calling a mismatch a bug, read the doc that defines the figure:
[balances](../../../docs/explanation/balances-and-history.md),
[cash](../../../docs/explanation/cash.md),
[chart](../../../docs/explanation/portfolio-chart.md),
[health](../../../docs/explanation/portfolio-health.md).

## 2. Edge cases

| Portfolio in the sample data | What should hold |
|---|---|
| Shared names | A fund also held in Main counts as one holding in concentration. Its cash account stays separate from Main's account of the same name, and its own two spellings are one account |
| Only reserved cash | The balance shows, with no return, gain or loss |
| Sold, custom, and value only | The sold fund is gone but its gain stays. The custom asset uses its latest recorded price. The K-FIXED balance, entered as a value with no cost, has units, and its value is never counted as a gain: the headline, History and the agent leave it out of the return and say so |
| Closed fund | Marked closed, valued at its last price |
| Experiment | It has no target of its own: every place says the same about that |

Add by hand what the change needs and this lacks, such as a renamed fund, a foreign cash
account or a missing price. Unknown must read as unknown, never as 0.

## 3. Edits stick

Through the screen, not the API: add, edit, rename and delete one entry of the kind the
change touches. After each, **reload**, then check the figure in section 1's places. Look
for a holding that vanished, a second copy, and a field that should be locked on a synced
holding. For a route that writes, repeat one edit in the demo ("Try the demo", with
`AUTH_DISABLED` off).

## 4. Screens fit

Look at each changed screen at 375, 820 and 1440 wide, and once in dark mode. Check long
names, large amounts and the empty state; text or badges past the edge of their card;
sheets and menus, which a screenshot of the page misses; Back; and the browser console.

## 5. After a deploy

What local data can't show. Read only, and keep real figures out of chat, issues and commits:

- The running version is the new one, and the changed screen shows the change.
- Sign-in works. If you can't sign in, ask the user to check.
- If tools changed, an agent connected to the live app can call them.
- If import changed, a real screenshot imports. That one needs the user.

## Finish

Stop the server you started, delete the `data/verify` folder, and check `git status`:
`next dev` can add its own block to `AGENTS.md`, which doesn't belong in the commit.

Report three short lists: **checked** (with sizes and places compared), **found**, and
**not checked**, with why. A problem that was there before the change is reported, not
fixed in the same commit.
