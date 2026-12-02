import { type NextRequest, NextResponse } from "next/server";
import { bodyProblem } from "@/lib/api/body-limit";
import { isForeignWrite } from "@/lib/api/same-origin";

// A change to someone's data has to come from this app's own pages. The session
// cookie already stays home on requests from other sites (SameSite=Lax), but a
// page on a sibling subdomain counts as the same site, so the browser's Origin
// header is checked too. Notes, plans and lists also get a size cap here, so no
// route has to bound every text field it stores.
export function proxy(req: NextRequest): NextResponse {
  if (isForeignWrite(req)) return NextResponse.json({ error: "cross_origin" }, { status: 403 });
  const problem = bodyProblem(req);
  if (problem) return NextResponse.json({ error: problem.error }, { status: problem.status });
  return NextResponse.next();
}

// Next keeps a copy of the body of every request that passes here, so the routes
// that take large ones stay out of it and make both checks themselves.
export const config = {
  matcher: "/api/((?!chat$|import/image$|import/broker/ingest$).*)",
};
