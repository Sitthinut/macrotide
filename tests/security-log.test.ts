// The lines an operator's log collector relies on: one per request, one per
// security event, with who and from where, and never a credential.

import { createServer, request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { isLogged, loggedPath, startAccessLog } from "@/lib/access-log";
import { rateLimit } from "@/lib/api/rate-limit";
import { noteRequestUser, requestInfo } from "@/lib/request-info";
import { writeSecurityLine } from "@/lib/security-line";

const lines: Record<string, unknown>[] = [];
let server: Server;

beforeAll(async () => {
  startAccessLog((l) => lines.push(JSON.parse(l)));
  startAccessLog(() => {
    throw new Error("a second start must not log twice");
  });
  server = createServer(async (req, res) => {
    await new Promise((r) => setTimeout(r, 1));
    if (req.url?.startsWith("/me")) noteRequestUser("user-1");
    res.statusCode = req.url?.startsWith("/missing") ? 404 : 200;
    res.end("ok");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
});
afterAll(() => server.close());
beforeEach(() => {
  lines.length = 0;
});
afterEach(() => vi.restoreAllMocks());

function get(path: string, headers: Record<string, string> = {}): Promise<void> {
  return new Promise((resolve, reject) => {
    const { port } = server.address() as AddressInfo;
    request({ port, path, headers }, (res) => {
      res.resume();
      res.on("end", () => setTimeout(resolve, 5));
    })
      .on("error", reject)
      .end();
  });
}

describe("access log", () => {
  it("says who, what, how it ended and from where, without the query", async () => {
    await get("/me/data?code=SECRET&q=private", {
      "cf-connecting-ip": "203.0.113.9",
      "cf-ipcountry": "TH",
      "user-agent": "Test/1",
      cookie: "session=SECRET",
      authorization: "Bearer SECRET",
    });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      log: "access",
      method: "GET",
      path: "/me/data",
      status: 200,
      user: "user-1",
      ip: "203.0.113.9",
      country: "TH",
      ua: "Test/1",
    });
    expect(JSON.stringify(lines)).not.toContain("SECRET");
  });

  it("keeps two requests at once apart", async () => {
    await Promise.all([
      get("/me", { "cf-connecting-ip": "203.0.113.1" }),
      get("/missing", { "cf-connecting-ip": "203.0.113.2" }),
    ]);
    const by = Object.fromEntries(lines.map((l) => [l.ip, l]));
    expect(by["203.0.113.1"]).toMatchObject({ user: "user-1", status: 200 });
    expect(by["203.0.113.2"]).toMatchObject({ status: 404 });
    expect(by["203.0.113.2"].user).toBeUndefined();
  });

  it("leaves out the import token in an install link", () => {
    expect(loggedPath("/api/import/broker/userscript/abc123/macrotide-connector.user.js")).toBe(
      "/api/import/broker/userscript/[token]/macrotide-connector.user.js",
    );
  });

  it("skips build files and the container's own health check", () => {
    const visitor = { ip: "203.0.113.9", country: "", userAgent: "x", userId: null };
    expect(isLogged("/_next/static/chunks/a.js", visitor)).toBe(false);
    expect(isLogged("/login", { ...visitor, ip: "", userAgent: "node" })).toBe(false);
    expect(isLogged("/login", visitor)).toBe(true);
  });
});

describe("security log", () => {
  it("carries the visitor's address from the request it happened in", () => {
    const out = vi.spyOn(console, "log").mockImplementation(() => {});
    requestInfo.run({ ip: "203.0.113.9", country: "TH", userAgent: "x", userId: null }, () =>
      writeSecurityLine({ event: "sign_in", outcome: "failed", detail: "passkey" }),
    );
    expect(JSON.parse(out.mock.calls[0][0])).toMatchObject({
      log: "security",
      event: "sign_in",
      outcome: "failed",
      ip: "203.0.113.9",
      country: "TH",
    });
  });

  it("logs a limit once per window, not once per refused request", () => {
    const out = vi.spyOn(console, "log").mockImplementation(() => {});
    const cfg = { scope: "log-test", limit: 2, windowMs: 60_000 };
    for (let i = 0; i < 50; i++) rateLimit("k", cfg);
    expect(out).toHaveBeenCalledTimes(1);
    expect(JSON.parse(out.mock.calls[0][0])).toMatchObject({
      event: "rate_limited",
      detail: "log-test",
    });
  });
});
