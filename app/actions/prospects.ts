"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import type { Prisma, ProspectCategory } from "@prisma/client";
import { prisma } from "@/lib/db";
import { requireSection } from "@/lib/section-access";
import { resolveWorkspaceUserId } from "@/lib/workspace";
import { getProspectScrapeQueue } from "@/lib/queues/jobs";
import { buildMapsQuery } from "@/lib/prospects/normalize";
import { convertProspectsToLeads } from "@/lib/prospects/store";

type Result<T = undefined> = { success: true; data: T } | { success: false; error: string };

const QUEUE_TIMEOUT_MS = 8_000;
const DAILY_SEARCH_LIMIT = Math.max(1, Number(process.env.PROSPECT_DAILY_SEARCH_LIMIT) || 40);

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

function withTimeout<T>(promise: Promise<T>, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} timed out: is Redis running?`)), QUEUE_TIMEOUT_MS);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function jobId(searchId: number) {
  return `prospect-search-${searchId}`;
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

  const since = new Date(Date.now() - 24 * 3600 * 1000);
  const recent = await prisma.prospectSearch.count({ where: { createdAt: { gte: since } } });
  if (recent + cities.length > DAILY_SEARCH_LIMIT) {
    return {
      success: false,
      error: `Daily limit reached (${DAILY_SEARCH_LIMIT} searches in 24 hours). Slow scraping keeps Google from blocking the server.`,
    };
  }

  const queue = getProspectScrapeQueue();
  let created = 0;
  for (const city of cities) {
    const search = await prisma.prospectSearch.create({
      data: { category, keyword, city, maxResults, createdById: Number(g.user.id) || null },
    });
    try {
      await withTimeout(
        queue.add(
          "scrape",
          { searchId: search.id, query: buildMapsQuery(category, keyword, city), city, maxResults },
          { jobId: jobId(search.id) },
        ),
        "Queueing the search",
      );
      created++;
    } catch (error) {
      await prisma.prospectSearch.update({
        where: { id: search.id },
        data: { status: "FAILED", error: (error as Error).message, finishedAt: new Date() },
      });
      return { success: false, error: `Could not queue the search: ${(error as Error).message}` };
    }
  }

  let workerOnline = false;
  try {
    workerOnline = (await withTimeout(queue.getWorkersCount(), "Checking the scraper")) > 0;
  } catch {
    workerOnline = false;
  }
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

const STALE_AFTER_MS = 2 * 60_000;

/**
 * A search can be left QUEUED/RUNNING if the scraper died mid-run or could not
 * reach the CRM. Compare open searches with their BullMQ job and close the ones
 * whose job is gone or failed, so the page does not wait (and poll) forever.
 * Queued jobs waiting for an offline scraper are left alone.
 */
async function reconcileOpenSearches() {
  const open = await prisma.prospectSearch.findMany({
    where: { status: { in: ["QUEUED", "RUNNING"] }, updatedAt: { lt: new Date(Date.now() - STALE_AFTER_MS) } },
    select: { id: true },
    take: 20,
  });
  if (!open.length) return;
  const queue = getProspectScrapeQueue();
  for (const { id } of open) {
    let state: string;
    let reason = "";
    try {
      const job = await withTimeout(queue.getJob(jobId(id)), "Checking the job");
      state = job ? await withTimeout(job.getState(), "Checking the job") : "missing";
      if (job?.failedReason) reason = `: ${job.failedReason}`;
    } catch {
      return; // Redis unreachable: leave everything as it is and try next time.
    }
    if (!["failed", "missing", "completed", "unknown"].includes(state)) continue;
    await prisma.prospectSearch.updateMany({
      where: { id, status: { in: ["QUEUED", "RUNNING"] } },
      data: {
        status: "FAILED",
        error: `The scraper stopped before finishing${reason}`.slice(0, 1000),
        finishedAt: new Date(),
      },
    });
  }
}

export async function getProspectSearches(): Promise<Result<{ searches: ProspectSearchRow[]; workerOnline: boolean }>> {
  const g = await guard();
  if ("error" in g) return { success: false, error: g.error as string };
  await reconcileOpenSearches();
  const searches = await prisma.prospectSearch.findMany({ orderBy: { createdAt: "desc" }, take: 25 });
  let workerOnline = false;
  try {
    workerOnline = (await withTimeout(getProspectScrapeQueue().getWorkersCount(), "Checking the scraper")) > 0;
  } catch {
    workerOnline = false;
  }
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
    const job = await withTimeout(getProspectScrapeQueue().getJob(jobId(id)), "Finding the job");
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
  sort: z.enum(["score", "newest", "reviews", "name"]).default("score"),
});

type Filters = z.infer<typeof filterSchema>;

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
  createdAt: true,
} satisfies Prisma.ProspectSelect;

type RowShape = Prisma.ProspectGetPayload<{ select: typeof rowSelect }>;
export type ProspectRow = Omit<RowShape, "createdAt"> & { createdAt: string };

function toRow(p: RowShape): ProspectRow {
  return { ...p, createdAt: p.createdAt.toISOString() };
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
  const [rows, total, cityRows, statusRows] = await Promise.all([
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
  ]);
  const counts: Record<string, number> = { NEW: 0, SHORTLISTED: 0, REJECTED: 0, CONVERTED: 0 };
  for (const r of statusRows) counts[r.status] = r._count._all;
  return {
    success: true,
    data: {
      rows: rows.map(toRow),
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
