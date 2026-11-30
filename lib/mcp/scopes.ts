// Scopes an MCP client can be granted, shared by the auth server config, the
// MCP route and the consent screen. Pure (no server-only) so the consent page
// can render the same labels the server enforces.

/** Read the user's portfolio, performance, plan and journal, and search funds. */
export const MCP_READ_SCOPE = "macrotide:read";

/** Scopes macrotide's authorization server advertises and clients may request. */
export const MCP_SCOPES = ["offline_access", MCP_READ_SCOPE] as const;

/** Plain-language description of each scope for the consent screen and Settings. */
export const SCOPE_LABELS: Record<string, string> = {
  [MCP_READ_SCOPE]: "Read your portfolios, performance, plan and journal, and search funds",
  offline_access: "Stay connected without asking you to sign in again",
};

/** Path of the MCP endpoint, relative to the app's public URL. */
export const MCP_PATH = "/api/mcp";
