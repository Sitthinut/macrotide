import { afterEach, describe, expect, it, vi } from "vitest";
import { openAccessProblem } from "./open-access";

afterEach(() => vi.unstubAllEnvs());

describe("openAccessProblem()", () => {
  it("stops a public instance from starting without sign-in", () => {
    vi.stubEnv("AUTH_DISABLED", "1");
    for (const url of [
      "https://app.example.com",
      "http://app.example.com",
      "http://203.0.113.7:3000",
      "http://172.32.0.1",
      "http://[2001:db8::1]:3000",
      "http://localhost.example.com",
      "http://127.0.0.1.example.com",
      "http://10.0.0.1.example.com",
      "https://my-machine.example.ts.net",
    ]) {
      vi.stubEnv("PUBLIC_APP_URL", url);
      expect(openAccessProblem(), url).toContain("AUTH_DISABLED");
    }
  });

  it("allows it on the owner's own machine or network, and with sign-in on", () => {
    vi.stubEnv("AUTH_DISABLED", "1");
    for (const url of [
      "http://localhost:3000",
      "https://localhost",
      "http://127.0.0.1:3000",
      "http://[::1]:3000",
      "http://192.168.1.5:3000",
      "http://10.1.2.3",
      "http://172.16.0.4",
      "http://100.100.1.2:3000",
      "http://[fd12:3456::1]:3000",
      "http://home-server:3000",
      "http://home-server.local:3000",
    ]) {
      vi.stubEnv("PUBLIC_APP_URL", url);
      expect(openAccessProblem(), url).toBeNull();
    }
    vi.stubEnv("AUTH_DISABLED", "");
    vi.stubEnv("PUBLIC_APP_URL", "https://app.example.com");
    expect(openAccessProblem()).toBeNull();
  });
});
