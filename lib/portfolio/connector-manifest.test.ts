import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseConnectorManifest } from "./connector-manifest";

const good = {
  id: "acme",
  displayName: "Acme Securities",
  host: "trade.acme.example",
  planPath: "/api/portfolios",
  historyPath: "/api/orders/history?sort=d",
  sourceTag: "acme",
};

function problems(over: Record<string, unknown>) {
  const r = parseConnectorManifest({ ...good, ...over });
  return "problems" in r ? r.problems : [];
}

describe("parseConnectorManifest", () => {
  it("accepts the published example and keeps its shape", () => {
    const raw = JSON.parse(readFileSync(".connectors/example.json", "utf8"));
    const r = parseConnectorManifest(raw);
    expect(r).toMatchObject({ connector: { id: "example-broker", shape: raw.shape } });
  });

  it("accepts a manifest with only the required fields", () => {
    const { host, planPath, historyPath } = good;
    expect(parseConnectorManifest({ host, planPath, historyPath })).toMatchObject({
      connector: { id: "broker", sourceTag: "broker", displayName: "your broker", host },
    });
  });

  it.each([
    "",
    "*",
    "*.acme.example",
    "acme.example/evil",
    "acme.example:8443",
    "https://acme.example",
    "acme.example\n// @match https://*/*",
    "localhost",
    "127.0.0.1",
  ])("refuses the host %j", (host) => {
    expect(problems({ host })).toEqual(["host"]);
  });

  it.each([
    "",
    "api/orders",
    "//evil.example/x",
    "https://evil.example/x",
    "/a b",
    '/a"b',
    "/a\\b",
  ])("refuses the path %j", (path) => {
    expect(problems({ planPath: path, historyPath: path })).toEqual(["planPath", "historyPath"]);
  });

  it.each([
    "javascript:alert(1)",
    "http://acme.example/",
    "https://u:p@acme.example/",
    "https:acme.example",
    "https:\\\\acme.example/x",
    "orders",
  ])("refuses the link %j", (url) => {
    expect(problems({ openUrl: url, loginUrl: url })).toEqual(["openUrl", "loginUrl"]);
  });

  it("checks the data API's address, and allows none", () => {
    const shape = (apiBase: unknown) => ({ shape: { transport: { apiBase } } });
    expect(problems(shape("https://api.acme.example"))).toEqual([]);
    expect(problems(shape(""))).toEqual([]);
    expect(problems(shape("http://api.acme.example"))).toEqual(["shape.transport.apiBase"]);
    expect(problems(shape(["https://api.acme.example"]))).toEqual(["shape.transport.apiBase"]);
  });

  it("refuses line breaks in names, and anything that isn't an object", () => {
    expect(problems({ displayName: "Acme\nBank", sourceTag: "a\u0000b" })).toEqual([
      "sourceTag",
      "displayName",
    ]);
    for (const raw of [null, "x", [], 3]) {
      expect(parseConnectorManifest(raw)).toEqual({ problems: ["manifest"] });
    }
  });
});
