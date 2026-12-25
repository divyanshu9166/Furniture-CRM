"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import type { Prisma, ProspectCategory } from "@prisma/client";
import { prisma } from "@/lib/db";
import { checkRateLimit } from "@/lib/rate-limit";
import { requireSection } from "@/lib/section-access";
import { resolveWorkspaceUserId } from "@/lib/workspace";
import { getProspectScrapeQueue } from "@/lib/queues/jobs";
import { generatePitch, savePitch } from "@/lib/prospects/pitch-service";
import { PITCH_LANGUAGES, type Pitch } from "@/lib/prospects/pitch";
import {
  DAILY_SEARCH_LIMIT,
  isScraperOnline,
  queueSearch,
  reconcileOpenSearches,
  remainingSearches,
  searchJobId,
  withQueueTimeout,
} from "@/lib/prospects/search-queue";
import { convertProspectsToLeads } from "@/lib/prospects/store";

type Result<T = undefined> = { success: true; data: T } | { success: false; error: string };

async function guard() {
  try {
    const { user } = await requireSection("prospects");
    if (user.role === "STAFF") return { error: "Only a manager or admin can use Prospects." } as const;
    return { user } as const;
  } catch (error) {
    return {
      error: error instanceof Error && error.message === "Unauthorized" ? "Please sign in again." : "You do not have access to Prospects.",
    } as const;
  }
}

// ── Searches ────────────────────────────────────────────────────────────────

const startSchema = z.object({
  category: z.enum(["SCHOOL", "COLLEGE", "HOSPITAL", "CUSTOM"]),
  keyword: z.string().trim().max(80).default(""),
  cities: z.array(z.string().trim().min(2).max(60)).min(1, "Add at least one city").max(10, "At most 10 cities per run"),
  maxResults: z.number().int().min(5).max(120).default(40),
});

export async function startProspectSearch(input: unknown): Promise<Result<{ created: number; workerOnline: boolean }>> {
  const g = await guard();
  if ("error" in g) return { success: false, error: g.error as string };
  const parsed = startSchema.safeParse(input);
  if (!parsed.success) return { success: false, error: parsed.error.issues[0]?.message ?? "Invalid search" };
  const { category, keyword, maxResults } = parsed.data;
  if (category === "CUSTOM" && !keyword) return { success: false, error: "Type what to search for, e.g. nursing college" };
  const cities = Array.from(new Set(parsed.data.cities.map((c) => c.replace(/\s+/g, " "))));

  if ((await remainingSearches()) < cities.length) {
    return {
      success: false,
      error: `Daily limit reached (${DAILY_SEARCH_LIMIT} searches in 24 hours). Slow scraping keeps Google from blocking the server.`,
    };
  }

  let created = 0;
  for (const city of cities) {
    try {
      await queueSearch({ category, keyword, city, maxResults, createdById: Number(g.user.id) || null });
      created++;
    } catch (error) {
      return { success: false, error: `Could not queue the search: ${(error as Error).message}` };
    }
  }
  const workerOnline = await isScraperOnline();
  revalidatePath("/prospects");
  return { success: true, data: { created, workerOnline } };
}

export interface ProspectSearchRow {
  id: number;
  category: ProspectCategory;
  keyword: string;
  city: string;
  maxResults: number;
  status: string;
  foundCount: number;
  newCount: number;
  error: string | null;
  createdAt: string;
  finishedAt: string | null;
}

export async function getProspectSearches(): Promise<Result<{ searches: ProspectSearchRow[]; workerOnline: boolean }>> {
  const g = await guard();
  if ("error" in g) return { success: false, error: g.error as string };
  await reconcileOpenSearches();
  const searches = await prisma.prospectSearch.findMany({ orderBy: { createdAt: "desc" }, take: 25 });
  const workerOnline = await isScraperOnline();
  return {
    success: true,
    data: {
      workerOnline,
      searches: searches.map((s) => ({
        id: s.id,
        category: s.category,
        keyword: s.keyword,
        city: s.city,
        maxResults: s.maxResults,
        status: s.status,
        foundCount: s.foundCount,
        newCount: s.newCount,
        error: s.error,
        createdAt: s.createdAt.toISOString(),
        finishedAt: s.finishedAt?.toISOString() ?? null,
      })),
    },
  };
}

export async function cancelProspectSearch(id: number): Promise<Result> {
  const g = await guard();
  if ("error" in g) return { success: false, error: g.error as string };
  if (!Number.isInteger(id) || id <= 0) return { success: false, error: "Invalid search" };
  const search = await prisma.prospectSearch.findUnique({ where: { id } });
  if (!search) return { success: false, error: "Search not found" };
  if (!["QUEUED", "RUNNING"].includes(search.status)) return { success: false, error: "This search has already finished." };
  await prisma.prospectSearch.update({
    where: { id },
    data: { status: "CANCELLED", finishedAt: new Date() },
  });
  try {
    // Waiting jobs are removed; a running one stops at its next batch (ingest replies cancelled).
    const job = await withQueueTimeout(getProspectScrapeQueue().getJob(searchJobId(id)), "Finding the job");
    if (job && !(await job.isActive())) await job.remove();
  } catch {
    // The scraper also checks the status, so a stale job is harmless.
  }
  revalidatePath("/prospects");
  return { success: true, data: undefined };
}

// ── Prospects ───────────────────────────────────────────────────────────────

const filterSchema = z.object({
  page: z.number().int().min(1).default(1),
  pageSize: z.number().int().min(10).max(200).default(50),
  q: z.string().trim().max(100).default(""),
  category: z.enum(["SCHOOL", "COLLEGE", "HOSPITAL", "CUSTOM", "ALL"]).default("ALL"),
  status: z.enum(["NEW", "SHORTLISTED", "REJECTED", "CONVERTED", "ALL", "OPEN"]).default("OPEN"),
  city: z.string().trim().max(60).default(""),
  hasEmail: z.boolean().default(false),
  hasMobile: z.boolean().default(false),
  minScore: z.number().int().min(0).max(100).default(0),
  searchId: z.number().int().positive().nullable().default(null),
  onlyNew: z.boolean().default(false),
  sort: z.enum(["score", "newest", "reviews", "name"]).default("score"),
});

type Filters = z.infer<typeof filterSchema>;

/** "First seen lately" = flagged in the last 30 days. */
const arrivalsSince = () => new Date(Date.now() - 30 * 86_400_000);

function buildWhere(f: Filters): Prisma.ProspectWhereInput {
  const where: Prisma.ProspectWhereInput = {};
  if (f.category !== "ALL") where.category = f.category;
  if (f.status === "OPEN") where.status = { in: ["NEW", "SHORTLISTED"] };
  else if (f.status !== "ALL") where.status = f.status;
  if (f.city) where.city = { equals: f.city, mode: "insensitive" };
  if (f.hasEmail) where.emails = { isEmpty: false };
  if (f.hasMobile) where.phoneType = "MOBILE";
  if (f.minScore) where.score = { gte: f.minScore };
  if (f.searchId) where.searchId = f.searchId;
  if (f.onlyNew) where.newArrivalAt = { gte: arrivalsSince() };
  if (f.q) {
    const digits = f.q.replace(/\D/g, "");
    // Only phone-like queries search numbers: "Sector 15" must not match every "15".
    const phoneLike = digits.length >= 4 && /^[\d\s+()-]+$/.test(f.q);
    where.OR = [
      { name: { contains: f.q, mode: "insensitive" } },
      { address: { contains: f.q, mode: "insensitive" } },
      { website: { contains: f.q, mode: "insensitive" } },
      ...(phoneLike ? [{ phone: { contains: digits.length > 10 ? digits.slice(-10) : digits } }] : []),
    ];
  }
  return where;
}

const ORDER: Record<Filters["sort"], Prisma.ProspectOrderByWithRelationInput[]> = {
  score: [{ score: "desc" }, { id: "desc" }],
  newest: [{ createdAt: "desc" }],
  reviews: [{ reviewCount: { sort: "desc", nulls: "last" } }, { id: "desc" }],
  name: [{ name: "asc" }],
};

const rowSelect = {
  id: true,
  name: true,
  category: true,
  mapsCategory: true,
  phone: true,
  phoneType: true,
  altPhones: true,
  emails: true,
  website: true,
  address: true,
  city: true,
  state: true,
  pincode: true,
  rating: true,
  reviewCount: true,
  mapsUrl: true,
  score: true,
  status: true,
  leadId: true,
  newArrivalAt: true,
  pitch: true,
  pitchAt: true,
  contactedAt: true,
  createdAt: true,
} satisfies Prisma.ProspectSelect;

type RowShape = Prisma.ProspectGetPayload<{ select: typeof rowSelect }>;
export type ProspectRow = Omit<RowShape, "createdAt" | "newArrivalAt" | "pitchAt" | "contactedAt" | "pitch"> & {
  createdAt: string;
  newArrivalAt: string | null;
  contactedAt: string | null;
  pitch: Pitch | null;
  /** Only filled for the list on screen. */
  hasSiteText?: boolean;
};

function toRow(p: RowShape): ProspectRow {
  const { pitchAt: _pitchAt, ...row } = p;
  return {
    ...row,
    pitch: (p.pitch as unknown as Pitch | null) ?? null,
    createdAt: p.createdAt.toISOString(),
    newArrivalAt: p.newArrivalAt?.toISOString() ?? null,
    contactedAt: p.contactedAt?.toISOString() ?? null,
  };
}

export async function getProspects(
  input: unknown,
): Promise<Result<{ rows: ProspectRow[]; total: number; cities: string[]; counts: Record<string, number> }>> {
  const g = await guard();
  if ("error" in g) return { success: false, error: g.error as string };
  const parsed = filterSchema.safeParse(input ?? {});
  if (!parsed.success) return { success: false, error: parsed.error.issues[0]?.message ?? "Invalid filters" };
  const f = parsed.data;
  const where = buildWhere(f);
  const [rows, total, cityRows, statusRows, newArrivals] = await Promise.all([
    prisma.prospect.findMany({
      where,
      orderBy: ORDER[f.sort],
      skip: (f.page - 1) * f.pageSize,
      take: f.pageSize,
      select: rowSelect,
    }),
    prisma.prospect.count({ where }),
    prisma.prospect.findMany({ where: { city: { not: null } }, distinct: ["city"], select: { city: true }, orderBy: { city: "asc" }, take: 200 }),
    prisma.prospect.groupBy({ by: ["status"], _count: { _all: true } }),
    prisma.prospect.count({ where: { newArrivalAt: { gte: arrivalsSince() }, status: { in: ["NEW", "SHORTLISTED"] } } }),
  ]);
  // Which of these have website text, without loading the text itself.
  const withText = new Set(
    (
      await prisma.prospect.findMany({
        where: { id: { in: rows.map((r) => r.id) }, siteText: { not: null } },
        select: { id: true },
      })
    ).map((r) => r.id),
  );
  const counts: Record<string, number> = { NEW: 0, SHORTLISTED: 0, REJECTED: 0, CONVERTED: 0 };
  for (const r of statusRows) counts[r.status] = r._count._all;
  counts.ARRIVALS = newArrivals;
  return {
    success: true,
    data: {
      rows: rows.map((r) => ({ ...toRow(r), hasSiteText: withText.has(r.id) })),
      total,
      cities: cityRows.map((c) => c.city!).filter(Boolean),
      counts,
    },
  };
}

const idsSchema = z.array(z.number().int().positive()).min(1, "Select at least one prospect").max(500);

export async function setProspectStatus(ids: unknown, status: unknown): Promise<Result<{ updated: number }>> {
  const g = await guard();
  if ("error" in g) return { success: false, error: g.error as string };
  const parsedIds = idsSchema.safeParse(ids);
  const parsedStatus = z.enum(["NEW", "SHORTLISTED", "REJECTED"]).safeParse(status);
  if (!parsedIds.success) return { success: false, error: parsedIds.error.issues[0]?.message ?? "Invalid selection" };
  if (!parsedStatus.success) return { success: false, error: "Invalid status" };
  // Converted prospects keep their status: they are leads now.
  const res = await prisma.prospect.updateMany({
    where: { id: { in: parsedIds.data }, status: { not: "CONVERTED" } },
    data: { status: parsedStatus.data },
  });
  revalidatePath("/prospects");
  return { success: true, data: { updated: res.count } };
}

const convertSchema = z.object({
  ids: idsSchema,
  assignedToId: z.number().int().positive().nullable().default(null),
  addToWhatsApp: z.boolean().default(false),
});

export async function convertProspects(
  input: unknown,
): Promise<Result<{ converted: number; skipped: number; whatsappAdded: number; errors: string[] }>> {
  const g = await guard();
  if ("error" in g) return { success: false, error: g.error as string };
  const parsed = convertSchema.safeParse(input);
  if (!parsed.success) return { success: false, error: parsed.error.issues[0]?.message ?? "Invalid selection" };
  const { ids, assignedToId, addToWhatsApp } = parsed.data;
  try {
    const whatsappUserId = addToWhatsApp ? await resolveWorkspaceUserId(String(g.user.id), g.user.role) : null;
    const result = await convertProspectsToLeads(ids, { assignedToId, whatsappUserId });
    revalidatePath("/prospects");
    revalidatePath("/leads");
    return { success: true, data: result };
  } catch (error) {
    console.error("[prospects] convert failed:", error);
    return { success: false, error: "Could not add these prospects to leads." };
  }
}

export async function exportProspects(input: unknown): Promise<Result<{ rows: ProspectRow[] }>> {
  const g = await guard();
  if ("error" in g) return { success: false, error: g.error as string };
  const parsed = filterSchema.safeParse({ ...(input as object), page: 1, pageSize: 200 });
  if (!parsed.success) return { success: false, error: "Invalid filters" };
  const rows = await prisma.prospect.findMany({
    where: buildWhere(parsed.data),
    orderBy: ORDER[parsed.data.sort],
    take: 5000,
    select: rowSelect,
  });
  return { success: true, data: { rows: rows.map(toRow) } };
}

export async function getProspectStaff(): Promise<Result<{ staff: { id: number; name: string }[] }>> {
  const g = await guard();
  if ("error" in g) return { success: false, error: g.error as string };
  const staff = await prisma.staff.findMany({
    where: { status: "Active" },
    select: { id: true, name: true },
    orderBy: { name: "asc" },
  });
  return { success: true, data: { staff } };
}

// ── Weekly watches ──────────────────────────────────────────────────────────

export interface ProspectWatchRow {
  id: number;
  category: ProspectCategory;
  keyword: string;
  city: string;
  active: boolean;
  ready: boolean;
  nextRunAt: string;
}

export async function getProspectWatches(): Promise<Result<{ watches: ProspectWatchRow[] }>> {
  const g = await guard();
  if ("error" in g) return { success: false, error: g.error as string };
  const watches = await prisma.prospectWatch.findMany({ orderBy: { createdAt: "desc" }, take: 100 });
  return {
    success: true,
    data: {
      watches: watches.map((w) => ({
        id: w.id,
        category: w.category,
        keyword: w.keyword,
        city: w.city,
        active: w.active,
        ready: w.baselineAt !== null,
        nextRunAt: w.nextRunAt.toISOString(),
      })),
    },
  };
}

const MAX_WATCHES = 20;

export async function addProspectWatches(input: unknown): Promise<Result<{ added: number }>> {
  const g = await guard();
  if ("error" in g) return { success: false, error: g.error as string };
  const parsed = startSchema.pick({ category: true, keyword: true, cities: true }).safeParse(input);
  if (!parsed.success) return { success: false, error: parsed.error.issues[0]?.message ?? "Invalid search" };
  const { category, keyword } = parsed.data;
  if (category === "CUSTOM" && !keyword) return { success: false, error: "Type what to search for, e.g. nursing college" };
  const cities = Array.from(new Set(parsed.data.cities.map((c) => c.replace(/\s+/g, " "))));
  const existing = await prisma.prospectWatch.count();
  if (existing + cities.length > MAX_WATCHES) {
    return { success: false, error: `At most ${MAX_WATCHES} weekly searches, so Google does not block the server.` };
  }
  const { count } = await prisma.prospectWatch.createMany({
    data: cities.map((city) => ({ category, keyword, city, createdById: Number(g.user.id) || null })),
    skipDuplicates: true,
  });
  revalidatePath("/prospects");
  return count
    ? { success: true, data: { added: count } }
    : { success: false, error: "These searches already repeat every week." };
}

export async function setProspectWatchActive(id: number, active: boolean): Promise<Result> {
  const g = await guard();
  if ("error" in g) return { success: false, error: g.error as string };
  if (!Number.isInteger(id)) return { success: false, error: "Invalid search" };
  await prisma.prospectWatch.updateMany({ where: { id }, data: { active: Boolean(active) } });
  return { success: true, data: undefined };
}

export async function deleteProspectWatch(id: number): Promise<Result> {
  const g = await guard();
  if ("error" in g) return { success: false, error: g.error as string };
  if (!Number.isInteger(id)) return { success: false, error: "Invalid search" };
  await prisma.prospectWatch.deleteMany({ where: { id } });
  return { success: true, data: undefined };
}

// ── Pitches ─────────────────────────────────────────────────────────────────

export async function writePitch(id: number, language: unknown): Promise<Result<{ pitch: Pitch }>> {
  const g = await guard();
  if ("error" in g) return { success: false, error: g.error as string };
  const lang = z.enum(PITCH_LANGUAGES).safeParse(language);
  if (!Number.isInteger(id) || !lang.success) return { success: false, error: "Invalid request" };
  const limit = checkRateLimit(`prospect-pitch:${g.user.id}`, { limit: 20, windowMs: 60_000 });
  if (!limit.success) return { success: false, error: "Too many pitches at once. Wait a minute." };
  try {
    return { success: true, data: { pitch: await generatePitch(id, lang.data) } };
  } catch (error) {
    console.error("[prospects] pitch failed:", error);
    return { success: false, error: "Could not write the pitch. Please try again." };
  }
}

const pitchEditSchema = z.object({
  id: z.number().int().positive(),
  subject: z.string().trim().max(200),
  email: z.string().trim().max(4000),
  whatsapp: z.string().trim().max(1500),
  contacted: z.boolean().default(false),
});

/** Save edits; `contacted` records that the user opened WhatsApp / email with it. */
export async function updatePitch(input: unknown): Promise<Result> {
  const g = await guard();
  if ("error" in g) return { success: false, error: g.error as string };
  const parsed = pitchEditSchema.safeParse(input);
  if (!parsed.success) return { success: false, error: parsed.error.issues[0]?.message ?? "Invalid pitch" };
  const { id, contacted, ...text } = parsed.data;
  const saved = await savePitch(id, text, contacted);
  return saved ? { success: true, data: undefined } : { success: false, error: "Write a pitch first." };
}
