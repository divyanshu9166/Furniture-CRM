import { NextRequest, NextResponse, after } from "next/server";
import { rateLimitResponse } from "@/lib/rate-limit";
import { checkPublicRateLimit, getClientIp } from "@/lib/public-request";
import {
  bumpReviewQrCounter,
  loadPublicReviewQr,
  refillDraftPool,
  takeDefaultDraft,
} from "@/lib/review-qr/service";

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };

// Public: page bootstrap. Returns the store's public face plus a ready draft.
export async function GET(req: NextRequest, { params }: { params: Promise<{ code: string }> }) {
  const { code } = await params;
  const limit = await checkPublicRateLimit(`review-qr:open:${getClientIp(req.headers)}`, {
    limit: 30,
    windowMs: 10 * 60_000,
  });
  if (!limit.success) return rateLimitResponse(limit);

  try {
    const qr = await loadPublicReviewQr(code);
    if (!qr) {
      return NextResponse.json({ error: "This review code is not active." }, { status: 404, headers: NO_STORE });
    }

    const draft = await takeDefaultDraft(qr);
    after(async () => {
      await bumpReviewQrCounter(qr.id, "scans");
      await bumpReviewQrCounter(qr.id, "drafts");
      await refillDraftPool(qr);
    });

    return NextResponse.json(
      {
        storeName: qr.ctx.storeName,
        logo: qr.logo,
        products: qr.products,
        highlights: qr.highlights,
        reviewUrl: qr.reviewUrl,
        draft: draft.text,
      },
      { headers: NO_STORE },
    );
  } catch (error) {
    console.error("[review-qr] open failed:", error);
    return NextResponse.json(
      { error: "Could not load this page. Please try again." },
      { status: 503, headers: NO_STORE },
    );
  }
}
