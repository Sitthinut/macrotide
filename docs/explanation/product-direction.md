# Product direction

*Last updated: 2027-01-02*

Why Macrotide exists, who it's for, and what belongs in it. The build order lives
on the [GitHub Project board](https://github.com/users/Sitthinut/projects/2), and
what already works is in the [README features list](../../README.md#features).

## In short

> **The investing backend for agents.**
>
> Give every agent you use a single source of truth for your portfolio, plan and
> market data.

It's built for investors in Thailand, with Thai funds, stocks and cash in one record.
Its job is to help you and your agent build an investing plan, decide each move,
and keep it all accurate over time.

It should help answer questions like these:

- Am I on plan?
- Where should this month's money go?
- Which world index fund costs the least in total?
- Is this fund still worth keeping?
- Am I keeping up with the index?

## Who it's for

1. **The person who runs it.** Macrotide is built first for its operator's own
   investing, for years of regular use. When needs conflict, theirs win.
2. **Thai investors who use AI agents.** They are welcome, and choices that help
   both are preferred.

It isn't built for people who want lessons, a chat inside the app, or trading
signals.

## What makes it worth using

An AI agent can already research, reason and explain. What it lacks is a reliable
record and facts it can trust. Macrotide provides those:

- **Every account in one place.** Funds, stocks and cash, whichever broker or bank
  holds them. A single platform mostly shows what you hold with it.
- **Accuracy.** A wrong record makes every answer built on it wrong. Unknown is
  shown as unknown, never guessed.
- **Thai fund data you can rely on.** Real fees, share classes, currency hedging,
  tax wrappers and fund history, from official sources.
- **Nothing to sell.** No fund is promoted, and cost is always visible.

## How Macrotide sees investing

Macrotide is index-first: most of the result comes from low cost, a sensible mix and
staying with the plan, not from predicting markets. So it always shows fees, compares
results with an index, and measures distance from the target.

You can still hold anything, and an honest record shows all of it. Every holding is an
**equity**, **bond**, **alternative** (property, gold, crypto) or **cash**.
Separately, it can be **core**, the broad low-cost heart of the portfolio, or
**satellite**, a small part for bets of your own, such as a single stock or a fund
that follows one theme.

Macrotide reports facts about a holding, such as its size, cost, return and
dividends. What to do about them is up to you.

## How it works

### One record, any agent

Macrotide holds what an agent needs to pick up where another left off:

- goals and preferences that shape the plan;
- the target, and the limits that can be checked;
- decisions, with the reason and when to look at them again;
- research worth keeping, with its source and date;
- open questions and things to do.

It doesn't keep chat history, how someone likes an agent to talk, or personal facts
that have nothing to do with investing.

Three rules keep the record trustworthy:

1. **Macrotide is enough on its own.** Nobody needs a separate notes app.
2. **Each fact, limit or decision has one home.** Someone who keeps their reasons
   in another app can go on doing that, and Macrotide points to them.
3. **Outside notes connect by links, not syncing.** Two synced copies end up
   disagreeing. An agent that reaches both is the bridge.

### Keeping the record right

Importing isn't enough: one missed trade makes a record wrong without anyone
noticing. Every account follows two steps:

1. **Record each move** when it happens, from a sync, a broker's message, a
   screenshot or by hand.
2. **Check it when it matters** against the broker or bank: after a move, and before
   a decision that relies on it. Always show when it last matched.

For bank accounts, Macrotide needs only the balance and what it is for: money to
invest, or money reserved.

### Macrotide calculates, agents reason

If an answer must be right and come out the same every time, Macrotide works it
out. If it needs judgment, the agent does it.

| Macrotide | The agent |
|---|---|
| Value, return, cost and fees | Research and news |
| Distance from the target and limits | Weighing options |
| Where new money should go to stay on plan | Explaining and teaching |
| How far a fund trails its benchmark | Questioning a decision before it is made |
| Backtests and the odds of reaching a goal | Writing up the reasons |

This has to work with general agents, not only coding agents: nobody should need to
write code to plan their investing.

Backtests and goal odds use mixes of broad indexes, in baht. They always show a
range and the assumptions behind it, never a single number that looks like a
promise.

### What the app is for

Agents are for recording, checking, comparing and planning. The app is for looking:

- your whole portfolio at a glance, and visuals that help you understand it;
- screening and comparing funds and stocks;
- seeing what agents changed, and correcting or undoing it.

Agents can also ask Macrotide for a clear, standard chart or table to show in their own
chat, so the numbers and the look don't depend on which agent drew it.

A new feature reaches agents first. It gets a screen when people will look at it
often, or need it to check the numbers.

## What people can count on

Connecting an agent to your money takes trust, so these come before any feature:

- **You decide what an agent can do.** Each one gets permission to read, to add, or
  also to edit, and you can disconnect it at any time.
- **Changes are made only when you ask for them.** Each one is logged and can be
  undone.
- **Macrotide never trades** or moves money.
- **Your data stays yours.** It is never sold, and no agent sees it until you connect
  it. Macrotide is open source, so you can run it on your own server.

## Deciding what to build

### How we'll know it's working

1. Every account is in Macrotide and shows when it last matched its broker or bank.
2. No decision relies on an account that hasn't been checked recently, and checking
   one takes a minute or two.
3. An agent can say where new money should go, and compare the funds that fit,
   without anyone retyping numbers or searching for fund data.
4. A yearly review runs from Macrotide, backtest and goal odds included, with no
   coding agent.
5. A new agent, with no chat history, can pick up where the last one left off.
6. Opening the app shows how the portfolio is doing at a glance.
7. You can see whether your results stay close to a fair index after costs, and
   whether anything meant to beat it has earned its place.

**If a feature doesn't help one of these, we don't build it.** Security, privacy and
upkeep always count.

When two ideas compete, prefer the one that makes the record more accurate, then
the one that covers more of what you own.

### Non-goals

**Product**

- **No trading or moving money.**
- **No chat, AI memory, market news or lessons in the app.** People's own agents do
  these better. Decisions and research worth keeping do belong in the record.
- **No stock picks, valuations or trading signals.** Splitting new money to follow the
  target, and comparing a fund with its index, are fine: they are calculations.
- **No spending or budget tracking.** Bank accounts are balances only.
- **No tax filing or advice.** It can show facts such as a fund's tax wrapper and
  how long it must be held.
- **No live trading data.** Daily prices are enough for long-term investing.
- **No guessing across Thai fund mergers.** No source publishes the link or the
  conversion ratio, so a merged fund stays at its last known price until the user
  updates it ([why](./market-data-pipeline.md#fund-mergers-degrade-gracefully-dont-auto-migrate)).

**Platform**, unless a real need appears

- **No scaling beyond one server and one SQLite writer.**
- **No company accounts, team accounts or enterprise sign-in.**
- **No native mobile app.** The web app works on a phone.

## References

- **Build order:** [GitHub Project board](https://github.com/users/Sitthinut/projects/2)
- **What works today:** [README features list](../../README.md#features)
- **What shipped:** [merged PRs](https://github.com/Sitthinut/macrotide/pulls?q=is%3Apr+is%3Amerged) and [releases](https://github.com/Sitthinut/macrotide/releases)
- **Why we picked what we picked:** [decisions/](./decisions/)
- **Architecture:** [architecture.md](./architecture.md)
