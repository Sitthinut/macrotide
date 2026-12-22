// Scopes an MCP client can be granted, shared by the auth server config, the
// MCP route and the consent screen. Pure (no server-only) so the consent page
// can render the same labels the server enforces.

/** Read the user's portfolio, performance, plan and journal, and search funds. */
export const MCP_READ_SCOPE = "macrotide:read";

/** Add journal entries, add to the plan and record transactions; each change can be undone. */
export const MCP_WRITE_SCOPE = "macrotide:write";

/**
 * Edit and delete the user's existing journal entries, plan and transactions,
 * including ones they entered themselves, and set their targets and which money
 * counts toward them and the return; each change can be undone. Only counts
 * together with `macrotide:write`. A separate scope so connections and keys
 * granted before edit and delete existed never gain them unasked.
 */
export const MCP_EDIT_SCOPE = "macrotide:edit";

/** Scopes macrotide's authorization server advertises and clients may request. */
export const MCP_SCOPES = [
  "offline_access",
  MCP_READ_SCOPE,
  MCP_WRITE_SCOPE,
  MCP_EDIT_SCOPE,
] as const;

/** What a connection may do, from its granted scopes. */
export type McpAccess = "read" | "add" | "edit";

export function accessOf(scopes: Iterable<string>): McpAccess {
  const set = new Set(scopes);
  if (!set.has(MCP_WRITE_SCOPE)) return "read";
  return set.has(MCP_EDIT_SCOPE) ? "edit" : "add";
}

/** The scopes for an access level, as API keys store them. */
export function scopesFor(access: McpAccess): string[] {
  if (access === "edit") return [MCP_READ_SCOPE, MCP_WRITE_SCOPE, MCP_EDIT_SCOPE];
  if (access === "add") return [MCP_READ_SCOPE, MCP_WRITE_SCOPE];
  return [MCP_READ_SCOPE];
}

/** Plain-language description of each scope for the consent screen and Settings. */
export const SCOPE_LABELS: Record<string, string> = {
  [MCP_READ_SCOPE]: "Read your portfolios, plan, journal and fund data",
  [MCP_WRITE_SCOPE]: "Add journal entries, plan lines and transactions (each can be undone)",
  [MCP_EDIT_SCOPE]:
    "Edit and delete your journal entries, plan and transactions, including ones you entered, and set your targets and which money counts toward them and your return (each can be undone)",
  offline_access: "Stay connected until you disconnect it",
};

/** Path of the MCP endpoint, relative to the app's public URL. */
export const MCP_PATH = "/mcp";
