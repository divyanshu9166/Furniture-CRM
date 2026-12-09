import "server-only";
import { createHash, randomBytes, randomInt } from "node:crypto";
import { prisma } from "@/lib/db";
import { redis } from "@/lib/redis";
import { geminiChat } from "@/lib/ai-agent/gemini";
import { checkPublicRateLimit, withTimeout } from "@/lib/public-request";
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
const POOL_SIZE = 6;
// Bump when the prompt changes so pooled drafts written with the old prompt retire.
const PROMPT_VERSION = 2;
// Paid Gemini calls allowed per QR code per hour (live drafts + pool refills).
const AI_DRAFTS_PER_CODE_PER_HOUR = Math.max(1, Number(process.env.REVIEW_AI_DRAFTS_PER_HOUR) || 120);
const POOL_TTL_SECONDS = 7 * 24 * 3600;
const REDIS_TIMEOUT_MS = 800;

const CODE_ALPHABET = "abcdefghjkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789";

export function newReviewQrCode(length = 8): string {
  const bytes = randomBytes(length);
  return Array.from(bytes, (b) => CODE_ALPHABET[b % CODE_ALPHABET.length]).join("");
}

export interface PublicReviewQr {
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
  const [qr, settings] = await Promise.all([
    prisma.reviewQr.findUnique({
      where: { code },
      select: { id: true, code: true, active: true, staff: { select: { name: true } } },
    }),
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
  if (!qr || !qr.active) return null;
  const highlights = normalizeChips(settings?.reviewHighlights);
  const products = normalizeChips(settings?.reviewProducts);
  return {
    id: qr.id,
    code: qr.code,
    ctx: {
      storeName: settings?.storeName || "Furniture Store",
      businessContext: settings?.reviewContext || null,
      staffName: qr.staff?.name || null,
    },
    products: products.length ? products : DEFAULT_REVIEW_PRODUCTS,
    highlights: highlights.length ? highlights : DEFAULT_REVIEW_HIGHLIGHTS,
    logo: settings?.logo || null,
    reviewUrl: settings ? buildGoogleReviewUrl(settings) : null,
  };
}

/**
 * Caps paid Gemini calls per QR code per hour (live drafts + pool refills), so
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
 * phone (live), while the background pool refill can afford to wait longer.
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
        temperature: 0.95,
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

// ── Pre-generated pool for the default (no options) draft ────────────────────
// The key includes a hash of the business context so editing settings or the
// QR's staff member naturally retires the old pool.

function poolKey(qr: PublicReviewQr) {
  const hash = createHash("sha1").update(JSON.stringify([PROMPT_VERSION, qr.ctx])).digest("hex").slice(0, 12);
  return `review-qr:pool:${qr.code}:${hash}`;
}

/**
 * Pop a ready draft, or generate one when the pool is empty or Redis is down.
 * `allowAi: false` (caller over its soft limit) still serves pooled drafts.
 */
export async function takeDefaultDraft(qr: PublicReviewQr, { allowAi = true }: { allowAi?: boolean } = {}) {
  try {
    const pooled = await withTimeout(redis.lpop(poolKey(qr)), REDIS_TIMEOUT_MS);
    if (pooled) return { text: pooled, source: "ai" as const };
  } catch {
    // Redis unavailable: generate live.
  }
  return generateReviewDraft(qr.ctx, {}, { code: qr.code, allowAi });
}

// Delete the lock only if we still own it (it may have expired and been retaken).
const RELEASE_LOCK = `if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("del", KEYS[1]) else return 0 end`;

/** Top the pool back up. Safe to call often: a lock prevents pile-ups. */
export async function refillDraftPool(qr: PublicReviewQr) {
  const key = poolKey(qr);
  const lockKey = `review-qr:refill:${qr.code}`;
  const token = randomBytes(12).toString("hex");
  try {
    // Longer than a full refill (POOL_SIZE drafts x 30 s budget).
    const locked = await withTimeout(redis.set(lockKey, token, "EX", 300, "NX"), REDIS_TIMEOUT_MS);
    if (locked !== "OK") return;
    try {
      const size = await withTimeout(redis.llen(key), REDIS_TIMEOUT_MS);
      for (let i = size; i < POOL_SIZE; i++) {
        const draft = await generateReviewDraft(qr.ctx, {}, { budgetMs: 30_000, code: qr.code });
        // Only pool real AI drafts; templates are cheap to make live.
        if (draft.source !== "ai") break;
        await withTimeout(redis.rpush(key, draft.text), REDIS_TIMEOUT_MS);
      }
      await withTimeout(redis.expire(key, POOL_TTL_SECONDS), REDIS_TIMEOUT_MS);
    } finally {
      await withTimeout(redis.eval(RELEASE_LOCK, 1, lockKey, token), REDIS_TIMEOUT_MS).catch(() => undefined);
    }
  } catch (error) {
    console.warn("[review-qr] pool refill skipped:", error instanceof Error ? error.message : error);
  }
}

export async function bumpReviewQrCounter(id: number, field: "scans" | "drafts" | "clicks") {
  try {
    await prisma.reviewQr.update({ where: { id }, data: { [field]: { increment: 1 } } });
  } catch (error) {
    console.warn(`[review-qr] could not count ${field}:`, error instanceof Error ? error.message : error);
  }
}
