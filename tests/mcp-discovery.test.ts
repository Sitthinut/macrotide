// The discovery documents MCP clients read before signing in. Claude uses the
// Client ID Metadata Document flow only when the authorization server metadata
// advertises it AND allows public clients (`none`), and it requires the
// protected-resource `resource` to equal the endpoint URL exactly.
import { describe, expect, it } from "vitest";
import { GET as authServerPathInserted } from "@/app/.well-known/oauth-authorization-server/api/auth/route";
import { GET as authServerRoot } from "@/app/.well-known/oauth-authorization-server/route";
import { GET as resourcePathInserted } from "@/app/.well-known/oauth-protected-resource/api/mcp/route";
import { GET as resourceRoot } from "@/app/.well-known/oauth-protected-resource/route";
import { baseURL, mcpResource } from "@/lib/auth/base-url";
import { MCP_READ_SCOPE } from "@/lib/mcp/scopes";

const origin = baseURL();

describe("protected resource metadata", () => {
  it.each([
    ["root", resourceRoot, "/.well-known/oauth-protected-resource"],
    ["path-inserted", resourcePathInserted, "/.well-known/oauth-protected-resource/api/mcp"],
  ])("%s form names the MCP endpoint and macrotide's issuer", async (_label, GET, path) => {
    const res = await GET(new Request(`${origin}${path}`));
    expect(res.status).toBe(200);
    const doc = (await res.json()) as Record<string, unknown>;
    expect(doc.resource).toBe(mcpResource());
    expect((doc.authorization_servers as string[])[0]).toBe(`${origin}/api/auth`);
    expect(doc.scopes_supported).toContain(MCP_READ_SCOPE);
  });
});

describe("authorization server metadata", () => {
  it.each([
    ["root", authServerRoot, "/.well-known/oauth-authorization-server"],
    ["path-inserted", authServerPathInserted, "/.well-known/oauth-authorization-server/api/auth"],
  ])("%s form advertises CIMD, public clients and PKCE S256", async (_label, GET, path) => {
    const res = await GET(new Request(`${origin}${path}`));
    expect(res.status).toBe(200);
    const doc = (await res.json()) as Record<string, unknown>;
    expect(doc.issuer).toBe(`${origin}/api/auth`);
    expect(doc.client_id_metadata_document_supported).toBe(true);
    expect(doc.token_endpoint_auth_methods_supported).toContain("none");
    expect(doc.code_challenge_methods_supported).toEqual(["S256"]);
    expect(doc.scopes_supported).toContain(MCP_READ_SCOPE);
    expect(doc.scopes_supported).toContain("offline_access");
    expect(doc.scopes_supported).not.toContain("openid");
    // Open dynamic registration stays off.
    expect(doc.registration_endpoint).toBeUndefined();
  });
});
