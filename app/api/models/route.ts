import { NextResponse } from "next/server";
import { withDb } from "@/lib/api/with-db";
import {
  createCustomModel,
  getModelPortfolio,
  listModelPortfolios,
  modelCreateBody,
  normalizeMix,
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
  // client `builtIn`, owner, id or figures, the query stamps the owner, mints the
  // id and estimates the figures. The preset seeder creates built-ins directly.
  const { allocation, ...fields } = parsed.data;
  return withDb(() => {
    const row = createCustomModel({ ...fields, allocation: normalizeMix(allocation) });
    return NextResponse.json(getModelPortfolio(row.id) ?? row, { status: 201 });
  });
}
