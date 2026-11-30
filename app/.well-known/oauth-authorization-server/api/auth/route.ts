import { GET as rootGET } from "../../route";

// Path-inserted form of the authorization-server metadata (RFC 8414 §3.1) for
// the `/api/auth` issuer. Same document as the root form.
export const dynamic = "force-dynamic";

export const GET = rootGET;
