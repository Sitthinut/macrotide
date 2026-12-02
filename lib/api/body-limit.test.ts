import { describe, expect, it } from "vitest";
import { bodyProblem, MAX_BODY_BYTES } from "./body-limit";

const req = (method: string, path: string, headers: Record<string, string> = {}) => ({
  method,
  url: `http://localhost${path}`,
  headers: new Headers(headers),
});

describe("bodyProblem()", () => {
  it("refuses a body past the cap", () => {
    const big = { "content-length": String(MAX_BODY_BYTES + 1) };
    expect(bodyProblem(req("PUT", "/api/plan", big))?.status).toBe(413);
    expect(bodyProblem(req("POST", "/api/journal", { "content-length": "x" }))?.status).toBe(413);
  });

  it("passes ordinary writes, bodyless ones and reads", () => {
    expect(bodyProblem(req("POST", "/api/journal", { "content-length": "2000" }))).toBeNull();
    expect(bodyProblem(req("DELETE", "/api/journal/1"))).toBeNull();
    expect(bodyProblem(req("POST", "/api/demo", { "transfer-encoding": "chunked" }))).toBeNull();
    expect(bodyProblem(req("GET", "/api/plan"))).toBeNull();
  });
});
