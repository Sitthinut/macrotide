import { oauthProviderAuthServerMetadata } from "@better-auth/oauth-provider";
import { NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import { mcpEnabled } from "@/lib/auth/base-url";

// RFC 8414 authorization-server metadata. The issuer is `<origin>/api/auth`, so
// clients look for the path-inserted form; the root form is served too for
// clients that only try the origin. When connected apps are off there is no
// authorization server to describe.
export const dynamic = "force-dynamic";

const metadata = oauthProviderAuthServerMetadata(auth);

export async function GET(request: Request) {
  if (!mcpEnabled()) return NextResponse.json({ error: "mcp_unavailable" }, { status: 404 });
  return metadata(request);
}
