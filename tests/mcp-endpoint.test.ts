// End-to-end tests for the MCP endpoint (POST /mcp) through the real
// better-auth instance and the official MCP client: who can call it, and that a
// caller only ever sees their own data.
import { randomUUID } from "node:crypto";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { POST } from "@/app/mcp/route";
import { auth } from "@/lib/auth";
import { mcpResource } from "@/lib/auth/base-url";
import { appDb, appSqlite, marketDb, marketSqlite } from "@/lib/db/client";
import { type DbContext, runWithDbContext } from "@/lib/db/context";
import { createBucket } from "@/lib/db/queries/buckets";
import { createJournalEntry } from "@/lib/db/queries/journal";
import { upsertPlan } from "@/lib/db/queries/plan";
import { oauthClient, oauthConsent, user as userTable } from "@/lib/db/schema";
import { createAppKey, revokeAppKey } from "@/lib/mcp/app-keys";
import { revokeConnectedApp } from "@/lib/mcp/connected-apps";
import { MCP_READ_SCOPE } from "@/lib/mcp/scopes";

const CLIENT_ID = "https://client.example/oauth/metadata.json";
const OTHER_CLIENT_ID = "https://other.example/oauth/metadata.json";

function ownerCtx(userId: string): DbContext {
  return { appDb, appSqlite, marketDb, marketSqlite, isDemo: false, sessionId: "owner", userId };
}

function seedUser(label: string): string {
  const id = `user-${label}-${randomUUID()}`;
  const now = new Date();
  appDb
    .insert(userTable)
    .values({
      id,
      name: `User ${label}`,
      email: `${id}@example.invalid`,
      emailVerified: true,
      createdAt: now,
      updatedAt: now,
    })
    .run();
  runWithDbContext(ownerCtx(id), () => {
    createBucket({
      id: `bucket-${id}`,
      name: `${label}-Portfolio`,
      typeLabel: "Free",
      icon: "○",
      color: "#3b82f6",
      brokerage: "EXAMPLE",
    });
    createJournalEntry({
      kind: "note",
      title: `${label} secret note`,
      body: `Only ${label} may read this.`,
      source: "test",
      pinned: false,
    });
    upsertPlan({ markdown: `## Principles\n- ${label} plan line` });
  });
  return id;
}

function seedClient(clientId: string) {
  const now = new Date();
  appDb
    .insert(oauthClient)
    .values({
      id: randomUUID(),
      clientId,
      redirectUris: JSON.stringify(["https://client.example/callback"]),
      name: "Example client",
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoNothing()
    .run();
}

function grant(userId: string, clientId: string, scopes: string[]) {
  const now = new Date();
  appDb
    .insert(oauthConsent)
    .values({
      id: randomUUID(),
      clientId,
      userId,
      scopes: JSON.stringify(scopes),
      createdAt: now,
      updatedAt: now,
    })
    .run();
}

async function issuer(): Promise<string> {
  return (await auth.$context).baseURL;
}

/** A signed access token shaped like the ones /oauth2/token issues. */
async function accessToken(
  userId: string,
  opts: { clientId?: string; scope?: string; aud?: string; expSeconds?: number } = {},
): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const clientId = opts.clientId ?? CLIENT_ID;
  const { token } = await auth.api.signJWT({
    body: {
      payload: {
        sub: userId,
        aud: opts.aud ?? mcpResource(),
        azp: clientId,
        client_id: clientId,
        scope: opts.scope ?? `offline_access ${MCP_READ_SCOPE}`,
        iss: await issuer(),
        iat: now,
        exp: now + (opts.expSeconds ?? 600),
      },
    },
  });
  return token;
}

function mcpRequest(headers: Record<string, string> = {}, body?: unknown): Request {
  return new Request(mcpResource(), {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...headers,
    },
    body: JSON.stringify(body ?? { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });
}

type Era = "legacy" | "modern";

async function connect(bearer: string, era: Era = "legacy"): Promise<Client> {
  const transport = new StreamableHTTPClientTransport(new URL(mcpResource()), {
    fetch: (url, init) => POST(new Request(url, init)),
    requestInit: { headers: { authorization: `Bearer ${bearer}` } },
  });
  const client = new Client(
    { name: "test-client", version: "1.0.0" },
    era === "modern" ? { versionNegotiation: { mode: { pin: "2026-07-28" } } } : {},
  );
  await client.connect(transport);
  return client;
}

function textOf(result: unknown): string {
  const content = (result as { content?: { type: string; text?: string }[] }).content ?? [];
  return content.map((c) => c.text ?? "").join("\n");
}

let userA: string;
let userB: string;

beforeAll(() => {
  seedClient(CLIENT_ID);
  seedClient(OTHER_CLIENT_ID);
});

beforeEach(() => {
  (globalThis as { __macrotideRateBuckets?: Map<string, unknown> }).__macrotideRateBuckets?.clear();
  userA = seedUser("Alice");
  userB = seedUser("Bob");
  grant(userA, CLIENT_ID, ["offline_access", MCP_READ_SCOPE]);
  grant(userB, CLIENT_ID, ["offline_access", MCP_READ_SCOPE]);
});

describe("MCP endpoint: who may call it", () => {
  it("answers 401 with the resource metadata pointer when no token is sent", async () => {
    const res = await POST(mcpRequest());
    expect(res.status).toBe(401);
    const challenge = res.headers.get("www-authenticate") ?? "";
    expect(challenge).toMatch(/^Bearer /);
    expect(challenge).toContain("resource_metadata=");
  });

  it("ignores the browser session cookie", async () => {
    const res = await POST(mcpRequest({ cookie: "better-auth.session_token=anything" }));
    expect(res.status).toBe(401);
  });

  it("rejects a garbage bearer token", async () => {
    const res = await POST(mcpRequest({ authorization: "Bearer not-a-token" }));
    expect(res.status).toBe(401);
  });

  it("rejects a token issued for another resource", async () => {
    const token = await accessToken(userA, { aud: "https://elsewhere.example/mcp" });
    const res = await POST(mcpRequest({ authorization: `Bearer ${token}` }));
    expect(res.status).toBe(401);
  });

  it("rejects an expired token", async () => {
    const token = await accessToken(userA, { expSeconds: -60 });
    const res = await POST(mcpRequest({ authorization: `Bearer ${token}` }));
    expect(res.status).toBe(401);
  });

  it("answers 403 insufficient_scope for a token without the read scope", async () => {
    const token = await accessToken(userA, { scope: "offline_access" });
    const res = await POST(mcpRequest({ authorization: `Bearer ${token}` }));
    expect(res.status).toBe(403);
    expect(res.headers.get("www-authenticate")).toContain("insufficient_scope");
  });

  it("rejects a valid token once the user revokes the grant", async () => {
    const token = await accessToken(userA);
    expect((await POST(mcpRequest({ authorization: `Bearer ${token}` }))).status).toBe(200);
    expect(revokeConnectedApp(userA, CLIENT_ID)).toBe(true);
    const res = await POST(mcpRequest({ authorization: `Bearer ${token}` }));
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain("invalid_token");
  });

  it("rejects a token for a client the user never granted", async () => {
    const token = await accessToken(userA, { clientId: OTHER_CLIENT_ID });
    const res = await POST(mcpRequest({ authorization: `Bearer ${token}` }));
    expect(res.status).toBe(401);
  });

  it("rejects a token whose user no longer exists", async () => {
    const ghost = `user-ghost-${randomUUID()}`;
    const token = await accessToken(ghost);
    const res = await POST(mcpRequest({ authorization: `Bearer ${token}` }));
    expect(res.status).toBe(401);
  });

  it("does not let a token carry more than the grant allows", async () => {
    const carol = seedUser("Carol");
    grant(carol, CLIENT_ID, ["offline_access"]);
    const token = await accessToken(carol);
    const res = await POST(mcpRequest({ authorization: `Bearer ${token}` }));
    expect(res.status).toBe(403);
  });

  it("accepts a live API key and rejects it after revocation", async () => {
    const { key, summary } = createAppKey({ userId: userA, name: "Server agent" });
    expect((await POST(mcpRequest({ authorization: `Bearer ${key}` }))).status).toBe(200);
    expect(revokeAppKey(userA, summary.id)).toBe(true);
    expect((await POST(mcpRequest({ authorization: `Bearer ${key}` }))).status).toBe(401);
  });

  it("rejects an expired API key and an unknown one", async () => {
    const { key } = createAppKey({
      userId: userA,
      name: "Short-lived",
      expiresAt: new Date(Date.now() - 1000),
    });
    expect((await POST(mcpRequest({ authorization: `Bearer ${key}` }))).status).toBe(401);
    expect((await POST(mcpRequest({ authorization: "Bearer mtk_unknown" }))).status).toBe(401);
  });

  it("limits an address's failed credentials without refusing a valid one there", async () => {
    const bad = { authorization: "Bearer mtk_wrong", "x-real-ip": "203.0.113.7" };
    for (let i = 0; i < 30; i++) expect((await POST(mcpRequest(bad))).status).toBe(401);
    const refused = await POST(mcpRequest(bad));
    expect(refused.status).toBe(429);
    expect(refused.headers.get("retry-after")).toBe("60");
    // Hosted apps serve many users from one address, so a valid credential still works.
    const { key } = createAppKey({ userId: userB, name: "Same address" });
    const good = { authorization: `Bearer ${key}`, "x-real-ip": "203.0.113.7" };
    expect((await POST(mcpRequest(good))).status).toBe(200);
    // So does a bare request, the first step of connecting.
    expect((await POST(mcpRequest({ "x-real-ip": "203.0.113.7" }))).status).toBe(401);
  });

  it("counts every call in a batch, and refuses a huge body", async () => {
    const { key } = createAppKey({ userId: userB, name: "Batcher" });
    const send = (body: string) =>
      POST(
        new Request(mcpResource(), {
          method: "POST",
          headers: {
            authorization: `Bearer ${key}`,
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
          },
          body,
        }),
      );
    const call = { jsonrpc: "2.0", method: "tools/list", params: {} };
    const batch = JSON.stringify(Array.from({ length: 121 }, (_, id) => ({ ...call, id })));
    expect((await send(batch)).status).toBe(429);
    expect((await send(`"${"x".repeat(3 * 1024 * 1024)}"`)).status).toBe(413);
  });

  it("does not let one user revoke another user's key", async () => {
    const { key, summary } = createAppKey({ userId: userA, name: "Mine" });
    expect(revokeAppKey(userB, summary.id)).toBe(false);
    expect((await POST(mcpRequest({ authorization: `Bearer ${key}` }))).status).toBe(200);
  });
});

describe.each<Era>(["legacy", "modern"])("MCP endpoint over the %s protocol", (era) => {
  it("lists only read tools, each marked read-only", async () => {
    const client = await connect(await accessToken(userA), era);
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name).sort();
    expect(names).toEqual([
      "check_account",
      "compare_funds",
      "find_cheaper_alternatives",
      "find_funds",
      "find_us_securities",
      "read_journal",
      "read_missing_dividends",
      "read_performance",
      "read_plan",
      "read_portfolio",
      "read_target_models",
      "read_transactions",
    ]);
    for (const t of tools) expect(t.annotations?.readOnlyHint).toBe(true);
    await client.close();
  });

  it("a token for user A reads only A's journal, plan and portfolios", async () => {
    const client = await connect(await accessToken(userA), era);

    const journal = textOf(await client.callTool({ name: "read_journal", arguments: {} }));
    expect(journal).toContain("Alice secret note");
    expect(journal).not.toContain("Bob");

    const plan = textOf(await client.callTool({ name: "read_plan", arguments: {} }));
    expect(plan).toContain("Alice plan line");
    expect(plan).not.toContain("Bob");

    const portfolio = textOf(
      await client.callTool({
        name: "read_portfolio",
        arguments: { portfolio: "no-such-portfolio", detail: "full" },
      }),
    );
    expect(portfolio).toContain("Alice-Portfolio");
    expect(portfolio).not.toContain("Bob-Portfolio");
    await client.close();
  });

  it("an API key for user B reads only B's data", async () => {
    const { key } = createAppKey({ userId: userB, name: "Bob's agent" });
    const client = await connect(key, era);
    const journal = textOf(await client.callTool({ name: "read_journal", arguments: {} }));
    expect(journal).toContain("Bob secret note");
    expect(journal).not.toContain("Alice");
    await client.close();
  });
});

describe("MCP tool results", () => {
  it("pages the journal with a cursor and says how many entries exist", async () => {
    runWithDbContext(ownerCtx(userA), () => {
      for (let i = 0; i < 4; i++) {
        createJournalEntry({
          kind: "decision",
          title: `Decision ${i}`,
          body: "body",
          source: "test",
          pinned: false,
        });
      }
    });
    const client = await connect(await accessToken(userA));
    const first = await client.callTool({
      name: "read_journal",
      arguments: { limit: 2, detail: "full" },
    });
    const page1 = first.structuredContent as {
      total: number;
      entries: unknown[];
      nextCursor: string | null;
    };
    expect(page1.total).toBe(5);
    expect(page1.entries).toHaveLength(2);
    expect(page1.nextCursor).toBeTruthy();

    const second = await client.callTool({
      name: "read_journal",
      arguments: { limit: 2, cursor: page1.nextCursor, detail: "full" },
    });
    const page2 = second.structuredContent as { entries: unknown[]; offset: number };
    expect(page2.offset).toBe(2);
    expect(page2.entries).toHaveLength(2);

    const summary = textOf(
      await client.callTool({ name: "read_journal", arguments: { limit: 2 } }),
    );
    expect(summary).toContain("Showing entries 1-2 of 5");
    expect(summary).toContain("Next: read_journal with cursor=");
    await client.close();
  });

  it("runs every search and read tool without a server error", async () => {
    const client = await connect(await accessToken(userA));
    const calls: [string, Record<string, unknown>][] = [
      ["find_funds", { query: "gold" }],
      ["compare_funds", { codes: ["EXAMPLE-FUND-A"] }],
      ["find_cheaper_alternatives", { fundAbbr: "EXAMPLE-FUND-A" }],
      ["find_us_securities", { query: "example" }],
      ["read_performance", { range: "1y" }],
      ["read_portfolio", { detail: "full" }],
    ];
    for (const [name, args] of calls) {
      const res = await client.callTool({ name, arguments: args });
      expect(textOf(res).length, name).toBeGreaterThan(0);
    }
    await client.close();
  });

  it("answers a bad cursor with an error the agent can act on", async () => {
    const client = await connect(await accessToken(userA));
    const res = await client.callTool({ name: "read_journal", arguments: { cursor: "bogus" } });
    expect(res.isError).toBe(true);
    expect(textOf(res)).toContain("nextCursor");
    await client.close();
  });
});
