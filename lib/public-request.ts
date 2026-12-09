/**
 * Helpers for unauthenticated (public) endpoints: client IP and a Redis-backed
 * fixed-window limiter that falls back to the in-memory limiter when Redis is
 * unreachable, so a Redis outage never takes a public page down.
 */
import { redis } from "@/lib/redis";
import { checkRateLimit, type RateLimitOptions, type RateLimitResult } from "@/lib/rate-limit";

/**
 * Client IP behind nginx. nginx appends the real peer address to
 * X-Forwarded-For, so the right-most entry is the one we can trust.
 */
export function getClientIp(headers: Headers): string {
  const realIp = headers.get("x-real-ip")?.trim();
  if (realIp) return realIp.slice(0, 64);
  const forwarded = headers.get("x-forwarded-for");
  if (forwarded) {
    const parts = forwarded.split(",").map((p) => p.trim()).filter(Boolean);
    const last = parts[parts.length - 1];
    if (last) return last.slice(0, 64);
  }
  return "unknown";
}

/** Resolve within `ms` or reject; ioredis queues commands forever while offline. */
export function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

export async function checkPublicRateLimit(
  key: string,
  { limit, windowMs }: RateLimitOptions,
): Promise<RateLimitResult> {
  const redisKey = `rl:${key}`;
  try {
    const results = await withTimeout(redis.multi().incr(redisKey).pttl(redisKey).exec(), 800);
    if (!results || results.some(([error]) => error)) throw new Error("redis multi failed");
    const count = Number(results[0][1]);
    let ttl = Number(results[1][1]);
    // No expiry yet (first hit, or a previous expire was lost): start the window.
    if (ttl < 0) {
      await withTimeout(redis.pexpire(redisKey, windowMs), 800);
      ttl = windowMs;
    }
    const reset = Date.now() + ttl;
    if (!count) throw new Error("empty redis reply");
    return { success: count <= limit, remaining: Math.max(0, limit - count), reset, limit };
  } catch {
    return checkRateLimit(key, { limit, windowMs });
  }
}
