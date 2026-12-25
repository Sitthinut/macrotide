// Every way in takes its caller's turn: a page's requests, a broker sync's token and a
// connected app. Someone who has used up their share is told so on each, and on none of
// them is anyone else.

import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ userId: "" }));
vi.mock("@/lib/auth/require-user", () => ({ requireUser: async () => state.userId }));

import { withImportToken } from "@/lib/api/broker-token-auth";
import { withDb } from "@/lib/api/with-db";
import { BusyError, resetWorkForTests, takeTurn, USER_WORK_MS } from "@/lib/api/work-turns";
import { appDb, appSqlite, marketDb, marketSqlite } from "@/lib/db/client";
import { runWithDbContext } from "@/lib/db/context";
import { getOrCreateBrokerImportToken } from "@/lib/db/queries/broker-token";
import { user } from "@/lib/db/schema";
import { getCachedSeries } from "@/lib/market/cache";
import { USER_LOOKUPS } from "@/lib/market/lookup-limit";
import * as registry from "@/lib/market/registry";
import { serveForPrincipal } from "@/lib/mcp/handler";
import { MCP_READ_SCOPE } from "@/lib/mcp/scopes";

const ctxOf = (userId: string) => ({
  ...{ appDb, appSqlite, marketDb, marketSqlite },
  ...{ isDemo: false, sessionId: "owner", userId },
});
function someone(): string {
  const id = `user-${randomUUID()}`;
  appDb
    .insert(user)
    .values({
      ...{ id, name: "Someone", email: `${id}@example.invalid`, emailVerified: true },
      ...{ createdAt: new Date(), updatedAt: new Date() },
    })
    .run();
  return id;
}
/** Use up a caller's minute. */
async function useUp(userId: string): Promise<void> {
  const now = vi.spyOn(performance, "now");
  await takeTurn(ctxOf(userId));
  const start = now.mock.results.at(-1)?.value ?? 0;
  now.mockReturnValue(start + USER_WORK_MS + 1);
  await new Promise((r) => setImmediate(r));
  now.mockRestore();
}
const callTool = async (userId: string) => {
  const res = await serveForPrincipal(
    new Request("https://app.example/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        ...{ jsonrpc: "2.0", id: 1, method: "tools/call" },
        params: { name: "read_portfolio", arguments: {} },
      }),
    }),
    {
      ...{ userId, clientId: "key:test", clientLabel: "Test" },
      scopes: new Set([MCP_READ_SCOPE]),
    },
  );
  return res.text();
};

let busy: string;
let other: string;
beforeEach(async () => {
  resetWorkForTests();
  busy = someone();
  other = someone();
  await useUp(busy);
});

describe("someone who has used up their share", () => {
  it("waits on every page request, while others don't", async () => {
    state.userId = busy;
    const refused = (await withDb(() => Response.json({}))) as Response;
    expect(refused.status).toBe(429);
    expect(Number(refused.headers.get("retry-after"))).toBeGreaterThan(0);
    state.userId = other;
    expect(((await withDb(() => Response.json({}))) as Response).status).toBe(200);
  });

  it("waits with an import token too", async () => {
    const token = runWithDbContext(ctxOf(busy), () => getOrCreateBrokerImportToken()) as string;
    const res = await withImportToken(token, () => Response.json({}));
    expect(res.ok && (res.value as Response).status).toBe(429);
  });

  it("waits in a connected app, which is told why", async () => {
    const why = new BusyError(0).message;
    expect(await callTool(busy)).toContain(why);
    expect(await callTool(other)).not.toContain(why);
  });
});

describe("a price nobody has yet", () => {
  it("is fetched only while the caller has lookups left", async () => {
    const fetchSeries = vi.fn(async () => {
      throw new Error("no data");
    });
    vi.spyOn(registry, "resolveProviderChain").mockReturnValue([
      { id: "test", matches: () => true, fetchSeries },
    ] as never);
    await runWithDbContext(ctxOf(other), async () => {
      for (let i = 0; i < USER_LOOKUPS.limit + 5; i++)
        await getCachedSeries("market", `T${i}`, "1mo").catch(() => {});
    });
    expect(fetchSeries).toHaveBeenCalledTimes(USER_LOOKUPS.limit);
    vi.restoreAllMocks();
  });
});
