import { handleMcpRequest } from "@/lib/mcp/handler";

// MCP endpoint for a user's own agents. Authenticated by an OAuth access token
// or an app key (see lib/mcp/handler.ts); never by the session cookie. Only POST
// is exported, so GET and DELETE (2025 session operations) answer 405.
export const dynamic = "force-dynamic";

export async function POST(req: Request): Promise<Response> {
  return handleMcpRequest(req);
}
