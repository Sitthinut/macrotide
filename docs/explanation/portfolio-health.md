# Portfolio health

Macrotide's Portfolio screen answers one question — *is anything off, and what
should I do about it?* — without inviting the daily score-chasing that
measurably harms passive index investors. It does that with:

- **A plain-language headline** — the single most important thing right now, in
  a sentence ("Nothing needs attention — keep contributing"). This leads the
  screen.
- **Four named checks** — drift, fees, diversification, cash — each shown as a
  value + a status (good / watch / act) + a one-line reason. Independent,
  individually actionable, scannable. A target made of rules has its own card under them,
  so the screen leaves drift out of the list.
- **Analytics as drill-down** — allocation, drift table, region look-through,
  single-name overlap — one tap below the checks, never the lead.

There is deliberately **no single 0–100 "portfolio quality" grade** in the UI.
The component math still exists, but a
chase-able headline number is not shown. The rest of this doc explains why, and
how the trickiest check — diversification — is computed honestly on partial
data.

## Why no single grade

Macrotide used to lead with a transparent 0–100 composite (drift 30, fees 25,
concentration 25, cash 20). It was well-built — deterministic, no AI, every
deduction explained. The problem was never the math; it was framing one number
as *the* number. Three reasons it was demoted:

1. **False precision from arbitrary weights.** "Why is fees worth 25 and cash
   20?" has no principled answer. Blending non-commensurable units (drift pp +
   fee % + a concentration index + cash %) behind fixed weights manufactures
   confidence the inputs don't support — a poor fit for an app that openly warns
   "don't rely on it for real decisions." Methodological guidance on composite
   indicators is explicit here: the weights act as implicit *trade-offs* (a
   weakness in one dimension silently offset by strength in another), so a
   weighting choice not grounded in theory is arbitrary and demands sensitivity
   analysis before anyone leans on the headline.[^composite]

2. **A tracked number should be actionable.** Nielsen Norman Group's rule for
   metrics: a change in a surfaced number should map to a real change the user
   can act on. A composite drifting 78 → 74 doesn't tell you what to do — the
   *component* that moved does. A blended grade is a vanity metric; the named
   checks are not.[^nng-vanity]

3. **A grade is a check-back-and-optimise hook — exactly what hurts passive
   investors.** The behavioural evidence is one-directional: frequent checking
   and tinkering measurably lower returns (Wealthfront cites daily-checkers
   earning ~0.2%/yr less, twice-daily ~0.4%/yr less, and notes that viewing
   asset-level performance amplifies loss perception).[^wealthfront] The
   documented wins come from *inaction* — staying invested, moving cash into the
   market, not trading cleverly.[^morningstar-inertia] A "get the number up"
   loop works against the one behaviour an index investor should keep: do
   nothing and keep contributing.

The credible heavyweight for portfolio analysis — Morningstar's Portfolio X-Ray
— deliberately does **not** roll quality into one number. It shows distinct
lenses (asset class, sector, region, expense ratio, single-holding influence)
and lets you drill.[^xray] Single scores in the market are either scoped
goal-readiness projections (Empower / Fidelity retirement scores) or lead-gen
devices (SigFig) — never a persistent "how good is your portfolio" grade. The
named-checks list mirrors X-Ray's panel-of-lenses; the plain-language headline
mirrors the calm, low-frequency framing the behavioural literature endorses.

The composite is kept in code (`lib/portfolio/score.ts`) and `/api/analysis` still
returns it. It is simply not the user's headline.

## The four checks

Each check is a pure function of the health signals
(`lib/portfolio/health.ts`) — no AI, no network, every status explained by a
short reason string. Two correctness invariants hold across all of them:

- **Missing data never fakes a score.** A holding with no published fee is
  excluded from the blended rate (numerator *and* denominator), not counted as
  0%, and the rate says how many it leaves out. With no known fee there is no rate,
  and the composite leaves the fee component out.[^fee] Look-through we don't have is treated as unknown, never as "clean"
  (see [Diversification](#diversification-the-hard-one)).
- **The absence of a plan is not a perfect score.** With no target model, drift
  is *undefined*, so it is excluded — not awarded full marks. Rewarding the
  absence of a plan would be dishonest.

| Check | Value shown | Good / watch / act on… |
| --- | --- | --- |
| **Drift** | pp off your target mix | tracking gap vs the target model: under 5pp good, 5 to under 10pp watch (a small rebalance), 10pp and up act (a significant gap to review before trading); no target → a "set a target" prompt, not a grade; a [target made of rules](#targets-made-of-rules) → which rules are past their limits, and no gap |
| **Fees** | blended TER % | weighted expense ratio vs index-grade bands, over the holdings with a published fee; the others are counted in a note, and with none published it reads "Not published", not 0% |
| **Diversification** | top fund % · top 3 % | single-fund size + underlying look-through (below) |
| **Cash** | cash % | investable cash as a drag on long-term returns, over everything that isn't reserved |

Against a list of funds, drift matches exact codes, so a near-identical fund under another code counts
as off target and can overstate the gap. That is why a large gap asks for a review
instead of presenting trades to place. The headline and the drift check read the
same bands (`driftTone` in `lib/portfolio/health.ts`), so they can't disagree.

The plan's target is measured on every portfolio together. One portfolio is measured only
against a target of its own: one that does a single job, such as holding tax funds, would
always look far off the plan's while the whole book is on it. Without one it shows no drift,
and its Health header points to All. Connected apps are told the same.

### Money outside the target

Some money isn't meant to follow a target: a managed portfolio
someone else runs, a legacy fund that can't be sold, an emergency fund. The user marks
it, and drift, the tracking gap and the suggested rebalance measure the rest as if it
were the whole portfolio:

- **No target** — a whole portfolio or a single holding, set in its edit form. The
  portfolio's own target is kept for later but ignored.
- **Reserved cash** — an account whose Purpose is Reserved
  ([cash](./cash.md#purpose-role--label)).

Both stay in net worth, the mix, look-through, fees and diversification: they are
still part of what the user owns. The return tells them apart: no-target money counts in
it, reserved cash doesn't. Each baht is counted once: reserved cash inside a no-target
portfolio is no-target money.
One helper, `lib/portfolio/target-scope.ts`, answers "what counts" for the screens
and connected apps.

- **Nothing asks to trade it.** Prompts to trim a large holding look at counted
  money only, and a no-target holding the target also names is never suggested as a buy.
  The diversification check still reports it, as a fact.
- **The cash check's base is everything except reserved cash.** No-target money stays in
  it because it is invested; over the drift base, a little cash beside a large no-target
  portfolio would read as "100% cash".
- **Nothing left to score** (all of it no-target money or reserved cash) reads "Nothing to score",
  not a perfect zero.
- **The drift card says what it measured.** Under the gap, one list adds up to the
  total: what counts toward the target, then each no-target portfolio or holding and each
  reserve by name (`lib/portfolio/target-split.ts`). With nothing left out, there is
  no list.
- **A no-target portfolio has no drift card.** Its Drift check still says why there is
  nothing to score. Its share of all portfolios is in the Concentration card, as on any
  portfolio's page.
- **"No target" is a choice, not a gap.** A plan or portfolio that simply has no target
  yet reads "Target not set yet" or offers "Set a target", so the two can't be mixed up
  where both show.
- **The mark is a setting, not a kind of asset,** so it isn't a tag in the holdings
  list. A holding marked by itself says "No target" beside its weight and on its own
  page; a no-target portfolio says it once, on its card and in its Health header.

A holding's mark lives with its row, so it ends when the holding is fully sold. When a
code is corrected or a broker account is sent to another portfolio, the mark follows the
money once the marked holding is gone. While part of it is still held, the mark stays
there and the holding the rest went to isn't marked. Two holdings that become one are
marked if either was: a mark too many shows on the holding and clears in one tap, while
one lost unseen would have the app suggest trading money the user said to leave alone.

### Targets made of rules

A list of exact funds is one kind of target. The other is a set of named rules that any
fitting fund can fill, for a plan written as shares and limits ("80% stocks, never under
70%") rather than as codes. A target is one kind or the other and keeps it: a list isn't
converted, and the two are never mixed.

| Rule | Measured on |
| --- | --- |
| **Overall mix** — a stocks share with a least, a most or both. Bonds and cash to invest are the rest | the base money |
| **Split inside a part** — each group's share, with one allowed distance either way | the money in that part's groups |
| **A part's least and most** | the base money |
| **Most for one holding** in a part, one fund added up over every portfolio. Cash in the part isn't one | the base money |
| **Reserve** — a least amount of cash marked Reserved, in baht | that cash, wherever it is |

The **base money** is what counts toward the target, plus any no-target money the user gave
a stocks share ("counts as 60% stocks"). Reserved cash is never in it. Such a portfolio
moves the overall mix but is not in a group, and nothing suggests changing it.

- **A holding is in one group, or waits to be sorted.** A fund the user named comes first,
  then a fund that tracks an index the group takes, from the fund's own published index
  rather than a guess from its name. Anything else, or anything two groups claim, is listed
  to sort, sometimes with the group that seems to fit. Bonds and cash wait only once some
  part holds their kind. A fund whose asset class doesn't say how much of it is stocks
  (mixed, gold) asks for a share only when there is an overall mix.
- **Unknown is a range, not a guess.** An unsorted holding could be in any group, and one
  with no price could be worth anything, so each share is worked out as the lowest and
  highest it could be. The card says once, beside the holdings to sort, that some figures are
  ranges until then, and a rule names only a missing price or exchange rate; a connected app
  gets the full reason with each rule. A rule is inside or outside only when the whole range
  is. A holding too small to change an answer doesn't hold it up.
- **"On plan" needs every rule** worked out and inside its limits. Otherwise the headline
  names the one rule past its limits, or counts them, and counts the holdings to sort.
- **Limits are inclusive and tested before rounding.** A share just past one is shown with
  enough decimals to differ from it.
- **No score and no gap.** A rule is kept or it isn't, so there is no drift figure, and the
  composite leaves the component out as it does with no target.

On the Portfolio screen such a target has its own Target section in place of the drift card:
each rule under the part it belongs to ("Overall" for the mix, the reserve and a part's only
rule), with where it is now, its limits and a thin bar (the allowed range, and a mark for now,
left out while now is still a range). Holdings to sort share one row, which comes first while
a rule waits on them. It opens one form that asks for each one's group and, for a mixed fund,
its stocks share. Nothing changes until it is saved, all together or not at all, and what is
left blank stays to sort. A row opens to its exact target and the holdings in it; the Stocks
row also lists the shares the user gave for no-target portfolios and mixed funds, each of
which can be changed there. Only a rule past its limits carries a dot, and it starts open.

What the user decides (which fund is in which group, how a fund counts) is stored inside
the rules, so copying, undoing or deleting the target carries it. The rules have a version;
one this app doesn't know is refused, never partly read. Code:
`lib/portfolio/target-rules.ts` (the shape), `evaluate-rules.ts` (the working out) and
`rules-text.ts` (the words every surface shares).

Drift, fees, and cash are direct reads of signals macrotide already computed.
Diversification is the one that needed a rethink.

## Diversification — the hard one

### Why fund-count HHI was wrong

The old concentration component scored a Herfindahl–Hirschman index over
*fund-level* weights. That is wrong in **both** directions for an index
investor:

- **It punishes clean broad-index portfolios.** A textbook *one world-equity
  fund + one bond fund* book has a high fund-count HHI and scored as "highly
  concentrated" — even though, underneath, it holds thousands of names across
  every region. The metric measured *how few funds you hold*, which is not a
  risk.
- **It is fooled by hidden redundancy.** Five funds that all track the S&P 500
  look diversified to a fund-count metric (five holdings!) while being ~100% US
  large-cap underneath — the exact concentration that matters, invisible to HHI.

The replacement measures concentration where it actually lives: in the
*underlying* exposure, with the fund-level facts as a certain floor. A fund held in
several portfolios counts once in those facts: 20% of the book in one portfolio and 20%
in another is one 40% position. Cash accounts stay separate.

### The two parts

Diversification is now two independent checks; **the worst status wins** (a
category, not an arithmetic blend of penalties):

- **B2 — single-fund size.** Flags when any one *equity or alternative* holding
  is too large a share of the book (>35% → act, 25–35% → watch). This reuses the
  existing advisory threshold, needs no extra data, and always ships. Bonds and
  cash are exempt: a 45% *bond* fund is a conservative tilt, not concentration
  risk — it surfaces under cash/allocation, not here. The acid test: a clean
  *world-equity + bond* book must read **good**, and it does.

- **B1 — look-through.** Aggregates what each fund holds *underneath*, across
  funds, two ways:
  - **Single-name overlap** — the largest single underlying company as a % of
    the whole book, summed across every fund that holds it (Morningstar calls
    this "Stock Intersection": the five-"diversified"-funds investor who is
    secretly 15% in one mega-cap).[^intersection] Macrotide reports it as a
    **lower bound** — "*at least* ~4% is Apple, across 2 funds" — because for
    most funds we only have their top-5 holdings, which capture a minority of
    NAV. (Even Morningstar's Stock Intersection truncates to each fund's top 50
    and flags the result as incomplete for funds with many holdings;[^intersection]
    our top-5 is a deeper truncation, so "at least" is the only honest framing.)
    A **redundancy flag** ("these two funds share their whole top-5 →
    effectively the same exposure") rides alongside; it is high-confidence even
    on thin data.
  - **Region** — measured **against your target**, not as an absolute. 100% US
    is usually *intended* for a global index investor (the world is ~60% US by
    market cap), so an absolute region penalty would punish a correct, deliberate
    tilt. Instead, region is drift-in-disguise: it flags only when actual region
    weight diverges from what your plan implies (90% US when your target implies
    ~60%), capped at "watch". With **no target**, region is shown as plain
    disclosure — a statement, never a deduction. *Today the per-fund region data
    is too coarse (a single foreign/domestic/mixed mandate) to compute that
    divergence honestly, so region ships as disclosure only; the scorer already
    accepts a region-divergence signal, so the target-relative flag activates for
    free once richer region data lands.*

### The asymmetry that makes partial data honest

Look-through coverage is partial and lumpy — full underlying holdings for a
handful of funds, top-5 for some, a coarse region mandate for most, nothing for
many Thai funds. For a typical book we might "see through" only half the equity.
The metric must never imply it X-rayed 100% when it saw 50%. The rule that makes
this honest is **asymmetric**:

> Look-through may *escalate* concern. It may never *grant* comfort.

The absence of a bad finding in half-visible data is **not** evidence of
diversification — so it can never improve the status or add points. A confirmed
ugly finding *can* lower the status, gated by how much we actually saw:

| Equity look-through coverage | Look-through may drive… |
| --- | --- |
| **High (≳ 60–75%)** | good / watch / act — trusted |
| **Partial (~40–75%)** | **watch** at most, with the coverage caveat in the copy ("based on the ~40% we can see") — never **act** |
| **Low (< ~40%)** | disclosure only — the status is set by the certain fund-level fact |
| **Zero** | the check silently degrades to the fund-level diversification read |

This single rule dissolves the two traps a naïve coverage-weighted blend falls
into: missing data can't fake a *good* score (absence never certifies), and 20%
coverage plus one ugly name can't tank a *bad* one (a low-coverage finding caps
at "watch"). We never multiply a penalty by a coverage fraction; we gate
*whether a flag may fire and how loudly*.

In the internal composite, the same asymmetry applies: look-through can only
**subtract** on a high-confidence finding, never add, and missing data is
neutral — so a clean portfolio with thin coverage keeps full marks. Fund-count
HHI is dropped as the basis entirely.

### How it's presented

The check's **value stays the certain fund-level fact** (`Top fund 38% · top 3
60%`) — fully known, no caveat, the number a passive investor can act on.
Look-through lives in the *reason* prose, where its hedge sits naturally, never
as a competing headline number. Coverage is a rounded clause ("the ~85% of your
stocks we can see"), **never a gauge or a dial** — a coverage % rendered as a
half-empty arc reads as a grade you're failing and invites "get coverage up", a
number the user cannot act on.

When look-through finds concentration that is *inherent to index investing*
(global funds are US-heavy by design), the copy names it as **expected** so the
user doesn't "fix" what isn't broken. When it finds *genuine* hidden
concentration, the copy says "worth understanding" —
never "rebalance now", never a trade button. It is an *understanding* surface,
consistent with the don't-tinker ethos.

This keeps the build within macrotide's purity rule: `lib/portfolio/health.ts`
and `score.ts` stay DB- and network-free. The look-through aggregation is
computed server-side from `market.db` (feeder look-through + top-5 holdings +
the per-fund region mandate) and injected as a precomputed argument.

## What was decided, and what was held

- **Drop the 0–100 headline grade from the UI; keep the math internal.** Chosen
  over keeping a muted "3 of 4 good" roll-up — cleaner and more honest.
- **Concentration = independent flags, worst-status-wins.** Rejected the
  "worse-of(region, single-name)" combinator: a `max()` over two
  non-commensurable lenses over-fires on exactly the clean global portfolios the
  redesign exists to protect.
- **Region is target-relative / disclosure-only**, never an absolute penalty.
- **Look-through escalates only, coverage-gated** — rejected the
  coverage-weighted score blend.
- **Component weights are unchanged** (drift 30 / fees 25 / diversification 25 /
  cash 20). Re-weighting was considered and **held**: the weights are arbitrary
  either way, and since the composite is no longer the headline, re-tuning them
  is low-payoff. The honest fix was hierarchy and the concentration math, not
  new weights.

## Related

- [Architecture](./architecture.md) — the two-database split (look-through data
  lives in regenerable `market.db`) and where health/score code sits.
- [Design principles](./design-principles.md) — deterministic, transparent,
  "honest mirror".
- [Product direction](./product-direction.md) — the index-first view:
  cost and behaviour, not prediction or engagement.
- [Decisions log](./decisions/README.md) — the one-line locked picks.

---

[^nng-vanity]: Nielsen Norman Group, *Vanity Metrics: Add Context to Add
    Meaning* — a surfaced metric should be actionable; context (rates, time
    windows, comparison to a target) is what makes a number meaningful.
    <https://www.nngroup.com/articles/vanity-metrics/>

[^wealthfront]: Wealthfront, *How Often Should You Check Your Portfolio?* —
    daily-checkers earn ~0.2%/yr less, twice-daily ~0.4%/yr less (figures from a
    SigFig study of tracking-software users, the cause being overtrading); it
    also cites a *Journal of Behavioral Finance* finding that viewing
    asset-level performance lowers risk tolerance.
    <https://www.wealthfront.com/blog/often-check-portfolio/>

[^morningstar-inertia]: Morningstar, *The Long View* podcast with Vanguard's
    head of behavioral economics Andy Reed — *Inertia Is the Most Powerful Force
    in Behavioral Finance*: for the vast majority of investors the right move is
    to do nothing, and good design harnesses that inertia rather than fighting
    it.
    <https://www.morningstar.com/personal-finance/andy-reed-inertia-is-most-powerful-force-behavioral-finance>

[^xray]: Morningstar Portfolio X-Ray presents distinct lenses — asset class,
    sector, region, weighted expense ratio, single-holding influence — as an
    analysis panel, not a single quality grade.
    <https://www.morningstar.com/help-center/portfolio/xray>

[^intersection]: Morningstar's "Stock Intersection" aggregates the same
    underlying security across all your funds and reports its total weight,
    naming which funds contribute — the canonical single-name-influence lens. It
    uses each fund's top 50 holdings and notes this "may result in incomplete
    analysis for funds with a large number of holdings."
    <https://www.morningstar.com/help-center/portfolio/stock-intersection>

[^composite]: OECD / EC Joint Research Centre, *Handbook on Constructing
    Composite Indicators: Methodology and User Guide* — the canonical reference
    on composite-index methodology. It treats weights as trade-offs
    (compensability: a low score on one indicator offset by a high score on
    another) and stresses that weighting and aggregation choices must be grounded
    in a theoretical framework and tested for robustness, not assumed.
    <https://www.oecd.org/en/publications/handbook-on-constructing-composite-indicators-methodology-and-user-guide_9789264043466-en.html>

[^fee]: Excluding unknown-fee holdings from both numerator and denominator (vs
    the old `ter ?? 0`, which scored unknowns as free) — see `blendedTer` in
    `lib/portfolio/health.ts`.
