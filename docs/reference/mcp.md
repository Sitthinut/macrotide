# MCP server

Macrotide serves its data to a user's own agents, and lets them add to it, over the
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
| Rate limit | 120 calls a minute per user (all of their clients and keys together); 30 failed credentials a minute per IP |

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
  The consent screen and Connected apps show an app's host only from a URL
  `client_id`, never from its self-declared `client_uri`.
- **HTTPS required:** the resource URL must be HTTPS (plain HTTP only on
  localhost). When `PUBLIC_APP_URL` doesn't qualify, the OAuth plugins aren't
  loaded, `/mcp` and the consent page answer 404, and Account hides Connected
  apps; the rest of the app runs normally.
- **Grants:** authorization code with PKCE (S256), and refresh token. No
  client-credentials grant: every token acts for a user who signed in.
- **Scopes:** `macrotide:read` (the read tools), `macrotide:write` (the write
  tools) and `offline_access` (a refresh token). No `openid`: macrotide is not an
  identity provider. The 401 challenge names read and write, so clients ask for
  both; the consent screen grants write only if the user ticks "Also let it make
  changes".
- **Sign-in:** the authorize endpoint sends a signed-out user to `/login`, which
  shows a "connect an app" variant and, after sign-in (passkey, Google, or a new
  account), resumes the authorization ([`lib/auth/oauth-continue.ts`](../../lib/auth/oauth-continue.ts)).
  A request with `prompt=login` or `max_age` shows the sign-in screen even to a
  signed-in user and resumes only after a fresh sign-in.
- **Consent:** `/oauth/consent` names the app by the host of its `client_id` URL
  next to the name it gives itself (both in the heading), lists what it asks for, and says where the
  browser returns.
- **Tokens:** access tokens are signed JWTs, audience-bound to the endpoint URL,
  valid 15 minutes. Refresh tokens last 30 days from last use and rotate on every
  refresh; reusing a spent one revokes that grant's refresh tokens.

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
| 429 + `Retry-After` | Over the per-user rate limit |

### API keys

For clients with no browser to sign in (a server-side agent, a scheduled job). A
user creates one in **Account → Connected apps** with a name and an optional
expiry (30 days, 90 days, 1 year, or none). The key (`mtk_` + 43 characters) is
shown once; only its SHA-256 is stored, with its first characters for display.
A key carries `macrotide:read`, plus `macrotide:write` when created as "Can read
and change". Revoking it takes effect on its next request.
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
| `read_portfolio` | Whole-book readout (value, allocation, drift from target, blended fee, concentration, cash drag, realized gains, income, money-weighted return) plus a per-portfolio breakdown; `portfolio` focuses one, `ticker` adds one fund's figures |
| `read_performance` | Value at the start and end of a `range`, total return, and the same-period SET and S&P 500 returns |
| `read_plan` | The written plan (markdown) and its parsed sections |
| `read_journal` | Journal entries, newest first (pinned lead), filtered by `kind`, `tag`, `since`; paged |
| `find_funds` | Thai fund share classes by tracked index, asset class, region, sector or free text, cheapest first |
| `find_cheaper_alternatives` | Lower-fee funds with the same exposure as a given fund |
| `find_us_securities` | US stocks and ETFs by symbol or name |

These are the in-app Advisor's tools ([`lib/advisor/tools.ts`](../../lib/advisor/tools.ts)),
adapted in [`lib/mcp/server.ts`](../../lib/mcp/server.ts), so an agent sees the
same figures the Advisor does. `read_journal` is MCP-native so it can page.

### Write tools

Listed only for a connection granted `macrotide:write`. Changes apply at once,
with no approval step, and every tool is additive: nothing edits or deletes
existing data.

| Tool | Does |
|---|---|
| `add_journal_entry` | Adds a note, decision, question or reading entry (source `connected_app`) |
| `add_to_plan` | Adds one line to a plan section, creating the section if it's missing |
| `record_transactions` | Records up to 200 ledger events (trades, balances, cash) in one portfolio, named or by id, as one batch, through the same path as `POST /api/transactions` ([`recordTransactions`](../../lib/portfolio/record-transactions.ts)) |

Writes are limited to 30 successful writes a minute per user
(`MCP_WRITE_RATE_LIMIT`). A portfolio name resolves only among the caller's own
portfolios; an unknown one returns an error listing theirs.
`record_transactions` refuses a ticker that a broker connection already syncs
into that portfolio (the same guard as the holding-proposal path), since it
would count the position twice.

A repeated identical call (same app, tool and arguments within 10 minutes, the
first change not undone) is treated as a retry: it returns the first change's
result with `duplicate: true` and writes nothing. For a batch the user really
made twice, `record_transactions` takes `allowDuplicate: true`. Plan sections
and lines must be single lines. Errors return the input problem (an unknown
portfolio, a synced ticker, a schema violation); anything unexpected returns a
generic "nothing was saved" message and is logged server-side.

### Change log and undo

Each write and its `mcp_change` row are saved in one DB transaction
([`lib/mcp/changes.ts`](../../lib/mcp/changes.ts)): which app, which tool, a
plain summary, and what's needed to reverse it. Account → Connected apps shows
the latest three, and **View all** opens Changes by apps: every change from the
last 180 days, grouped by day, filterable by app, 50 at a time with Load more,
each with **Undo** (an undone change shows "reverted"). Changes older than 180
days are deleted. Undo is exact or refused: it deletes the journal
entry, restores the plan's previous text or deletes the transaction batch only
if what the change wrote is still exactly as it left it. If the user (or a
later change) edited it since (for a journal entry, pinning or archiving it
counts), undo answers 409 `changed_since` and changes nothing; plan changes
therefore undo newest first.

### Result conventions

- **`detail`:** every tool takes `detail: "summary"` (default: the compact text
  view the Advisor gets) or `"full"` (every field and id, as `structuredContent`,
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
  dates), where to start, and whether the connection can change anything (and
  that each change can be undone).
