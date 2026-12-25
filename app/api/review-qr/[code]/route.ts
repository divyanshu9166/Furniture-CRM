import { NextRequest, NextResponse, after } from "next/server";
import { rateLimitResponse } from "@/lib/rate-limit";
import { checkPublicRateLimit, getClientIp } from "@/lib/public-request";
import { loadPublicReviewQr, trackReviewLink } from "@/lib/review-qr/service";

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "no-store" };

// Public: page bootstrap. No draft yet: the customer first says what they
// liked, so the review never claims something they did not tell us.
export async function GET(req: NextRequest, { params }: { params: Promise<{ code: string }> }) {
  const { code } = await params;
  // Many real customers can share one IP (mobile carrier NAT, showroom Wi-Fi):
  // only block at abuse level.
  const hard = await checkPublicRateLimit(`review-qr:open-hard:${getClientIp(req.headers)}`, {
    limit: 300,
    windowMs: 10 * 60_000,
  });
  if (!hard.success) return rateLimitResponse(hard);

  try {
    const qr = await loadPublicReviewQr(code);
    if (!qr) {
      return NextResponse.json({ error: "This review code is not active." }, { status: 404, headers: NO_STORE });
    }
    after(() => trackReviewLink(qr, "open"));
    return NextResponse.json(
      {
        personal: qr.kind === "request",
        storeName: qr.ctx.storeName,
        logo: qr.logo,
        products: qr.products,
        highlights: qr.highlights,
        reviewUrl: qr.reviewUrl,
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
