import "server-only";
import { randomBytes, randomInt } from "node:crypto";
import { prisma } from "@/lib/db";
import { geminiChat } from "@/lib/ai-agent/gemini";
import { checkPublicRateLimit } from "@/lib/public-request";
import {
  DEFAULT_REVIEW_HIGHLIGHTS,
  DEFAULT_REVIEW_PRODUCTS,
  buildGoogleReviewUrl,
  buildReviewPrompt,
  cleanDraft,
  fallbackDraft,
  normalizeChips,
  type DraftContext,
  type DraftOptions,
} from "@/lib/review-qr/draft-prompt";

export const REVIEW_QR_CODE_RE = /^[A-Za-z0-9]{6,32}$/;
// Paid Gemini calls allowed per QR code per hour.
const AI_DRAFTS_PER_CODE_PER_HOUR = Math.max(1, Number(process.env.REVIEW_AI_DRAFTS_PER_HOUR) || 120);
const CODE_ALPHABET = "abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789";

export function newReviewQrCode(length = 8): string {
  const bytes = randomBytes(length);
  return Array.from(bytes, (b) => CODE_ALPHABET[b % CODE_ALPHABET.length]).join("");
}

export interface PublicReviewQr {
  /** "qr" = printed code; "request" = a customer's personal link after delivery. */
  kind: "qr" | "request";
  id: number;
  code: string;
  ctx: DraftContext;
  products: string[];
  highlights: string[];
  logo: string | null;
  reviewUrl: string | null;
}

/** Everything the public page may know. Never return other settings. */
export async function loadPublicReviewQr(code: string): Promise<PublicReviewQr | null> {
  if (!REVIEW_QR_CODE_RE.test(code)) return null;
  const [qr, request, settings] = await Promise.all([
    prisma.reviewQr.findUnique({
      where: { code },
      select: { id: true, active: true, staff: { select: { name: true } } },
    }),
    prisma.reviewRequest.findUnique({ where: { token: code }, select: { id: true, itemName: true } }),
    prisma.storeSettings.findFirst({
      where: { id: 1 },
      select: {
        storeName: true,
        logo: true,
        googlePlaceId: true,
        googleReviewUrl: true,
        reviewContext: true,
        reviewHighlights: true,
        reviewProducts: true,
      },
    }),
  ]);
  const source = qr?.active ? qr : request;
  if (!source) return null;
  const isRequest = source === request;
  const highlights = normalizeChips(settings?.reviewHighlights);
  const products = normalizeChips(settings?.reviewProducts);
  return {
    kind: isRequest ? "request" : "qr",
    id: source.id,
    code,
    ctx: {
      storeName: settings?.storeName || "Furniture Store",
      businessContext: settings?.reviewContext || null,
      staffName: (!isRequest && qr?.staff?.name) || null,
    },
    // A personal link is about one delivered order, so there is nothing to choose.
    products: isRequest && request ? [request.itemName] : products.length ? products : DEFAULT_REVIEW_PRODUCTS,
    highlights: highlights.length ? highlights : DEFAULT_REVIEW_HIGHLIGHTS,
    logo: settings?.logo || null,
    reviewUrl: settings ? buildGoogleReviewUrl(settings) : null,
  };
}

/**
 * Caps paid Gemini calls per QR code per hour so
 * someone hammering one printed code cannot run up the AI bill. Over the cap,
 * customers still get a template draft.
 */
async function withinAiBudget(code: string) {
  const result = await checkPublicRateLimit(`review-qr:ai:${code}`, {
    limit: AI_DRAFTS_PER_CODE_PER_HOUR,
    windowMs: 3600_000,
  });
  return result.success;
}

/**
 * One fresh draft. Falls back to a template so the customer is never stuck.
 * `budgetMs` caps the total wait: a customer is standing there with their
 * phone.
 */
export async function generateReviewDraft(
  ctx: DraftContext,
  opts: DraftOptions,
  {
    budgetMs = 6_000,
    code,
    allowAi = true,
  }: {
    budgetMs?: number;
    /** QR code whose hourly AI budget this draft counts against. */
    code?: string;
    /** false = template only (caller is over its soft limit). */
    allowAi?: boolean;
  } = {},
): Promise<{ text: string; source: "ai" | "fallback" }> {
  const seed = randomInt(0, 1_000_000);
  if (!allowAi || (code && !(await withinAiBudget(code)))) {
    return { text: fallbackDraft(ctx, opts, seed), source: "fallback" };
  }
  const deadline = Date.now() + budgetMs;
  let lastError: unknown;
  // One retry: Gemini often answers 503 "high demand" for a moment.
  for (let attempt = 0; attempt < 2; attempt++) {
    const remaining = deadline - Date.now();
    if (remaining < 1_500) break;
    try {
      const raw = await geminiChat({
        prompt: buildReviewPrompt(ctx, opts, seed + attempt),
        maxTokens: 400,
        temperature: 0.7,
        topP: 0.95,
        timeoutMs: remaining,
      });
      const text = cleanDraft(raw);
      if (text.length >= 20) return { text, source: "ai" };
      lastError = new Error("draft too short");
    } catch (error) {
      lastError = error;
      // Timeouts, a missing key, quota (429) or a bad model (404) will not fix themselves in 400 ms.
      if (error instanceof Error && /timed out|not set|error (400|401|403|404|429)/i.test(error.message)) break;
      await new Promise((r) => setTimeout(r, 400));
    }
  }
  console.warn("[review-qr] AI draft failed, using fallback:", lastError instanceof Error ? lastError.message : lastError);
  return { text: fallbackDraft(ctx, opts, seed), source: "fallback" };
}

/** Best-effort statistics: never fails the customer's request. */
export async function trackReviewLink(qr: Pick<PublicReviewQr, "kind" | "id">, event: "open" | "draft" | "click") {
  try {
    if (qr.kind === "qr") {
      const field = { open: "scans", draft: "drafts", click: "clicks" }[event];
      await prisma.reviewQr.update({ where: { id: qr.id }, data: { [field]: { increment: 1 } } });
    } else if (event !== "draft") {
      const field = event === "open" ? "openedAt" : "clickedAt";
      await prisma.reviewRequest.updateMany({ where: { id: qr.id, [field]: null }, data: { [field]: new Date() } });
    }
  } catch (error) {
    console.warn(`[review-qr] could not count ${event}:`, error instanceof Error ? error.message : error);
  }
}
