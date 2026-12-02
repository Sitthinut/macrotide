import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { config } from "@/proxy";
import { isForeignWrite } from "./same-origin";

const req = (method: string, path: string, headers: Record<string, string> = {}) => ({
  method,
  url: `http://127.0.0.1:3000${path}`,
  headers: new Headers({ host: "app.example.com", ...headers }),
});

afterEach(() => vi.unstubAllEnvs());

describe("isForeignWrite()", () => {
  it("refuses a write from another origin, a sibling subdomain included", () => {
    for (const origin of ["https://evil.example", "https://other.example.com", "null"]) {
      expect(isForeignWrite(req("POST", "/api/plan", { origin })), origin).toBe(true);
    }
  });

  it("lets the app's own pages write, on the host asked for or the public one", () => {
    expect(isForeignWrite(req("DELETE", "/api/plan", { origin: "https://app.example.com" }))).toBe(
      false,
    );
    vi.stubEnv("PUBLIC_APP_URL", "https://public.example.com");
    expect(isForeignWrite(req("POST", "/api/plan", { origin: "https://public.example.com" }))).toBe(
      false,
    );
  });

  it("leaves reads, clients without an Origin, and the auth server alone", () => {
    const origin = "https://broker.example";
    expect(isForeignWrite(req("GET", "/api/plan", { origin }))).toBe(false);
    expect(isForeignWrite(req("POST", "/api/plan"))).toBe(false);
    expect(isForeignWrite(req("POST", "/api/auth/oauth2/token", { origin }))).toBe(false);
    expect(isForeignWrite(req("POST", "/api/import/broker/ingest", { origin }))).toBe(true);
  });
});

describe("which requests the proxy sees", () => {
  it("is every API route but the ones that take large bodies", () => {
    const seen = new RegExp(`^${config.matcher}$`);
    for (const path of [
      "/api/plan",
      "/api/chat/threads",
      "/api/import/broker/token",
      "/api/chatty",
    ]) {
      expect(seen.test(path), path).toBe(true);
    }
    for (const path of ["/api/chat", "/api/import/image", "/api/import/broker/ingest", "/login"]) {
      expect(seen.test(path), path).toBe(false);
    }
  });

  it("leaves those routes making the origin check themselves", () => {
    for (const path of ["chat", "import/image", "import/broker/ingest"]) {
      expect(readFileSync(`app/api/${path}/route.ts`, "utf8"), path).toContain(
        "foreignWriteRefusal(req)",
      );
    }
  });
});
