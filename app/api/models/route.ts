import { randomUUID } from "node:crypto";
import { NextResponse } from "next/server";
import { withDb } from "@/lib/api/with-db";
import {
  createModelPortfolio,
  listModelPortfolios,
  modelCreateBody,
} from "@/lib/db/queries/models";

export async function GET() {
  return withDb(() => NextResponse.json(listModelPortfolios()));
}

export async function POST(req: Request) {
  let json: unknown;
  try {
    json = await req.json();
  } catch {
    return NextResponse.json({ error: "bad_request" }, { status: 400 });
  }
  const parsed = modelCreateBody.safeParse(json);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "validation_failed", issues: parsed.error.issues },
      { status: 400 },
    );
  }
  // A user-created model is always a private customization: the schema drops any
  // client `builtIn`, owner or id, the query stamps the owner, and the server
  // mints the id. The preset seeder creates built-ins directly, bypassing this route.
  const insert = { ...parsed.data, id: randomUUID(), builtIn: false };
  return withDb(() => NextResponse.json(createModelPortfolio(insert), { status: 201 }));
}
