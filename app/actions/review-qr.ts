"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { prisma } from "@/lib/db";
import { requireSection } from "@/lib/section-access";
import { newReviewQrCode } from "@/lib/review-qr/service";
import { getReviewRequestTemplates, retryReviewRequest } from "@/lib/review-qr/requests";
import { SUGGESTED_REVIEW_TEMPLATE, reviewLinkBase } from "@/lib/review-qr/request-rules";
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

// ── WhatsApp request after delivery ─────────────────────────────────────────

export interface ReviewRequestRow {
  id: number;
  customerName: string;
  itemName: string;
  status: "SENDING" | "SENT" | "SKIPPED" | "FAILED";
  error: string | null;
  opened: boolean;
  clicked: boolean;
  createdAt: string;
}

export async function getReviewRequests(): Promise<
  Result<{
    enabled: boolean;
    template: string;
    delayHours: number;
    templates: { name: string; language: string; bodyText: string }[];
    suggestedTemplate: string;
    linkReady: boolean;
    lastError: string | null;
    counts: { sent: number; opened: number; clicked: number };
    rows: ReviewRequestRow[];
  }>
> {
  const denied = await guard();
  if (denied) return { success: false, error: denied };
  try {
    const [s, templates, failed, recent, sent, opened, clicked] = await Promise.all([
      prisma.storeSettings.findUnique({ where: { id: 1 } }),
      getReviewRequestTemplates(),
      // Failures need a decision, so they stay on top until sent.
      prisma.reviewRequest.findMany({ where: { status: "FAILED" }, orderBy: { createdAt: "desc" }, take: 50 }),
      prisma.reviewRequest.findMany({ where: { status: { not: "FAILED" } }, orderBy: { createdAt: "desc" }, take: 25 }),
      prisma.reviewRequest.count({ where: { status: "SENT" } }),
      prisma.reviewRequest.count({ where: { openedAt: { not: null } } }),
      prisma.reviewRequest.count({ where: { clickedAt: { not: null } } }),
    ]);
    return {
      success: true,
      data: {
        enabled: s?.reviewRequestEnabled ?? false,
        template: s?.reviewRequestTemplate ? `${s.reviewRequestTemplate}|${s.reviewRequestLanguage}` : "",
        delayHours: s?.reviewRequestDelayHours ?? 24,
        templates,
        suggestedTemplate: SUGGESTED_REVIEW_TEMPLATE,
        linkReady: reviewLinkBase() !== null,
        lastError: s?.reviewRequestEnabled ? s.reviewRequestLastError : null,
        counts: { sent, opened, clicked },
        rows: [...failed, ...recent].map((r) => ({
          id: r.id,
          customerName: r.customerName,
          itemName: r.itemName,
          status: r.status,
          error: r.error,
          opened: r.openedAt !== null,
          clicked: r.clickedAt !== null,
          createdAt: r.createdAt.toISOString(),
        })),
      },
    };
  } catch (error) {
    return fail(error, "Could not load review requests.");
  }
}

const requestSettingsSchema = z.object({
  enabled: z.boolean(),
  template: z.string().max(600),
  delayHours: z.number().int().min(1).max(168),
});

export async function saveReviewRequestSettings(input: unknown): Promise<Result> {
  const denied = await guard(true);
  if (denied) return { success: false, error: denied };
  const parsed = requestSettingsSchema.safeParse(input);
  if (!parsed.success) return { success: false, error: "Invalid settings" };
  const { enabled, template, delayHours } = parsed.data;
  try {
    const chosen = (await getReviewRequestTemplates()).find((t) => `${t.name}|${t.language}` === template);
    const s = await prisma.storeSettings.findUnique({ where: { id: 1 } });
    if (enabled) {
      if (!chosen) return { success: false, error: "Choose an approved WhatsApp template first." };
      if (!s || !buildGoogleReviewUrl(s)) return { success: false, error: "Add your Google review link first." };
      if (!reviewLinkBase()) {
        return { success: false, error: "Customers cannot open links yet: set NEXT_PUBLIC_APP_URL to your public https address." };
      }
    }
    const data = {
      reviewRequestEnabled: enabled,
      reviewRequestTemplate: chosen?.name ?? null,
      reviewRequestLanguage: chosen?.language ?? null,
      reviewRequestDelayHours: delayHours,
      reviewRequestLastError: null,
      // Switching on starts from now: old deliveries never get a surprise message.
      ...(enabled && !s?.reviewRequestEnabled ? { reviewRequestSince: new Date() } : {}),
    };
    await prisma.storeSettings.upsert({ where: { id: 1 }, update: data, create: { id: 1, ...data } });
    revalidatePath("/reviews");
    return { success: true, data: undefined };
  } catch (error) {
    return fail(error, "Could not save these settings.");
  }
}

export async function resendReviewRequest(id: number): Promise<Result<{ status: string; error: string | null }>> {
  const denied = await guard(true);
  if (denied) return { success: false, error: denied };
  if (!Number.isInteger(id) || id <= 0) return { success: false, error: "Invalid request" };
  try {
    return { success: true, data: await retryReviewRequest(id) };
  } catch (error) {
    return { success: false, error: error instanceof Error ? error.message : "Could not send the request." };
  }
}
