// The OAuth token endpoint is rate limited per grant (hosted clients refresh
// many users' tokens from shared addresses), under a per-IP limit so one
// address can't spend the process-wide budget. Only the route's own limiter is
// asserted (`rate_limited`); better-auth may refuse these fake grants for other
// reasons, which is fine.
import { beforeEach, describe, expect, it } from "vitest";
import { POST } from "@/app/api/auth/[...all]/route";

const tokenRequest = (refreshToken: string, ip: string) =>
  new Request("http://localhost:3000/api/auth/oauth2/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", "x-real-ip": ip },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: refreshToken,
      client_id: "https://client.example/m.json",
    }),
  });

/** True when the route's own limiter refused the call. */
async function limited(res: Response): Promise<boolean> {
  if (res.status !== 429) return false;
  const body = (await res.json().catch(() => ({}))) as { error?: string };
  return body.error === "rate_limited";
}

beforeEach(() => {
  (globalThis as { __macrotideRateBuckets?: Map<string, unknown> }).__macrotideRateBuckets?.clear();
});

describe("token endpoint rate limit", () => {
  it("limits each grant separately, not each IP at the sign-in rate", async () => {
    const results: boolean[] = [];
    for (let i = 0; i < 21; i++)
      results.push(await limited(await POST(tokenRequest("grant-a", "198.51.100.1"))));
    expect(results.slice(0, 20)).not.toContain(true);
    expect(results[20]).toBe(true);
    // Another grant from the same shared address still goes through.
    expect(await limited(await POST(tokenRequest("grant-b", "198.51.100.1")))).toBe(false);
  });

  it("caps one IP below the process-wide ceiling", async () => {
    let last = false;
    for (let i = 0; i < 301; i++)
      last = await limited(await POST(tokenRequest(`g-${i}`, "198.51.100.2")));
    expect(last).toBe(true);
    // A different address isn't locked out.
    expect(await limited(await POST(tokenRequest("g-other", "198.51.100.3")))).toBe(false);
  });
});
