import { NextRequest, NextResponse } from "next/server";
import { checkPublicRateLimit, getClientIp } from "@/lib/public-request";
import { REVIEW_QR_CODE_RE, bumpReviewQrCounter } from "@/lib/review-qr/service";
import { prisma } from "@/lib/db";

export const dynamic = "force-dynamic";

// Public: counts "Copy & open Google" taps (sent with navigator.sendBeacon).
export async function POST(req: NextRequest, { params }: { params: Promise<{ code: string }> }) {
  const { code } = await params;
  if (!REVIEW_QR_CODE_RE.test(code)) return new NextResponse(null, { status: 204 });

  const limit = await checkPublicRateLimit(`review-qr:click:${getClientIp(req.headers)}`, {
    limit: 20,
    windowMs: 10 * 60_000,
  });
  if (!limit.success) return new NextResponse(null, { status: 204 });

  const qr = await prisma.reviewQr
    .findUnique({ where: { code }, select: { id: true, active: true } })
    .catch(() => null);
  if (qr?.active) await bumpReviewQrCounter(qr.id, "clicks");
  return new NextResponse(null, { status: 204 });
}
