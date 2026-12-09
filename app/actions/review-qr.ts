"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { prisma } from "@/lib/db";
import { requireSection } from "@/lib/section-access";
import { newReviewQrCode } from "@/lib/review-qr/service";
import {
  DEFAULT_REVIEW_HIGHLIGHTS,
  DEFAULT_REVIEW_PRODUCTS,
  buildGoogleReviewUrl,
  extractPlaceId,
  isSafeGoogleReviewUrl,
  normalizeChips,
} from "@/lib/review-qr/draft-prompt";

type Result<T = undefined> = { success: true; data: T } | { success: false; error: string };

async function guard(write = false): Promise<string | null> {
  try {
    const { user } = await requireSection("reviews");
    if (write && user.role === "STAFF") return "Only a manager or admin can change review QR settings.";
    return null;
  } catch (error) {
    return error instanceof Error && error.message === "Unauthorized"
      ? "Please sign in again."
      : "You do not have access to Reviews.";
  }
}

function fail(error: unknown, fallback: string): { success: false; error: string } {
  console.error("[review-qr]", error);
  return { success: false, error: fallback };
}

// ── Settings ────────────────────────────────────────────────────────────────

export async function getReviewQrSettings(): Promise<
  Result<{
    googlePlaceId: string;
    googleReviewUrl: string;
    reviewContext: string;
    reviewHighlights: string[];
    reviewProducts: string[];
    resolvedReviewUrl: string | null;
    canEdit: boolean;
  }>
> {
  const denied = await guard();
  if (denied) return { success: false, error: denied };
  const canEdit = !(await guard(true));
  try {
    const s = await prisma.storeSettings.findFirst({
      where: { id: 1 },
      select: {
        googlePlaceId: true,
        googleReviewUrl: true,
        reviewContext: true,
        reviewHighlights: true,
        reviewProducts: true,
      },
    });
    const highlights = normalizeChips(s?.reviewHighlights);
    const products = normalizeChips(s?.reviewProducts);
    return {
      success: true,
      data: {
        googlePlaceId: s?.googlePlaceId ?? "",
        googleReviewUrl: s?.googleReviewUrl ?? "",
        reviewContext: s?.reviewContext ?? "",
        reviewHighlights: highlights.length ? highlights : DEFAULT_REVIEW_HIGHLIGHTS,
        reviewProducts: products.length ? products : DEFAULT_REVIEW_PRODUCTS,
        resolvedReviewUrl: s ? buildGoogleReviewUrl(s) : null,
        canEdit,
      },
    };
  } catch (error) {
    return fail(error, "Could not load review settings.");
  }
}

const settingsSchema = z.object({
  googlePlaceId: z.string().max(400).default(""),
  googleReviewUrl: z.string().max(500).default(""),
  reviewContext: z.string().max(400).default(""),
  reviewHighlights: z.array(z.string()).max(20).default([]),
  reviewProducts: z.array(z.string()).max(20).default([]),
});

export async function saveReviewQrSettings(input: unknown): Promise<Result<{ resolvedReviewUrl: string | null }>> {
  const denied = await guard(true);
  if (denied) return { success: false, error: denied };
  const parsed = settingsSchema.safeParse(input);
  if (!parsed.success) return { success: false, error: parsed.error.issues[0]?.message ?? "Invalid settings" };

  const reviewUrl = parsed.data.googleReviewUrl.trim();
  if (reviewUrl && !isSafeGoogleReviewUrl(reviewUrl)) {
    return {
      success: false,
      error: "The review link must be an https Google link, e.g. https://g.page/r/XXXX/review",
    };
  }
  const placeRaw = parsed.data.googlePlaceId.trim();
  const placeId = placeRaw ? extractPlaceId(placeRaw) : null;
  if (placeRaw && !placeId) {
    return { success: false, error: "That does not look like a Google Place ID (it usually starts with ChIJ)." };
  }

  const data = {
    googlePlaceId: placeId,
    googleReviewUrl: reviewUrl || null,
    reviewContext: parsed.data.reviewContext.trim() || null,
    reviewHighlights: normalizeChips(parsed.data.reviewHighlights),
    reviewProducts: normalizeChips(parsed.data.reviewProducts),
  };
  try {
    const saved = await prisma.storeSettings.upsert({
      where: { id: 1 },
      update: data,
      create: { id: 1, ...data },
    });
    revalidatePath("/reviews");
    return { success: true, data: { resolvedReviewUrl: buildGoogleReviewUrl(saved) } };
  } catch (error) {
    return fail(error, "Could not save review settings.");
  }
}

// ── QR codes ────────────────────────────────────────────────────────────────

export interface ReviewQrRow {
  id: number;
  code: string;
  label: string;
  active: boolean;
  staffId: number | null;
  staffName: string | null;
  scans: number;
  drafts: number;
  clicks: number;
  createdAt: string;
}

export async function listReviewQrs(): Promise<Result<{ qrs: ReviewQrRow[]; staff: { id: number; name: string }[] }>> {
  const denied = await guard();
  if (denied) return { success: false, error: denied };
  try {
    const [qrs, staff] = await Promise.all([
      prisma.reviewQr.findMany({
        orderBy: { createdAt: "desc" },
        include: { staff: { select: { name: true } } },
      }),
      prisma.staff.findMany({
        where: { status: "Active" },
        select: { id: true, name: true },
        orderBy: { name: "asc" },
      }),
    ]);
    return {
      success: true,
      data: {
        qrs: qrs.map((q) => ({
          id: q.id,
          code: q.code,
          label: q.label,
          active: q.active,
          staffId: q.staffId,
          staffName: q.staff?.name ?? null,
          scans: q.scans,
          drafts: q.drafts,
          clicks: q.clicks,
          createdAt: q.createdAt.toISOString(),
        })),
        staff,
      },
    };
  } catch (error) {
    return fail(error, "Could not load review QR codes.");
  }
}

const qrSchema = z.object({
  label: z.string().trim().min(1, "Give the QR a name, e.g. Showroom counter").max(60),
  staffId: z.number().int().positive().nullable().optional(),
});

export async function createReviewQr(input: unknown): Promise<Result<{ id: number; code: string }>> {
  const denied = await guard(true);
  if (denied) return { success: false, error: denied };
  const parsed = qrSchema.safeParse(input);
  if (!parsed.success) return { success: false, error: parsed.error.issues[0]?.message ?? "Invalid QR" };
  try {
    for (let attempt = 0; attempt < 5; attempt++) {
      const code = newReviewQrCode();
      const exists = await prisma.reviewQr.findUnique({ where: { code }, select: { id: true } });
      if (exists) continue;
      const qr = await prisma.reviewQr.create({
        data: { code, label: parsed.data.label, staffId: parsed.data.staffId ?? null },
      });
      revalidatePath("/reviews");
      return { success: true, data: { id: qr.id, code: qr.code } };
    }
    return { success: false, error: "Could not create a unique code. Please try again." };
  } catch (error) {
    return fail(error, "Could not create the QR code.");
  }
}

const updateSchema = z.object({
  id: z.number().int().positive(),
  label: z.string().trim().min(1).max(60).optional(),
  active: z.boolean().optional(),
  staffId: z.number().int().positive().nullable().optional(),
});

export async function updateReviewQr(input: unknown): Promise<Result> {
  const denied = await guard(true);
  if (denied) return { success: false, error: denied };
  const parsed = updateSchema.safeParse(input);
  if (!parsed.success) return { success: false, error: parsed.error.issues[0]?.message ?? "Invalid update" };
  const { id, ...data } = parsed.data;
  try {
    await prisma.reviewQr.update({ where: { id }, data });
    revalidatePath("/reviews");
    return { success: true, data: undefined };
  } catch (error) {
    return fail(error, "Could not update the QR code.");
  }
}

export async function deleteReviewQr(id: number): Promise<Result> {
  const denied = await guard(true);
  if (denied) return { success: false, error: denied };
  if (!Number.isInteger(id) || id <= 0) return { success: false, error: "Invalid QR" };
  try {
    await prisma.reviewQr.delete({ where: { id } });
    revalidatePath("/reviews");
    return { success: true, data: undefined };
  } catch (error) {
    return fail(error, "Could not delete the QR code.");
  }
}
