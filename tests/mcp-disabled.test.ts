// A self-hosted instance on a plain-HTTP LAN address can't serve MCP (its OAuth
// requires HTTPS). The app must still start, with connected apps turned off,
// instead of the auth plugins throwing at import and failing every route.
import { afterEach, describe, expect, it, vi } from "vitest";
import { mcpResourceProblem } from "@/lib/auth/base-url";

describe("mcpResourceProblem", () => {
  it.each([
    "https://macrotide.example/mcp",
    "http://localhost:3000/mcp",
    "http://127.0.0.1:3000/mcp",
    "http://[::1]:3000/mcp",
    "http://127.1.2.3:3000/mcp",
  ])("accepts %s", (url) => {
    expect(mcpResourceProblem(url)).toBeNull();
  });

  it.each([
    ["http://192.168.1.10:3000/mcp", /HTTPS/],
    ["http://macrotide.lan/mcp", /HTTPS/],
    ["http://127.example.com/mcp", /HTTPS/],
    ["https://user:pw@macrotide.example/mcp", /credentials/],
    ["https://macrotide.example/mcp?x=1", /query/],
    ["not a url", /absolute/],
  ])("refuses %s", (url, reason) => {
    expect(mcpResourceProblem(url)).toMatch(reason);
  });
});

describe("with a plain-HTTP LAN address", () => {
  const original = process.env.PUBLIC_APP_URL;
  afterEach(() => {
    if (original === undefined) delete process.env.PUBLIC_APP_URL;
    else process.env.PUBLIC_APP_URL = original;
    vi.resetModules();
  });

  it("loads auth without the MCP plugins and answers /mcp with 404", async () => {
    process.env.PUBLIC_APP_URL = "http://192.168.1.10:3000";
    vi.resetModules();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { auth } = await import("@/lib/auth");
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("Connected apps (MCP) are off"));
    warn.mockRestore();

    const metadata = await auth.handler(
      new Request("http://192.168.1.10:3000/api/auth/.well-known/oauth-authorization-server"),
    );
    expect(metadata.status).toBe(404);

    // The app's own metadata routes (root and path-inserted forms) say the same.
    const { GET: rootMetadata } = await import(
      "@/app/.well-known/oauth-authorization-server/route"
    );
    const { GET: issuerMetadata } = await import(
      "@/app/.well-known/oauth-authorization-server/api/auth/route"
    );
    for (const get of [rootMetadata, issuerMetadata]) {
      const res = await get(
        new Request("http://192.168.1.10:3000/.well-known/oauth-authorization-server"),
      );
      expect(res.status).toBe(404);
    }

    const { POST } = await import("@/app/mcp/route");
    const res = await POST(
      new Request("http://192.168.1.10:3000/mcp", {
        method: "POST",
        headers: { authorization: "Bearer mtk_x", "content-type": "application/json" },
        body: "{}",
      }),
    );
    expect(res.status).toBe(404);
  });
});
