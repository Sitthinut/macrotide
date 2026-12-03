import { NextResponse } from "next/server";
import { startAiWork } from "@/lib/ai/in-flight";
import { dailyLimitReached } from "@/lib/ai/meter";
import {
  callerKey,
  OCR_GLOBAL_RATE_LIMIT,
  OCR_USER_RATE_LIMIT,
  type RateLimitConfig,
  rateLimit,
  sharedRateLimit,
} from "@/lib/api/rate-limit";
import { readFormBody } from "@/lib/api/read-json-body";
import { foreignWriteRefusal } from "@/lib/api/same-origin";
import { withDb } from "@/lib/api/with-db";
import { getUserId } from "@/lib/db/context";
import { estimateCostMicros, recordUsage } from "@/lib/db/queries/usage";
import { deriveRowsWithNav } from "@/lib/portfolio/derive-rows";
import {
  classifyImportImage,
  extractStructuredHoldings,
  extractTransactionRows,
  type ImportDocType,
  isAllowedMimeType,
  OcrProviderUnavailableError,
  type OcrUsage,
  sniffImageMime,
} from "@/lib/portfolio/ocr";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_BYTES = 5 * 1024 * 1024; // 5 MB
const MAX_FORM_BYTES = MAX_BYTES + 64 * 1024; // the image plus the form's few text fields

const IMAGE_OCR_RATE_LIMIT: RateLimitConfig = {
  scope: "import-image",
  // OCR calls hit the OpenRouter free tier — keep it modest per user / minute.
  // 10/min still gives a real person ample retry budget.
  limit: 10,
  windowMs: 60_000,
};

interface ErrorBody {
  error: string;
  message?: string;
}

function badRequest(message: string): NextResponse<ErrorBody> {
  return NextResponse.json({ error: "bad_request", message }, { status: 400 });
}

export async function POST(req: Request) {
  const foreign = foreignWriteRefusal(req);
  if (foreign) return foreign;
  // Who is asking comes before anything that costs: an anonymous call never gets
  // its upload read, and never takes a share of the process-wide limit below.
  return withDb(async (ctx) => {
    const userId = getUserId();
    const rl = rateLimit(callerKey(req, userId), IMAGE_OCR_RATE_LIMIT);
    if (!rl.ok) {
      return NextResponse.json(
        { error: "rate_limited", retryAfterMs: rl.resetMs },
        {
          status: 429,
          headers: { "Retry-After": Math.ceil(rl.resetMs / 1000).toString() },
        },
      );
    }
    // Reading a screenshot runs a paid vision model, which the demo doesn't get.
    if (ctx.isDemo) {
      return NextResponse.json(
        {
          error: "not_in_demo",
          message: "Reading screenshots isn't available in the demo. Sign up to import from one.",
        },
        { status: 403 },
      );
    }
    if (!process.env.OPENROUTER_API_KEY) {
      return NextResponse.json(
        {
          error: "ocr_unavailable",
          message:
            "Image OCR requires OPENROUTER_API_KEY. Set it in .env.local — see docs/reference/auth-and-providers.md.",
        },
        { status: 503 },
      );
    }
    // The same daily token and cost caps as chat: the vision model is the
    // priciest paid path. (No user, under AUTH_DISABLED, is uncapped as in chat.)
    if (dailyLimitReached()) {
      return NextResponse.json(
        {
          error: "daily_limit",
          message: "You've reached today's usage limit. It resets at midnight UTC.",
        },
        { status: 429, headers: { "x-daily-limit": "reached" } },
      );
    }
    const release = startAiWork(userId, "turn");
    if (!release) {
      return NextResponse.json(
        {
          error: "ai_busy",
          message:
            "Your other requests are still being worked on. Please wait for one to finish, then try again.",
        },
        { status: 429 },
      );
    }
    try {
      return await readScreenshot(req);
    } finally {
      release();
    }
  });
}

async function readScreenshot(req: Request): Promise<NextResponse> {
  // We use multipart/form-data so the browser can stream the file directly.
  const form = await readFormBody(req, MAX_FORM_BYTES);
  if (!form.ok) {
    return form.reason === "too_large"
      ? badRequest(`Image is too large. Max ${MAX_BYTES / 1024 / 1024} MB.`)
      : badRequest("Expected multipart/form-data with an 'image' field.");
  }
  const formData = form.value;

  const file = formData.get("image");
  if (!file || !(file instanceof File)) {
    return badRequest("Missing 'image' field — upload a JPG, PNG, or WebP file.");
  }

  if (file.size === 0) {
    return badRequest("Uploaded file is empty.");
  }

  if (file.size > MAX_BYTES) {
    return badRequest(
      `Image is too large (${(file.size / 1024 / 1024).toFixed(1)} MB). Max ${MAX_BYTES / 1024 / 1024} MB.`,
    );
  }

  const mimeType = file.type || "application/octet-stream";
  if (!isAllowedMimeType(mimeType)) {
    return badRequest(`Unsupported file type "${mimeType}". Use JPG, PNG, or WebP.`);
  }

  const buffer = Buffer.from(await file.arrayBuffer());

  // Trust the file's magic bytes over the client-declared MIME — a mislabeled
  // or non-image payload is rejected here, and the sniffed type is what we hand
  // the model.
  const sniffed = sniffImageMime(buffer);
  if (!sniffed) {
    return badRequest("File contents are not a supported image (JPG, PNG, or WebP).");
  }

  // Optional caller override: when the auto-classifier was unsure and the user
  // explicitly picked a type, the client re-posts with `as` to skip detection.
  const asRaw = formData.get("as");
  const override: ImportDocType | null =
    asRaw === "holdings" || asRaw === "transactions" ? asRaw : null;

  // Process-wide OCR ceiling, charged PER MODEL CALL (not per request): the
  // detect-then-route path makes two calls (classify + extract); an override
  // skips classification → one. Consuming the right count keeps the breaker from
  // under-counting (the real model-call rate could otherwise run ~2× the cap).
  const plannedCalls = override ? 1 : 2;
  const userId = getUserId();
  const breaker = sharedRateLimit(
    OCR_GLOBAL_RATE_LIMIT,
    [{ key: callerKey(req, userId), cfg: OCR_USER_RATE_LIMIT }],
    plannedCalls,
  );
  if (!breaker.ok) {
    return NextResponse.json(
      {
        error: "rate_limited",
        message:
          "Too many screenshots are being read right now. Please wait a few minutes, then try again.",
        retryAfterMs: breaker.resetMs,
      },
      { status: 429, headers: { "Retry-After": Math.ceil(breaker.resetMs / 1000).toString() } },
    );
  }

  // Filename + saved-at timestamp ride as CONTEXT for the model's as-of-date
  // call — a fallback only; a date shown in the image wins. We never parse the
  // filename ourselves.
  const fnameRaw = formData.get("filename");
  const capturedRaw = formData.get("capturedAt");
  const ctx = {
    filename: typeof fnameRaw === "string" ? fnameRaw : undefined,
    capturedAt: typeof capturedRaw === "string" ? capturedRaw : undefined,
  };

  // Detect-then-route: a screenshot is either a HOLDINGS SNAPSHOT (→ Starting
  // balances) or a TRANSACTION HISTORY (→ trade rows); the two need different
  // extractors. Classify first (unless overridden), then run the matching one.
  // Response carries `docType` + `confidence` so the client can confirm a
  // low-confidence guess with the user. The image is never persisted.
  //
  // Count whatever was spent, in `finally` so a call that used tokens before a
  // later failure still counts.
  const acc = { input: 0, output: 0, costMicros: 0 };
  const onUsage = (u: OcrUsage) => {
    acc.input += u.inputTokens;
    acc.output += u.outputTokens;
    acc.costMicros += estimateCostMicros(u.modelId, u.inputTokens, u.outputTokens);
  };

  try {
    let docType: ImportDocType;
    let confidence: "high" | "low";
    let asOf: string | null = null;
    if (override) {
      docType = override;
      confidence = "high";
    } else {
      const c = await classifyImportImage({ data: buffer, mimeType: sniffed }, ctx, { onUsage });
      docType = c.docType;
      confidence = c.confidence;
      asOf = c.asOf;
    }

    if (docType === "transactions") {
      const transactions = await extractTransactionRows(
        { data: buffer, mimeType: sniffed },
        { onUsage },
      );
      return NextResponse.json({ docType, confidence, asOf, transactions }, { status: 200 });
    }

    const extracted = await extractStructuredHoldings(
      { data: buffer, mimeType: sniffed },
      { onUsage },
    );
    // Derive units/avgCost from the NAV on the snapshot's own date (#130),
    // falling back to the latest NAV (shared with the advisor's
    // propose_holdings_import tool — see lib/portfolio/derive-rows.ts).
    const holdings = deriveRowsWithNav(extracted, asOf ?? undefined);
    return NextResponse.json({ docType, confidence, asOf, holdings }, { status: 200 });
  } catch (err) {
    if (err instanceof OcrProviderUnavailableError) {
      return NextResponse.json(
        { error: "provider_unavailable", message: err.message },
        { status: 502 },
      );
    }
    throw err;
  } finally {
    if (userId !== null) recordUsage(userId, acc.input, acc.output, undefined, acc.costMicros);
  }
}
