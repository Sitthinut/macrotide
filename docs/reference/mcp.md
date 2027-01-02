# MCP server

Macrotide serves its data to a user's own agents, and lets them add to it and fix it, over the
[Model Context Protocol](https://modelcontextprotocol.io). A user adds the
endpoint to an MCP client (Claude, Claude Code, Codex, or any client that
supports remote MCP servers with OAuth), signs in with their own account, and
the client can call the tools below on that account's data only. How to connect
a client: [how-to/connect-an-app.md](../how-to/connect-an-app.md).

Code: [`lib/mcp/`](../../lib/mcp) (server, auth gate, API keys, connected apps),
[`app/mcp/route.ts`](../../app/mcp/route.ts), the auth server config in
[`lib/auth/index.ts`](../../lib/auth/index.ts), the consent page under
[`app/(auth)/oauth/consent/`](<../../app/(auth)/oauth/consent>).

## Endpoint

| | |
|---|---|
| URL | `<PUBLIC_APP_URL>/mcp` |
| Transport | Streamable HTTP, `POST` only, stateless (no sessions), JSON responses |
| Protocol | 2026-07-28, and 2025-era clients through the SDK's stateless fallback |
| Auth | `Authorization: Bearer <token>`: an OAuth access token or an API key |
| Rate limit | 120 calls a minute per user (all of their clients and keys together); 30 failed credentials a minute per IP (a valid one is always served) |

`GET` and `DELETE` answer 405. With `AUTH_DISABLED=1` the endpoint answers 404:
single-owner dev mode has no accounts to scope to.

## Authorization

Macrotide is its own OAuth 2.1 authorization server (better-auth's `jwt` and
`mcp` plugins, the latter built on `@better-auth/oauth-provider`). The issuer is
`<PUBLIC_APP_URL>/api/auth`.

| Discovery document | Path |
|---|---|
| Protected resource metadata (RFC 9728) | `/.well-known/oauth-protected-resource` and `/.well-known/oauth-protected-resource/mcp` |
| Authorization server metadata (RFC 8414) | `/.well-known/oauth-authorization-server` and `/.well-known/oauth-authorization-server/api/auth` |

- **Client registration:** Client ID Metadata Documents only (`@better-auth/cimd`,
  profile `mcp-2026-07-28`). The client's `client_id` is an HTTPS URL it controls;
  macrotide fetches it (public addresses only, no redirects followed). Open
  dynamic client registration is off, and the plugin's client-admin endpoints
  (`/oauth2/create-client`, `update-client`, `get-clients`, `delete-client`,
  `client/rotate-secret`) refuse every caller (`clientPrivileges` denies all).
  The plugin's public-client lookup and sign-out endpoints are off.
  The consent screen and Connected apps show an app's host only from a URL
  `client_id`, never from its self-declared `client_uri`.
  An approval belongs to the `client_id` URL, so it stays when the app changes its
  document (a new name, a new return address): whoever controls that URL is the
  app the user approved.
- **HTTPS required:** the resource URL must be HTTPS (plain HTTP only on
  localhost). When `PUBLIC_APP_URL` doesn't qualify, the OAuth plugins aren't
  loaded, `/mcp` and the consent page answer 404, and Account hides Connected
  apps; the rest of the app runs normally.
- **Grants:** authorization code with PKCE (S256), and refresh token. No
  client-credentials grant: every token acts for a user who signed in.
- **Scopes:** `macrotide:read` (the read tools), `macrotide:write` (the add
  tools), `macrotide:edit` (the edit and delete tools, and those that set targets
  or what counts toward them and the return; counts only together with write) and
  `offline_access` (a refresh token). No `openid`: macrotide is not an
  identity provider. The 401 challenge names read, write and edit, so clients ask
  for all three; the consent screen grants write only if the user ticks "Also let
  it add", and edit only if they also tick "Also let it edit and delete". Edit is
  its own scope so a connection or key granted before edit and delete existed
  never gains them: the user reconnects (or makes a new key) and ticks the box.
- **Sign-in:** the authorize endpoint sends a signed-out user to `/login`, which
  shows a "connect an app" variant and, after sign-in (passkey, Google, or a new
  account), resumes the authorization ([`lib/auth/oauth-continue.ts`](../../lib/auth/oauth-continue.ts)).
  A request with `prompt=login` or `max_age` shows the sign-in screen even to a
  signed-in user and resumes only after a fresh sign-in.
- **Reconnecting:** an app the user already approved for everything it asks gets
  its code without the consent screen if the user signed in within the last 24
  hours (logged as `app_reconnected`). With an older sign-in the consent screen
  shows again, and allowing it there asks to confirm with a passkey or Google;
  `prompt=none` gets `interaction_required`. The add and edit boxes start as the
  user's current approval of that app has them, and unticked for a new app.
- **Consent:** `/oauth/consent` names the app by the host of its `client_id` URL
  next to the name it gives itself (both in the heading), lists what it asks for, and says where the
  browser returns.
- **Tokens:** access tokens are signed JWTs, audience-bound to the endpoint URL,
  valid 15 minutes. Refresh tokens last 30 days from last use and rotate on every
  refresh. Repeating the same refresh within 30 seconds gets the same answer again,
  new refresh token included, for an app whose reply got lost; a different request
  with it is refused. Reusing a spent token after that revokes the grant's refresh
  tokens.

### What every request must pass

1. A bearer credential. The session cookie is never read here.
2. For an OAuth token: a valid signature from macrotide's keys, issuer, audience
   (`/mcp`), expiry, an `azp` claim, and the `macrotide:read` scope.
3. A **live grant**: the user still exists, the client isn't disabled, and the
   user's consent row for that client exists. The token's scopes are cut to what
   the consent still grants. Signed tokens can't be revoked on their own, so this
   check is what makes Disconnect take effect on the next call.
4. For an API key: a matching hash, not revoked, not expired, its user exists.

The resolved user id is never null; tools run in that user's owner DB context,
so the query layer's per-user scoping applies. Demo sessions have no account and
can't reach the endpoint.

| Response | When |
|---|---|
| 401 + `WWW-Authenticate: Bearer resource_metadata="…"` | No credential |
| 401 `invalid_token` | Bad, expired or revoked token; unknown, revoked or expired API key; grant disconnected |
| 403 `insufficient_scope` | Token or key lacks `macrotide:read` |
| 429 + `Retry-After` | Over the per-user rate limit, or one more failed credential from an address over its limit |
| Tool result with `isError` | `storage_full` or `database_full`: there is no room to save it, and nothing was saved. Or the user's apps and pages asked for too much at once: retry in a minute |

### API keys

For clients with no browser to sign in (a server-side agent, a scheduled job). A
user creates one in **Account → Connected apps** with a name and an optional
expiry (30 days, 90 days, 1 year, or none). The key (`mtk_` + 43 characters) is
shown once; only its SHA-256 is stored, with its first characters for display.
A key carries `macrotide:read`; "Can read and add" adds `macrotide:write`, and
"Can read, add, edit and delete" adds `macrotide:edit` too. Connected apps tags
each app and key "read only", "can add" or "can edit and delete". Revoking a key takes
effect on its next request.
Limit: 20 live keys per user.

### Housekeeping

better-auth never deletes spent tokens, so the endpoint deletes access and
refresh tokens that expired more than a day ago, at most once an hour
([`pruneSpentOAuthTokens`](../../lib/mcp/connected-apps.ts)). It never deletes by
`revoked`: a rotated refresh token is marked revoked and must stay findable until
it expires, so presenting it again still revokes the grant's whole family.

## Tools

All tools run on the caller's data only. The read tools are marked
`readOnlyHint: true`.

| Tool | Returns |
|---|---|
| `read_portfolio` | Whole-book readout (total value, allocation, drift from target, blended fee, concentration, cash drag, realized gains, income, money-weighted return, and the funds that return leaves out because they have no cost, `noCostFunds`) plus a per-portfolio breakdown; `portfolio` focuses one, `ticker` adds one fund's figures. `totalValue` is the balance the app shows, so it includes `recentSales`, [money from sales](../explanation/cash.md#sale-money-in-the-balance) in the last 30 days that is in no fund or cash account yet (absent when there is none); every share is of the holdings without it. The whole-book `trackingGapPp` is against the plan's target, each portfolio's against its own; `null` means no target is set, or everything there is no-target money or reserved cash (`nothingToScore`). For a [target made of rules](../explanation/portfolio-health.md#targets-made-of-rules) `targetKind` is `rules`, `drift` is empty and `rulesCheck` says how each rule stands, which holdings are still to sort and which have no price; each portfolio's row carries its one-line result as `rules`. `withoutTarget` (value, share and what is marked) and `reservedCash` are two separate figures, each absent when there is none: drift is measured without both, and `cashPct` is investable cash over everything not reserved. `cashAccounts` lists each cash account with its value, `role` (`investable` or `reserved`) and `label`. `accountChecks` says when each portfolio, and each holding and cash account in it, [last matched its broker or bank](../explanation/account-checks.md#when-it-last-matched), or that it never has |
| `read_performance` | The time-weighted return over a `range`, as the app's chart shows it, beside the same-period SET and S&P 500 returns. Money added or taken out isn't gain or loss, and reserved cash is left out (`reservedCashLeftOut`). A fund added as a balance counts from its market value that day, with or without a cost; `noCostFunds` names those without, which `read_portfolio`'s return leaves out. Also the total value at the start and end and the net money added between (`moneyAdded`) |
| `read_plan` | The written plan (markdown) and its parsed sections |
| `read_journal` | Journal entries with their ids, newest first (pinned lead), filtered by `kind`, `tag`, `since`; paged |
| `read_transactions` | Ledger events with their ids, newest first, filtered by `portfolio`, `ticker`, `kind`, `since`, `until`; paged (50 a page, up to 200); marks broker-synced rows |
| `find_funds` | Thai funds by tracked index, asset class, region, sector or free text, cheapest own fee first (by relevance for free text). One row per fund, under the share class that fits best, with its other classes listed below it; every code can be held, and carries that class's own fee, [all-in cost](#all-in-cost), tax wrapper and dividend policy. `sortBy: "all_in_cost"` ranks by the total instead. `trackingIndex` matches the exact index (`tracks`) and names the variants it left out (`variantNote`). A `domestic` or `foreign` search also says when it left out funds that may invest in both (`mixed`), and how many unless it searched by text. A class with no charged fee yet reads as not published. A fund that can invest abroad carries its stated currency hedging (`fxHedging`: `full`, `partial`, `discretionary`, `none`, `per-class`, or `unknown` when the SEC doesn't say). `limit` counts funds |
| `compare_funds` | One to eight share classes side by side ([below](#compare_funds)): cost, buy and sell fees, fee rank, hedging, returns, risk, size, age, minimums, and what differs in what they track or hold |
| `find_cheaper_alternatives` | Share classes with a lower fee than the one held, in the same tax wrapper, including a cheaper class of the same fund. When the held fund's index is known, only funds tracking that exact index. Each says why it is comparable (`basis`, `comparableBecause`) and whether its whole cost is known to be lower (`cheaperInTotal`); those come first. Takes a class code, a fund's own code or an SEC project id |
| `find_us_securities` | US stocks and ETFs by symbol or name, with an ETF's expense ratio where its prospectus figure is on file |
| `read_missing_dividends` | Dividends the caller's US and SET stocks and ETFs should have received that their ledger doesn't hold, newest ex-date first, filtered by `portfolio`, `ticker`, `since`. Each has the ex-date, amount per share, shares held before it and gross amount; `unknown` lists what the market data can't say (`paymentDate`, `taxWithheld`, `exchangeRate`). `status` is `missing`, `unclear` (a row with another amount, only part of an ex-date's payments, or a split the ledger lacks: `reason` says which) or `not_paid_yet`; a recent one with no known payment date says `maybeNotPaid`. Ones already recorded are only counted. A `missing` one carries `toRecord`, a `record_transactions` row whose blanks (`null`) only the user can fill, unless a broker connection keeps the position (`syncedFrom`). `unchecked` names stocks with no dividend list. Writes nothing ([`lib/mcp/dividend-tools.ts`](../../lib/mcp/dividend-tools.ts), [how it decides](../explanation/balances-and-history.md#dividends-you-may-have-missed)) |
| `check_account` | A comparison of a portfolio's units and cash balances with the broker's or bank's figures for a date: what matches, what differs and why it might, what is missing on either side, and what couldn't be compared. Stores nothing ([below](#checking-an-account)) |
| `read_target_models` | The caller's templates and the curated ones: id, name, mix or `rules`, figures (marked when estimated from the mix; none for rules) and which plan or portfolio each is the target of; plus `withoutTarget`, the portfolios and holdings marked "No target" |

The tools are defined in [`lib/advisor/tools.ts`](../../lib/advisor/tools.ts) and served
by [`lib/mcp/server.ts`](../../lib/mcp/server.ts), on the same calculations as the
screens, so an agent sees the same figures the app shows. `read_journal`, `read_transactions` and
`read_target_models` are MCP-native so they can page and return the ids the edit and delete tools take;
`check_account` ([`lib/mcp/check-tools.ts`](../../lib/mcp/check-tools.ts)),
`compare_funds` ([`lib/mcp/compare-tool.ts`](../../lib/mcp/compare-tool.ts)) and
`read_missing_dividends` ([`lib/mcp/dividend-tools.ts`](../../lib/mcp/dividend-tools.ts)) are too.
`read_transactions` and `read_portfolio` find a SET stock by its plain code as well as its `.BK` ticker.
How the fund tools treat unpublished fees and classes not sold to the public:
[data-model.md § Parent fund vs. share classes](./data-model.md#parent-fund-vs-share-classes).

#### All-in cost

`allInCost` is what holding a class costs a year: its own total fee plus, for a feeder
fund, its master fund's. `totalPct` is set only when every part is known; otherwise it is
`null` and `status` says why:

| `status` | Meaning |
|---|---|
| `complete` | Every fee is known. For a fund that holds its securities itself, the total is its own fee |
| `master-fee-unknown` | A feeder whose master fund's fee isn't on file |
| `held-funds-fees-unknown` | It holds other funds, whose fees aren't on file, or no breakdown of what it holds is published |
| `own-fee-unknown` | The class's own fee isn't published |

`ownFeeAsOf` is the factsheet date of the own fee, and `stale` marks one over half a year
old. `masterFee` names the ETF, its fee before any waiver, the filing date of the
prospectus it comes from (`filedOn`) and when Macrotide last read that ETF's filings
(`checkedOn`). Only US-registered ETFs have one: how it is found, and which are left out,
is in [market-data-pipeline.md](../explanation/market-data-pipeline.md#coverage-limits--what-is-and-isnt-deep). Sorted by all-in cost, funds with a known, current total come first; the
rest follow by own fee and `ordering` says how many of each there are. They are never
ranked against each other, since a low own fee says nothing about the total.

Currency hedging isn't in it. What hedging costs or earns shows up only in a fund's return, so
the answer says so whenever one of the funds hedges.

#### `compare_funds`

Takes `codes` (one to eight share-class codes; one gives that class's full facts). Every
figure belongs to the class asked about, never to another class of the fund, and carries
its date (`asOf`) and `stale: true` when over half a year old. `null` means not published,
or not distinguishable from a placeholder.

| Field | Holds |
|---|---|
| `cost` | The [all-in cost](#all-in-cost) and its parts |
| `tradingFees` | Buy and sell fee charged, and the most the prospectus allows. `0` means not charged |
| `feeRank` | Position of the own fee among classes of the same exposure and tax wrapper sold to the public, with the `group` in words and how many classes and funds are in it. `position: null` with a `reason` when the group is under 5 classes or 3 funds, or what the fund holds isn't clear (a style the SEC files as "other", say) |
| `hedging` | The stated policy, and the share of foreign currency hedged on the factsheet date |
| `returns` | 1-year return, and 3- and 5-year returns a year, for the class and its declared benchmark |
| `maxDrawdownPct`, `trackingErrorPct` | Largest fall over 5 years (or since a younger fund's start); distance from the benchmark |
| `tracks`, `benchmarks` | The exact index and what it covers, when known; the declared benchmark as written |
| `startedOn`, `ageYears`, `classSizeThb`, `fundSizeThb` | Registration date and age; net assets of the class, and of all classes together when each is known |
| `minimums` | Smallest first and next purchase; `0` means none is set |
| `availability`, `classNote` | Who can buy, where the SEC data says so |
| `topHoldings` | The five largest holdings |

`costOrder` ranks the funds whose total is known and lists the others with the reason.
`differences` goes through what they track or hold (index, master fund, asset class,
region, sector, hedging, wrapper, dividends); a field counts as the same only when it is
known for all of them. `returnsEndOn` has more than one date when the returns cover
different spans. `notes` on a fund says when its code named several classes, when more than
one fund has used the code, and when the fund is closed.

### Write tools

Listed only for a connection granted `macrotide:write`. Changes apply at once,
with no approval step. These tools only add; editing, deleting, and setting targets or what
counts toward them need `macrotide:edit` (below).

| Tool | Does |
|---|---|
| `add_journal_entry` | Adds a note, decision, question or reading entry (source `connected_app`) |
| `add_to_plan` | Adds one line to a plan section, creating the section if it's missing |
| `record_transactions` | Records up to 50 ledger events (trades, balances, cash) in one portfolio, named or by id, as one batch, through the same path as `POST /api/transactions` ([`recordTransactions`](../../lib/portfolio/record-transactions.ts)) |
| `save_account_check` | Runs `check_account`'s comparison again and saves the result, so `read_portfolio` can say when each holding and account last matched ([below](#checking-an-account)) |
| `create_target_model` | Creates one of the caller's templates from a `mix` of sleeves (ticker or label, weight, optional asset class) totalling 100%, from `rules` (an overall mix, parts with groups, limits, a reserve; funds by code, with `kind` when a listed security and a Thai fund share one; portfolios by name), or as a copy of another template (`basedOn`) ([`lib/mcp/target-tools.ts`](../../lib/mcp/target-tools.ts)) |

A portfolio name resolves only among the caller's own
portfolios; an unknown one returns an error listing theirs.
`record_transactions` refuses a ticker that a broker connection already syncs
into that portfolio (the same guard as the holding-proposal path), since it
would count the position twice. A cash event (`deposit`, `withdraw`,
`cash_balance`) always records a cash account: `quoteSource` defaults to `cash`
and any other source is refused, and the ticker is the account's name, kept as
typed even when a listed symbol shares it. A non-THB cash event must give its
native `units`. A non-THB row without `fxToThb` gets that day's rate, from the
same source as the web form's rate field ([`fillTradeDateRates`](../../lib/portfolio/record-transactions.ts)):
one lookup per call, after the write limits pass, for at most three of the ECB's
reference currencies. The result names the rates it used (`filledRates`). With no
rate found, nothing is recorded and the app is asked for the rate. A cash row
with no baht figure gets units × rate, whether the rate was given or looked up. The result carries `warnings` when a cash account is named
like a listed symbol, or a security's ticker is a currency code. A row given under
a renamed fund's current code goes under the code the portfolio holds it under, so
it offsets those units; the result lists each such move (`recordedUnder`). Where more
than one old code shows as that code, or the portfolio also holds the current code
itself, the row keeps the code it was given. Under a code more than one fund has
used (a closed fund's code taken by a live one), a row is linked by its date: the
closed fund for a date in its life, else the live fund. The result says which, and
why (`linkedTo`, with the code's `otherFunds`); a row's `fundProjId` picks the other.
A stock listed in Thailand is given by its plain code (`PTT`) and recorded as `PTT.BK`; the result says so
(`listedAs`). A code that is also a US ticker or a Thai fund goes to the one the portfolio already holds, or, for
a row not in baht, to the US one; otherwise nothing is recorded and the error names the choices, and the app
passes the `.BK` ticker or `listedOn` (`SET`, `US`, `fund`) once the user has said. A dividend whose note carries
an ex-date (`Ex-date 2025-10-01`, as `read_missing_dividends` gives it) is refused when that portfolio already
has one for the same stock and ex-date, unless `allowDuplicate` is true.
A pick that can't be recorded (a fund that never used the code, one held only under
class codes, two funds for one code, or a fund other than the one the portfolio holds
the code as) records nothing.

A repeated identical call (same app, tool and arguments within 10 minutes, the
first change not undone) is treated as a retry: it returns the first change's
result with `duplicate: true` and writes nothing. For a batch the user really
made twice, `record_transactions` takes `allowDuplicate: true`. Plan sections
and lines must be single lines. Errors return the input problem (an unknown
portfolio, a synced ticker, a schema violation); anything unexpected returns a
generic "nothing was saved" message and is logged server-side.

### Checking an account

`check_account` (read) and `save_account_check` (add) take the same figures
([`lib/mcp/check-tools.ts`](../../lib/mcp/check-tools.ts)). What counts as equal, the
reasons suggested and the statuses are in
[Account checks](../explanation/account-checks.md).

| Input | |
|---|---|
| `portfolio` | A name or id. Two portfolios of the same name need the id |
| `asOf` | The day the figures are from (`YYYY-MM-DD`), not in the future |
| `complete` | Whether `holdings` lists everything the portfolio holds, at every broker it uses. Only then does a holding left out count as missing at the broker |
| `holdings` | Up to 300 of `code` and `units`, with `fundProjId` when more than one fund has used the code |
| `cash` | Up to 50 of `account`, `balance` (the full balance in the account's own currency) and `currency` (needed when it isn't baht). `alsoCovers` names other accounts here that are part of the same real one |
| `figuresFrom` | Saving only: `sync`, `screenshot` or `typed` |

The result lists `matched`, `differs`, `missingInRecord`, `missingAtBroker` and
`notCompared`. Each difference carries `record`, `shown`, `difference` and `causes`,
which name the ledger rows to look at. Neither tool changes the ledger: a difference is
fixed with `record_transactions` or `edit_transactions` once the user agrees, then
checked again.

`save_account_check` stores Macrotide's own comparison, one row for each holding or
account compared; differences are saved too, and stay open until a later check matches.
It refuses when nothing could be compared, and doesn't save a cash account the record
doesn't have. The same check saved again within 10 minutes with the same outcome is a
retry (`duplicate: true`); after a fix the outcome differs, so it is saved. Undo removes
the saved rows.

### Edit and delete tools

Listed only for a connection granted both `macrotide:write` and `macrotide:edit`
([`lib/mcp/edit-tools.ts`](../../lib/mcp/edit-tools.ts)). `set_no_target` and
`set_cash_purpose` are here because they change the user's drift and return and can
clear a setting the user made; an add-only connection neither sees them nor is told
of them. The edit and delete tools act on any of the
caller's own rows, including ones the user entered by hand, and never on another
user's: rows are looked up through the user-scoped queries, and an id that isn't
the caller's is reported as not found.

| Tool | Does |
|---|---|
| `edit_transactions` | Changes fields of up to 50 ledger events by id (date, kind, ticker, units, amount, value, price, fee, note); unnamed fields stay. A code that more than one security uses takes `listedOn`, as when recording; given without a new ticker, it corrects which one the row means |
| `delete_transactions` | Deletes up to 10 ledger events by id |
| `edit_journal_entry` | Changes one entry's kind, title, text, link or tags |
| `delete_journal_entries` | Deletes up to 10 entries by id |
| `edit_plan` | Replaces one line of a plan section, named exactly as `read_plan` shows it |
| `remove_from_plan` | Removes one line, or a whole section of at most 10 lines |
| `edit_target_model` | Changes one of the caller's templates (name, tagline, and its mix or the whole of its `rules`, whichever kind it is); a curated template is refused, so copy it with `create_target_model` first |
| `sort_target_holdings` | In a target made of rules, puts up to 100 holdings (`sorts`) each in a group, or not in a group (`group`), or says how much of one, or of a "No target" portfolio, counts as stocks (`stocks`). One call is one change with one undo; if any is refused, none is saved. The plan's target unless `model` names another; the other rules stay as they are. For use only when the user says so ([`lib/mcp/rules-tools.ts`](../../lib/mcp/rules-tools.ts)) |
| `set_target` | Sets a template as the plan's target, or with `portfolio` that portfolio's own; `null` clears it (a portfolio then has no drift of its own and counts only toward the plan's) |
| `set_no_target` | Marks a portfolio, or one `holding` in it, "No target", or clears the mark (`noTarget: false`). For use only when the user says so. Refuses a cash account, which `set_cash_purpose` sets aside |
| `set_cash_purpose` | Sets a cash account's [Purpose](../explanation/cash.md#purpose-role--label): `role` (`investable` or `reserved`) and an optional `label` (omitted keeps the current one, `null` clears it). For use only when the user says so. Takes no amount: to reserve part of an account, first move that part to a new account ([how](../explanation/cash.md#moving-money-between-accounts)), then reserve it. A partial amount stored through the API is kept. Refuses a holding that isn't cash, an unknown account, a call that changes nothing, and a name in more than one portfolio when no `portfolio` is given ([`lib/mcp/cash-tools.ts`](../../lib/mcp/cash-tools.ts)) |

- **No bulk deletes.** Every delete names its rows; there is no delete-all and no
  delete by filter. A call over its row cap is refused whole.
- **All or nothing.** If any named id is missing, or any edit is refused, the
  call changes nothing.
- **Broker-synced rows** (an `external_id`) can't be edited or deleted: the next
  sync would put them back. An edit can't move a trade onto a ticker a broker
  connection syncs into that portfolio.
- **Ledger rules.** An edit follows the same facts-only rules as
  `PATCH /api/transactions/[id]`: the amount is a positive magnitude signed by the
  kind, `value` applies only to balances, and a trade keeps a baht amount or a
  unit count. A kind changes only within its family (fund trades among
  themselves, cash deposit and withdraw); a non-THB row's amounts are edited in
  History, where the exchange rate lives. An `amount` on a kind that moves no
  cash (a restatement, a cash balance, a split) is refused rather than dropped.
  A cash event keeps its account, and giving only the `amount` or only the `units`
  of a baht deposit or withdrawal changes both, so the balance and the money put
  in stay equal (a 0 beside the other figure counts as not given, as when
  recording). Moving a trade to another ticker clears its
  stored fund name and routes its prices by the new ticker (a catalogued Thai
  fund, else market), a SET stock's plain code becoming its `.BK` ticker as when recording.
- **Balance rows.** A fund's first balance is its starting balance (`opening`,
  which carries the money first put in); later ones are restatements
  (`snapshot`). Balances keep their kind and ticker, and every edit, delete and
  undo is checked ([`lib/portfolio/anchor-integrity.ts`](../../lib/portfolio/anchor-integrity.ts))
  and refused if it would leave a restatement with no starting balance, make two
  starting balances for one fund, or date the start after a restatement. Only
  problems the change would create count, so a ledger that already has one
  doesn't block unrelated changes.

### Limits

Every number lives in [`lib/mcp/limits.ts`](../../lib/mcp/limits.ts) (`MCP_LIMITS`
and `MCP_WRITE_RATE_LIMIT`); raising one is a one-line change there.

| Limit | Value | Counted |
|---|---|---|
| Changes per app | 30 an hour, 120 a day | Every call that changes something (add, edit or delete), per user and app |
| Deleted rows per app | 50 a day | Rows removed (transactions, journal entries, plan lines), per user and app |
| Edited rows per app | 200 a day | Rows overwritten (each transaction edited, each journal entry edited, each plan line replaced, each template edited, each target replaced), per user and app |
| Rows per call | 50 added or edited, 10 deleted; a removed plan section at most 10 lines | Per call |
| Burst | 30 changes a minute | Per user, across all of their apps |

An app is an OAuth client, or one API key (`key:<id>`). Budgets count the
change log over a rolling hour or day, so a restart doesn't reset them and an
undone change still counts; a refused or repeated call costs nothing. A refusal
returns `isError` with `structuredContent: { error: "limit_reached", resetsAt }`
and says when the limit frees up.

### Change log and undo

Each write and its `mcp_change` row are saved in one DB transaction
([`lib/mcp/changes.ts`](../../lib/mcp/changes.ts)): which app, which tool, a
plain summary, how many rows it deleted, and what's needed to reverse it: what
an add wrote, every column of each row before and after an edit, or every
column of each row a delete removed, plus any holding's details (asset class,
fee, names, catalog link) that vanished because a fund was left with no rows. Account → Connected apps shows
the latest three, and **View all** opens Changes by apps: every change from the
last 180 days, grouped by day, filterable by app, 50 at a time with Load more,
each tagged added, edited or deleted, with **Details** (each row or plan line;
for an edit, each changed field before → after) and **Undo** (an undone change
shows "reverted"). Changes older than 180
days are deleted. Undo is exact or refused: it deletes what an add wrote, writes an edited row
back column for column, re-inserts a deleted row under its original id, or
restores the plan's previous text, only if what the change left is still
exactly as it left it. If the user (or a later change) edited it since (for a
journal entry, pinning or archiving it counts), or the undo would break a
fund's balance rows (for example removing an app's starting balance after the
user added a later balance), or would put back a manual row for a ticker a
broker connection now syncs, undo answers 409 `changed_since` with the reason
and changes nothing; plan changes therefore undo newest first. A template the
app created can't be undone while it is a plan's or portfolio's target (set
another target first), and a target change can't be undone once the target has
changed again or the earlier template is gone. A "No target" mark or a cash
purpose undoes only while no later change to the same item stands, from any app, so
these undo newest first too. A purpose also refuses once the user has changed it in the
app, even back to the same value. A mark keeps no such time: one the user cleared and
then set again in the app can't be told from the first, so undoing the first clears it.
A holding's
details come back only where the fund had no row left; if the user added the
fund again and set its details since, theirs stay. Undoing an edit that moved a
marked holding's rows to another also takes the mark back off the other, and undoing a
delete that emptied a cash account restores its purpose, unless a new account of that
name has been given one.

### Result conventions

- **`detail`:** every tool takes `detail: "summary"` (default: a compact text
  view) or `"full"` (every field and id, as `structuredContent`,
  with the same JSON as text).
- **Lists say what was cut.** `read_journal` returns `total`, `offset` and a
  `nextCursor`; the summary says "Showing entries 1-20 of 63". Searches say when
  they hit their `limit` and how to narrow or raise it.
- **Next steps.** Results end with a short `Next:` line (or a `next` array in
  full mode) naming useful follow-up calls.
- **Errors** come back as tool results with `isError: true` and say what valid
  input looks like.
- **Size cap.** A result over 90,000 characters is cut with a notice saying how
  to ask for less (Claude's apps accept about 150,000 characters, Claude Code
  about 25,000 tokens).
- **Server instructions** (sent on connect) describe the data, units (baht, ISO
  dates), where to start, and whether the connection can add, edit or delete
  (that each change can be undone, and the limits).
