import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/db";
import { isScraperRequest } from "@/lib/prospects/scraper-auth";

export const dynamic = "force-dynamic";

const schema = z.object({ keys: z.array(z.string().max(300)).max(500) });

/**
 * POST /api/prospects/ingest/known
 * The scraper asks which Maps places the CRM already has, so weekly runs only
 * open places it has never seen.
 */
export async function POST(req: NextRequest) {
  if (!isScraperRequest(req)) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const parsed = schema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "Invalid body" }, { status: 400 });
  const rows = await prisma.prospect.findMany({
    where: { placeKey: { in: parsed.data.keys } },
    select: { placeKey: true },
  });
  return NextResponse.json({ known: rows.map((r) => r.placeKey) });
}
