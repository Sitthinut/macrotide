// The consent screen's "Also let it add" and "Also let it edit and delete" start as
// this user last left them for this app, and unticked for anyone or anything new.
import { randomUUID } from "node:crypto";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ user: { id: "", name: "A" } }));
vi.mock("@/lib/auth/session", () => ({ getSessionUser: async () => state.user }));

import ConsentClient from "@/app/(auth)/oauth/consent/ConsentClient";
import ConsentPage from "@/app/(auth)/oauth/consent/page";
import { appDb } from "@/lib/db/client";
import { oauthClient, oauthConsent, user } from "@/lib/db/schema";
import { MCP_EDIT_SCOPE, MCP_READ_SCOPE, MCP_WRITE_SCOPE } from "@/lib/mcp/scopes";

const now = new Date();
const ALL = [MCP_READ_SCOPE, MCP_WRITE_SCOPE, MCP_EDIT_SCOPE];

function newUser(): string {
  const id = randomUUID();
  appDb
    .insert(user)
    .values({ id, name: "A", email: `${id}@example.com`, createdAt: now, updatedAt: now })
    .run();
  return id;
}
function newApp(): string {
  const clientId = `https://${randomUUID()}.example/app.json`;
  appDb
    .insert(oauthClient)
    .values({
      id: randomUUID(),
      clientId,
      name: "App",
      redirectUris: "[]",
      createdAt: now,
      updatedAt: now,
    })
    .run();
  return clientId;
}
function approve(userId: string, clientId: string, scopes: string[]) {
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

/** Whether each box on the screen starts ticked, in order. */
async function ticks(clientId: string, asks = ALL): Promise<boolean[]> {
  const page = await ConsentPage({
    searchParams: Promise.resolve({ client_id: clientId, scope: asks.join(" ") }),
  });
  expect(page.type).toBe(ConsentClient);
  const html = renderToStaticMarkup(createElement(ConsentClient, page.props));
  return (html.match(/<input[^>]*type="checkbox"[^>]*>/g) ?? []).map((box) =>
    box.includes('checked=""'),
  );
}

let me = "";
beforeEach(() => {
  me = newUser();
  state.user = { id: me, name: "A" };
});

it("starts unticked for a first connection, whatever other people or apps have", async () => {
  const app = newApp();
  approve(newUser(), app, ALL);
  approve(me, newApp(), ALL);
  expect(await ticks(app)).toEqual([false, false]);
});

it("starts as this user left it for this app", async () => {
  for (const [scopes, expected] of [
    [ALL, [true, true]],
    [
      [MCP_READ_SCOPE, MCP_WRITE_SCOPE],
      [true, false],
    ],
    [[MCP_READ_SCOPE], [false, false]],
    // Editing counts only together with adding.
    [
      [MCP_READ_SCOPE, MCP_EDIT_SCOPE],
      [false, false],
    ],
  ] as const) {
    const app = newApp();
    approve(me, app, [...scopes]);
    expect(await ticks(app), scopes.join()).toEqual(expected);
  }
});

it("offers only what the app asks for", async () => {
  const app = newApp();
  approve(me, app, ALL);
  expect(await ticks(app, [MCP_READ_SCOPE, MCP_WRITE_SCOPE])).toEqual([true]);
  expect(await ticks(app, [MCP_READ_SCOPE])).toEqual([]);
});
