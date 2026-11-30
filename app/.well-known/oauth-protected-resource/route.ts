import { auth } from "@/lib/auth";

// RFC 9728 protected-resource metadata for the MCP endpoint. better-auth's MCP
// plugin answers this path from inside its handler; Next only forwards
// /api/auth/* there, so the root well-known paths forward explicitly.
export const dynamic = "force-dynamic";

export async function GET(req: Request): Promise<Response> {
  return auth.handler(req);
}
