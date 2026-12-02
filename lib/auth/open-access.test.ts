import { afterEach, describe, expect, it, vi } from "vitest";
import { openAccessProblem } from "./open-access";

afterEach(() => vi.unstubAllEnvs());

describe("openAccessProblem()", () => {
  it("stops a public instance from starting without sign-in", () => {
    vi.stubEnv("AUTH_DISABLED", "1");
    vi.stubEnv("PUBLIC_APP_URL", "https://app.example.com");
    expect(openAccessProblem()).toContain("AUTH_DISABLED");
  });

  it("allows it on the owner's own machine or network, and with sign-in on", () => {
    vi.stubEnv("AUTH_DISABLED", "1");
    for (const url of ["http://localhost:3000", "http://192.168.1.5:3000"]) {
      vi.stubEnv("PUBLIC_APP_URL", url);
      expect(openAccessProblem(), url).toBeNull();
    }
    vi.stubEnv("AUTH_DISABLED", "");
    vi.stubEnv("PUBLIC_APP_URL", "https://app.example.com");
    expect(openAccessProblem()).toBeNull();
  });
});
