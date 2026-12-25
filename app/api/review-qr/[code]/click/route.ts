import { NextRequest, NextResponse } from "next/server";
import { checkPublicRateLimit, getClientIp } from "@/lib/public-request";
import { loadPublicReviewQr, trackReviewLink } from "@/lib/review-qr/service";

export const dynamic = "force-dynamic";

// Public: counts "Copy & open Google" taps (sent with navigator.sendBeacon).
export async function POST(req: NextRequest, { params }: { params: Promise<{ code: string }> }) {
  const { code } = await params;
  const limit = await checkPublicRateLimit(`review-qr:click:${getClientIp(req.headers)}`, {
    limit: 60,
    windowMs: 10 * 60_000,
  });
  if (limit.success) {
    const qr = await loadPublicReviewQr(code).catch(() => null);
    if (qr) await trackReviewLink(qr, "click");
  }
  return new NextResponse(null, { status: 204 });
}
