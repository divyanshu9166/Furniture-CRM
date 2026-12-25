"use server";

import { after } from "next/server";
import { z } from "zod";
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { requireSection } from "@/lib/section-access";
import { RUN_STALE_MS, getTenderState, syncTenders } from "@/lib/tenders/sync";
import { normalizeTenderKeywords } from "@/lib/tenders/relevance";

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
} satisfies Prisma.TenderSelect;

export type TenderRow = Omit<Prisma.TenderGetPayload<{ select: typeof select }>, "startDate" | "endDate"> & {
  startDate: string | null;
  endDate: string;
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
      rows: rows.map((r) => ({ ...r, startDate: r.startDate?.toISOString() ?? null, endDate: r.endDate.toISOString() })),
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
