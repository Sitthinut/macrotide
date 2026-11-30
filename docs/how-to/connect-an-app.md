# Connect an app to your account

Let an app that supports MCP (Claude, Claude Code, Codex, and others) read your
portfolio, performance, plan and journal, and, if you allow it, add journal
entries, plan lines and transactions. Each app signs in with your own account;
you can undo any change it makes and disconnect it at any time. What the
connection exposes and how it's secured: [reference/mcp.md](../reference/mcp.md).

Your connector address is `<your Macrotide address>/api/mcp`. **Account →
Connected apps** shows it with a Copy button.

## Claude (web, desktop, mobile)

1. In Claude, open **Settings → Connectors → Add custom connector**.
2. Paste the connector address. Leave the OAuth client fields empty; Claude
   identifies itself with its published client identity.
3. Click **Connect**. Macrotide opens: sign in if asked, check that the consent
   screen names the app you just connected, tick **Also allow changes** if you
   want it to add to your data, and click **Allow**.

## Claude Code

```bash
claude mcp add --transport http macrotide https://<your Macrotide address>/api/mcp
```

Then run `/mcp` in Claude Code, pick `macrotide` and sign in in the browser it
opens. A connector already added in Claude also reaches Claude Code.

## Codex

```bash
codex mcp add macrotide --url https://<your Macrotide address>/api/mcp
codex mcp login macrotide
```

`codex mcp login` opens the browser to sign in and approve.

## An app that can't sign in through a browser

For a server-side agent or a scheduled job:

1. In **Account → Connected apps**, click **Create key**, name it after the app,
   and pick an expiry and whether it can change data.
2. Copy the key (it starts with `mtk_`). It's shown once.
3. Configure the app to send it as a header on every request to the connector
   address: `Authorization: Bearer <key>`.

Treat the key like a password: anyone holding it can read your data until you
revoke it.

## Undo a change

Every change an app makes is listed under **Account → Connected apps → Changes
by apps**. Click **Undo** to reverse one. If you've edited what it added since,
Undo leaves it alone and says so; edit it yourself instead. Plan lines undo
newest first.

To switch an app between reading only and making changes, disconnect it and
connect it again.

## Disconnect

**Account → Connected apps → Disconnect** (or **Revoke** for a key). The app
loses access on its next request. **Sign out everywhere** signs out browsers
only; it doesn't disconnect apps.

## Troubleshooting

- **The app says authorization failed.** Check the address ends in `/api/mcp`
  and uses the exact host you sign in on (no redirect to another host).
- **A self-hosted Macrotide behind a firewall or CDN.** Hosted apps such as
  Claude call the connector address and the `/.well-known/oauth-*` paths from
  their own servers, so those paths must be reachable from the internet over
  IPv4.
