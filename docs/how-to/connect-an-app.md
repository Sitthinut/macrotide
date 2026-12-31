# Connect an app to your account

Let an app that supports MCP (Claude, Claude Code, Codex, and others) read your
portfolio, performance, plan and journal, compare an account with what your broker or
bank shows, and, if you allow it, add journal entries, plan lines and transactions and
save when an account last matched. Each app signs in with your own account;
you can undo any change it makes and disconnect it at any time. What the
connection exposes and how it's secured: [reference/mcp.md](../reference/mcp.md).

Your connector address is `<your Macrotide address>/mcp`. **Account →
Connected apps** shows it with a Copy button, plus steps for each app under
**Connect an app**.

## Claude (web, desktop, mobile)

1. In **Account → Connected apps → Connect an app → Claude**, click **Add to
   Claude**. Claude opens its "Add custom connector" dialog with Macrotide filled
   in. (Or in Claude, open **Settings → Connectors → Add custom connector** and
   paste the connector address; leave the OAuth client fields empty.)
2. Click **Connect**. Macrotide opens: sign in if asked, check that the consent
   screen names the app you just connected, tick **Also let it add** if you want
   it to add to your data (and then **Also let it edit and delete** if it may
   also fix or remove what's there, and set your targets and which money counts
   toward them and your return), and click **Allow**. An app connected
   before edit and delete existed can only add: disconnect it and connect again
   to tick the second box.

## Claude Code

```bash
claude mcp add --transport http macrotide https://<your Macrotide address>/mcp
```

Then run `/mcp` in Claude Code, pick `macrotide` and sign in in the browser it
opens. A connector already added in Claude also reaches Claude Code.

## Codex

```bash
codex mcp add macrotide --url https://<your Macrotide address>/mcp
codex mcp login macrotide
```

`codex mcp login` opens the browser to sign in and approve.

## An app that can't sign in through a browser

For a server-side agent or a scheduled job:

1. In **Account → Connected apps → API keys**, click **Create API key**, name it after the
   app, and pick what it can do (read; read and add; or read, add, edit and
   delete, which also covers your targets and which money counts toward them and your
   return) and when it expires. A key's access can't be changed later: create a
   new one and revoke the old.
2. Copy the key (it starts with `mtk_`). It's shown once, together with how to
   use it in your app.
3. Configure the app to send it as a header on every request to the connector
   address: `Authorization: Bearer <key>`. Keep the key in the app's secret
   settings, or in an environment variable the app reads at startup:

```bash
# Claude Code (single quotes: it stores the variable's name, not the key)
claude mcp add --transport http macrotide https://<your Macrotide address>/mcp \
  --header 'Authorization: Bearer ${MACROTIDE_API_KEY}'

# Codex
codex mcp add macrotide --url https://<your Macrotide address>/mcp \
  --bearer-token-env-var MACROTIDE_API_KEY
```

Treat the key like a password: anyone holding it can read your data until you
revoke it.

## Undo a change

The latest changes apps made are under **Account → Connected apps → Recent
changes**; **View all** lists every change from the last 180 days. Click
**Undo** to reverse one. If you've edited what it added since,
Undo leaves it alone and says so; edit it yourself instead. Plan lines undo
newest first.

To switch an app between reading only and making changes, disconnect it and
connect it again.

## Disconnect

**Account → Connected apps → Disconnect** (or **Revoke** for a key). The app
loses access on its next request. **Sign out everywhere** disconnects every app,
revokes every key and stops broker sync, along with signing out your browsers.

Connecting an app, connecting it again or creating a key asks you to confirm with
your passkey or Google if you signed in more than a day ago. When the consent screen
shows again for an app that can add or edit, those boxes start ticked; untick them to
take that away.

## Troubleshooting

- **The app says authorization failed.** Check the address ends in `/mcp`
  and uses the exact host you sign in on (no redirect to another host).
- **A self-hosted Macrotide behind a firewall or CDN.** Hosted apps such as
  Claude call the connector address and the `/.well-known/oauth-*` paths from
  their own servers, so those paths must be reachable from the internet over
  IPv4.
