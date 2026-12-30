"use server";

import { after } from "next/server";
import { z } from "zod";
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { requireSection } from "@/lib/section-access";
import { RUN_STALE_MS, getTenderState, syncTenders } from "@/lib/tenders/sync";
import { normalizeTenderKeywords } from "@/lib/tenders/relevance";
import { fetchGemDocument, hasBidDocument } from "@/lib/tenders/gem";
import { cleanSummary, summarizeBidPdf } from "@/lib/tenders/summary";
import type { TenderSummary } from "@/lib/tenders/summary-facts";

type Result<T = undefined> = { success: true; data: T } | { success: false; error: string };

async function guard(): Promise<string | null> {
  try {
    const { user } = await requireSection("tenders");
    return user.role === "STAFF" ? "Only a manager or admin can use Tenders." : null;
  } catch (error) {
    return error instanceof Error && error.message === "Unauthorized" ? "Please sign in again." : "You do not have access to Tenders.";
  }
}

const filterSchema = z.object({
  page: z.number().int().min(1).default(1),
  q: z.string().trim().max(100).default(""),
  status: z.enum(["OPEN", "NEW", "INTERESTED", "APPLIED", "IGNORED"]).default("OPEN"),
  sort: z.enum(["best", "closing", "newest"]).default("best"),
});

const PAGE_SIZE = 30;

const select = {
  id: true,
  bidNumber: true,
  title: true,
  quantity: true,
  ministry: true,
  department: true,
  startDate: true,
  endDate: true,
  url: true,
  highValue: true,
  score: true,
  matched: true,
  status: true,
  summary: true,
} satisfies Prisma.TenderSelect;

export type TenderRow = Omit<Prisma.TenderGetPayload<{ select: typeof select }>, "startDate" | "endDate" | "summary"> & {
  startDate: string | null;
  endDate: string;
  summary: TenderSummary | null;
  /** False when the bid's link is a web page, so there is no PDF to read. */
  hasDocument: boolean;
};

export async function getTenders(input: unknown): Promise<
  Result<{
    rows: TenderRow[];
    total: number;
    pageSize: number;
    counts: Record<string, number>;
    radar: { enabled: boolean; running: boolean; keywords: string[]; lastSuccessAt: string | null; lastError: string | null };
  }>
> {
  const denied = await guard();
  if (denied) return { success: false, error: denied };
  const parsed = filterSchema.safeParse(input ?? {});
  if (!parsed.success) return { success: false, error: "Invalid filters" };
  const f = parsed.data;
  const now = new Date();
  const where: Prisma.TenderWhereInput = {
    // Bids being worked on stay visible after closing; the rest drop off.
    ...(f.status === "OPEN"
      ? { status: { in: ["NEW", "INTERESTED"] }, endDate: { gt: now } }
      : f.status === "NEW"
        ? { status: "NEW", endDate: { gt: now } }
        : { status: f.status }),
    ...(f.q
      ? {
          OR: (["title", "bidNumber", "ministry", "department"] as const).map((key) => ({
            [key]: { contains: f.q, mode: "insensitive" as const },
          })),
        }
      : {}),
  };
  const orderBy: Prisma.TenderOrderByWithRelationInput[] =
    f.sort === "closing"
      ? [{ endDate: "asc" }]
      : f.sort === "newest"
        ? [{ startDate: { sort: "desc", nulls: "last" } }, { id: "desc" }]
        : [{ score: "desc" }, { endDate: "asc" }];
  const [rows, total, fresh, grouped, state] = await Promise.all([
    prisma.tender.findMany({ where, orderBy, skip: (f.page - 1) * PAGE_SIZE, take: PAGE_SIZE, select }),
    prisma.tender.count({ where }),
    prisma.tender.count({ where: { status: "NEW", endDate: { gt: now } } }),
    prisma.tender.groupBy({ by: ["status"], _count: { _all: true } }),
    getTenderState(),
  ]);
  const counts: Record<string, number> = { INTERESTED: 0, APPLIED: 0, IGNORED: 0 };
  for (const g of grouped) counts[g.status] = g._count._all;
  counts.NEW = fresh;
  return {
    success: true,
    data: {
      rows: rows.map((r) => ({
        ...r,
        startDate: r.startDate?.toISOString() ?? null,
        endDate: r.endDate.toISOString(),
        summary: cleanSummary(r.summary),
        hasDocument: hasBidDocument(r.url),
      })),
      total,
      pageSize: PAGE_SIZE,
      counts,
      radar: {
        enabled: state.enabled,
        running: Boolean(state.runningSince && state.runningSince > new Date(now.getTime() - RUN_STALE_MS)),
        keywords: normalizeTenderKeywords(state.keywords),
        lastSuccessAt: state.lastSuccessAt?.toISOString() ?? null,
        lastError: state.lastError,
      },
    },
  };
}

/** Bids being read right now, so two clicks do not pay for the same document twice. */
const reading = new Map<number, Promise<Result<TenderSummary>>>();

function readError(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  if (/GeM/.test(message)) return "GeM did not send the PDF. Try again in a minute.";
  if (/GEMINI_API_KEY/.test(message)) return "AI is not set up: add GEMINI_API_KEY on the server.";
  if (/error 429/.test(message)) return "The AI limit is used up for now. Try again later.";
  if (/error 50[03]|timed out/.test(message)) return "AI is busy right now. Try again in a minute.";
  return "AI could not read this document. Open the PDF instead.";
}

async function readBid(id: number, url: string): Promise<Result<TenderSummary>> {
  try {
    const summary = await summarizeBidPdf(await fetchGemDocument(url));
    await prisma.tender.updateMany({ where: { id }, data: { summary, summaryAt: new Date() } });
    return { success: true, data: summary };
  } catch (error) {
    console.warn(`[tenders] summary of ${url} failed:`, error instanceof Error ? error.message : error);
    return { success: false, error: readError(error) };
  }
}

/** The saved summary of a bid, reading its PDF the first time (or `again`). */
export async function summarizeTender(id: number, again = false): Promise<Result<TenderSummary>> {
  const denied = await guard();
  if (denied) return { success: false, error: denied };
  if (!Number.isInteger(id)) return { success: false, error: "Invalid tender" };
  const tender = await prisma.tender.findUnique({ where: { id }, select: { url: true, summary: true } });
  if (!tender) return { success: false, error: "Tender not found" };
  const saved = again === true ? null : cleanSummary(tender.summary);
  if (saved) return { success: true, data: saved };
  if (!hasBidDocument(tender.url)) return { success: false, error: "This bid has several schedules. Open it on GeM to read them." };
  let run = reading.get(id);
  if (!run) {
    run = readBid(id, tender.url).finally(() => reading.delete(id));
    reading.set(id, run);
  }
  return run;
}

export async function setTenderStatus(id: number, status: unknown): Promise<Result> {
  const denied = await guard();
  if (denied) return { success: false, error: denied };
  const parsed = z.enum(["NEW", "INTERESTED", "APPLIED", "IGNORED"]).safeParse(status);
  if (!Number.isInteger(id) || !parsed.success) return { success: false, error: "Invalid status" };
  await prisma.tender.updateMany({ where: { id }, data: { status: parsed.data } });
  return { success: true, data: undefined };
}

export async function saveTenderRadar(input: unknown): Promise<Result> {
  const denied = await guard();
  if (denied) return { success: false, error: denied };
  const parsed = z
    .object({ enabled: z.boolean().optional(), keywords: z.array(z.string().max(60)).max(20).optional() })
    .safeParse(input);
  if (!parsed.success) return { success: false, error: "Invalid settings" };
  const { enabled, keywords } = parsed.data;
  await getTenderState();
  await prisma.tenderRadarState.update({
    where: { id: 1 },
    data: {
      ...(enabled === undefined ? {} : { enabled }),
      // New words must look at every open bid, not only the last two days.
      ...(keywords ? { keywords: normalizeTenderKeywords(keywords), lastSuccessAt: null, lastFullAt: null } : {}),
    },
  });
  return { success: true, data: undefined };
}

/** Starts a sync and returns at once: GeM is slow, the page polls for the result. */
export async function startTenderSync(): Promise<Result> {
  const denied = await guard();
  if (denied) return { success: false, error: denied };
  const state = await getTenderState();
  if (state.runningSince && state.runningSince > new Date(Date.now() - RUN_STALE_MS)) {
    return { success: false, error: "GeM is already being checked." };
  }
  after(async () => {
    try {
      console.log("[tenders] sync:", JSON.stringify(await syncTenders()));
    } catch (error) {
      console.error("[tenders] sync failed:", error instanceof Error ? error.message : error);
    }
  });
  return { success: true, data: undefined };
}
