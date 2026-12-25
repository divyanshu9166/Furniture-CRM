import { timingSafeEqual } from "node:crypto";

/** True when the request carries the shared x-api-secret (scraper service). */
export function isScraperRequest(req: { headers: Headers }) {
  const expected = process.env.CRM_API_SECRET;
  const got = req.headers.get("x-api-secret");
  if (!expected || !got) return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(got);
  return a.length === b.length && timingSafeEqual(a, b);
}
