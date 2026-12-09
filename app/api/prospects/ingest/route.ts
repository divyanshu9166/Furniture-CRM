import { NextRequest, NextResponse } from "next/server";
import { timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { ingestScrapedPlaces, updateSearchStatus } from "@/lib/prospects/store";

export const dynamic = "force-dynamic";

function authorized(req: NextRequest) {
  const expected = process.env.CRM_API_SECRET;
  const got = req.headers.get("x-api-secret");
  if (!expected || !got) return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(got);
  return a.length === b.length && timingSafeEqual(a, b);
}

const placeSchema = z.object({
  placeKey: z.string().min(3).max(300),
  name: z.string().min(1).max(300),
  mapsCategory: z.string().max(200).nullish(),
  phone: z.string().max(60).nullish(),
  website: z.string().max(500).nullish(),
  address: z.string().max(600).nullish(),
  rating: z.number().min(0).max(5).nullish(),
  reviewCount: z.number().int().min(0).nullish(),
  mapsUrl: z.string().max(2000).nullish(),
  emails: z.array(z.string().max(320)).max(50).default([]),
  phones: z.array(z.string().max(60)).max(50).default([]),
  raw: z.record(z.string(), z.unknown()).optional(),
});

const bodySchema = z.object({
  searchId: z.number().int().positive(),
  status: z.enum(["RUNNING", "DONE", "FAILED", "BLOCKED"]).optional(),
  error: z.string().max(1000).nullish(),
  places: z.array(placeSchema).max(200).default([]),
});

/**
 * POST /api/prospects/ingest
 * Called by the scraper service (x-api-secret) with batches of places and
 * status updates for a ProspectSearch.
 */
export async function POST(req: NextRequest) {
  if (!authorized(req)) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  let json: unknown;
  try {
    json = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }
  const parsed = bodySchema.safeParse(json);
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.issues[0]?.message ?? "Invalid body" }, { status: 400 });
  }

  try {
    const { searchId, status, error, places } = parsed.data;
    const result = places.length ? await ingestScrapedPlaces(searchId, places) : { found: 0, created: 0 };
    const search = await updateSearchStatus(searchId, { status, error: error ?? null, ...result });
    if (!search) return NextResponse.json({ error: "Search not found" }, { status: 404 });
    // Tell the scraper to stop when the user cancelled the search.
    return NextResponse.json({ ok: true, ...result, cancelled: search.status === "CANCELLED" });
  } catch (err) {
    console.error("[prospects] ingest failed:", err);
    return NextResponse.json({ error: "Ingest failed" }, { status: 500 });
  }
}
