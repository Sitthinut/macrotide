import { describe, expect, it } from "vitest";
import {
  AUTHORIZE_PATH,
  isOAuthAuthorizeQuery,
  oauthContinueUrl,
  requiresFreshSignIn,
} from "./oauth-continue";

const signed =
  "response_type=code&client_id=https%3A%2F%2Fclient.example%2Fmeta.json" +
  "&redirect_uri=https%3A%2F%2Fclient.example%2Fcb&scope=offline_access+macrotide%3Aread" +
  "&state=abc&code_challenge=xyz&code_challenge_method=S256" +
  "&resource=https%3A%2F%2Fapp.example%2Fapi%2Fmcp" +
  "&exp=1&ba_iat=2&ba_param=client_id&ba_param=state&sig=s1g";

describe("oauthContinueUrl", () => {
  it("returns null for an ordinary login query", () => {
    expect(oauthContinueUrl(new URLSearchParams("passkey=prompt"))).toBeNull();
    expect(isOAuthAuthorizeQuery(new URLSearchParams("client_id=x"))).toBe(false);
  });

  it("rebuilds the authorize request without the signing fields", () => {
    const url = oauthContinueUrl(new URLSearchParams(signed));
    expect(url?.startsWith(`${AUTHORIZE_PATH}?`)).toBe(true);
    const params = new URLSearchParams(url?.split("?")[1]);
    for (const k of ["sig", "exp", "ba_iat", "ba_param"]) expect(params.has(k)).toBe(false);
    expect(params.get("client_id")).toBe("https://client.example/meta.json");
    expect(params.get("code_challenge")).toBe("xyz");
    expect(params.get("resource")).toBe("https://app.example/api/mcp");
    expect(params.get("state")).toBe("abc");
  });

  it("drops prompt=login and max_age so the resumed request doesn't loop", () => {
    const url = oauthContinueUrl(new URLSearchParams(`${signed}&prompt=login+consent&max_age=0`));
    const params = new URLSearchParams(url?.split("?")[1]);
    expect(params.get("prompt")).toBe("consent");
    expect(params.has("max_age")).toBe(false);
  });

  it("always targets a same-origin path", () => {
    const url = oauthContinueUrl(new URLSearchParams(signed));
    expect(url?.startsWith("/")).toBe(true);
    expect(url?.startsWith("//")).toBe(false);
  });
});

describe("requiresFreshSignIn", () => {
  it("is true for prompt=login and for any max_age", () => {
    expect(requiresFreshSignIn(new URLSearchParams(`${signed}&prompt=login`))).toBe(true);
    expect(requiresFreshSignIn(new URLSearchParams(`${signed}&prompt=consent+login`))).toBe(true);
    expect(requiresFreshSignIn(new URLSearchParams(`${signed}&max_age=3600`))).toBe(true);
  });

  it("is false otherwise", () => {
    expect(requiresFreshSignIn(new URLSearchParams(signed))).toBe(false);
    expect(requiresFreshSignIn(new URLSearchParams(`${signed}&prompt=consent`))).toBe(false);
  });
});
