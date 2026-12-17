import { NextResponse } from "next/server";
import { withDb } from "@/lib/api/with-db";
import {
  deleteModelPortfolio,
  getModelPortfolio,
  modelUpdateBody,
  normalizeMix,
  updateModelPortfolio,
} from "@/lib/db/queries/models";

export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return withDb(() => {
    const row = getModelPortfolio(id);
    if (!row) return NextResponse.json({ error: "not_found" }, { status: 404 });
    return NextResponse.json(row);
  });
}

export async function PATCH(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  let json: unknown;
  try {
    json = await req.json();
  } catch {
    return NextResponse.json({ error: "bad_request" }, { status: 400 });
  }
  const parsed = modelUpdateBody.safeParse(json);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "validation_failed", issues: parsed.error.issues },
      { status: 400 },
    );
  }
  const { allocation, ...rest } = parsed.data;
  const patch = allocation ? { ...rest, allocation: normalizeMix(allocation) } : rest;
  return withDb(() => {
    // Only the caller's own templates change; a built-in answers 404 (duplicate it).
    const row = updateModelPortfolio(id, patch);
    if (!row) return NextResponse.json({ error: "not_found" }, { status: 404 });
    return NextResponse.json(getModelPortfolio(id) ?? row);
  });
}

export async function DELETE(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return withDb(() => {
    deleteModelPortfolio(id);
    return new NextResponse(null, { status: 204 });
  });
}
