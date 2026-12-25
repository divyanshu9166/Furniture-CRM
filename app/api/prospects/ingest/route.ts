import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { isScraperRequest } from "@/lib/prospects/scraper-auth";
import { ingestScrapedPlaces, updateSearchStatus } from "@/lib/prospects/store";

export const dynamic = "force-dynamic";

// Lenient on purpose: one odd value from a website (a 200-character "tel:"
// link, a huge address) must not reject the whole batch. Long text is cut,
// bad list items are dropped.
const cut = (max: number) =>
  z
    .unknown()
    // Postgres refuses NUL characters, which some broken websites contain.
    .transform((v) => (typeof v === "string" && v.trim() ? v.split("\u0000").join("").trim().slice(0, max) : null));
const list = (maxItem: number, maxItems: number) =>
  z
    .unknown()
    .transform((v) =>
      Array.isArray(v)
        ? v
            .filter((x): x is string => typeof x === "string" && x.trim().length > 0 && x.trim().length <= maxItem)
            .map((x) => x.trim())
            .slice(0, maxItems)
        : [],
    );
const num = (min: number, max: number) =>
  z.unknown().transform((v) => (typeof v === "number" && Number.isFinite(v) && v >= min && v <= max ? v : null));

const placeSchema = z.object({
  placeKey: z.string().trim().min(3).max(300),
  name: z.string().trim().min(1).transform((v) => v.slice(0, 300)),
  mapsCategory: cut(200),
  phone: cut(60),
  website: cut(500),
  address: cut(600),
  rating: num(0, 5),
  reviewCount: num(0, 10_000_000).transform((v) => (v == null ? null : Math.round(v))),
  mapsUrl: cut(2000),
  emails: list(320, 50),
  phones: list(60, 50),
  siteText: cut(8000),
  raw: z.record(z.string(), z.unknown()).optional(),
});

const bodySchema = z.object({
  searchId: z.number().int().positive(),
  status: z.enum(["RUNNING", "DONE", "FAILED", "BLOCKED"]).optional(),
  error: cut(1000),
  // Places the scraper saw but skipped because the CRM already has them.
  known: num(0, 1000),
  // The run stopped early (daily cap, broken pages), so the list is incomplete.
  partial: z.boolean().optional(),
  // false = Google stopped loading results before the end of the list.
  listComplete: z.boolean().optional(),
  places: z
    .array(z.unknown())
    .max(200)
    .default([])
    // Drop only the places that are unusable (no key or name), keep the rest.
    .transform((items) =>
      items.flatMap((item) => {
        const parsed = placeSchema.safeParse(item);
        return parsed.success ? [parsed.data] : [];
      }),
    ),
});

/**
 * POST /api/prospects/ingest
 * Called by the scraper service (x-api-secret) with batches of places and
 * status updates for a ProspectSearch.
 */
export async function POST(req: NextRequest) {
  if (!isScraperRequest(req)) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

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
    const { searchId, status, error, places, known, partial, listComplete } = parsed.data;
    const result = places.length ? await ingestScrapedPlaces(searchId, places) : { found: 0, created: 0 };
    const search = await updateSearchStatus(searchId, {
      status,
      error: error ?? null,
      partial,
      listComplete,
      found: result.found + Math.round(known ?? 0),
      created: result.created,
    });
    if (!search) return NextResponse.json({ error: "Search not found" }, { status: 404 });
    // Tell the scraper to stop when the user cancelled the search.
    return NextResponse.json({ ok: true, ...result, cancelled: search.status === "CANCELLED" });
  } catch (err) {
    console.error("[prospects] ingest failed:", err);
    return NextResponse.json({ error: "Ingest failed" }, { status: 500 });
  }
}
