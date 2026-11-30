import { GET as rootGET } from "../../route";

// Path-inserted form of the protected-resource metadata (RFC 9728 §3.1) for the
// `/api/mcp` resource. Same document as the root form.
export const dynamic = "force-dynamic";

export const GET = rootGET;
