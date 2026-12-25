import { NextRequest, NextResponse, after } from "next/server";
import { rateLimitResponse } from "@/lib/rate-limit";
import { checkPublicRateLimit, getClientIp } from "@/lib/public-request";
import { hasExperience, sanitizeDraftOptions } from "@/lib/review-qr/draft-prompt";
import { generateReviewDraft, loadPublicReviewQr, trackReviewLink } from "@/lib/review-qr/service";

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };

// Public: a fresh draft for the options the customer picked. Each call costs
// an AI request, so it is rate limited per client IP.
export async function POST(req: NextRequest, { params }: { params: Promise<{ code: string }> }) {
  const { code } = await params;
  const ip = getClientIp(req.headers);
  // Hard block only at abuse level; above the soft limit (shared IPs) the
  // customer still gets a fresh template draft, just without a new AI call.
  const hard = await checkPublicRateLimit(`review-qr:draft-hard:${ip}`, { limit: 100, windowMs: 10 * 60_000 });
  if (!hard.success) return rateLimitResponse(hard);
  const soft = await checkPublicRateLimit(`review-qr:draft:${ip}:${code}`, { limit: 15, windowMs: 10 * 60_000 });

  let body: unknown = {};
  try {
    body = await req.json();
  } catch {
    // Handled below: a draft needs something from the customer.
  }

  try {
    const qr = await loadPublicReviewQr(code);
    if (!qr) {
      return NextResponse.json({ error: "This review code is not active." }, { status: 404, headers: NO_STORE });
    }
    const options = sanitizeDraftOptions(body, { products: qr.products, highlights: qr.highlights });
    // A personal link is about one known order.
    if (qr.kind === "request") options.product = qr.products[0];
    if (!hasExperience(options)) {
      return NextResponse.json(
        { error: "Please pick what you liked, or write a few words first." },
        { status: 400, headers: NO_STORE },
      );
    }
    const draft = await generateReviewDraft(qr.ctx, options, { code: qr.code, allowAi: soft.success });
    after(() => trackReviewLink(qr, "draft"));
    return NextResponse.json({ draft: draft.text }, { headers: NO_STORE });
  } catch (error) {
    console.error("[review-qr] draft failed:", error);
    return NextResponse.json(
      { error: "Could not write a new draft. Please try again." },
      { status: 503, headers: NO_STORE },
    );
  }
}
