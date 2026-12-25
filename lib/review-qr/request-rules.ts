/** Pure rules for WhatsApp review requests. */

interface TemplateShape {
  body_text: string;
  category?: string | null;
  header_type: string | null;
  header_content: string | null;
  buttons: unknown;
}

const variables = (text: string | null | undefined) =>
  [...new Set(Array.from(text?.matchAll(/\{\{\s*([^{}]+?)\s*\}\}/g) ?? [], (m) => m[1].trim()))].sort();

/** The sender fills {{1}} (name) and {{2}} (link) in the body, and nothing else. */
export function isReviewRequestTemplate(t: TemplateShape) {
  return (
    (t.category ?? "").toUpperCase() !== "AUTHENTICATION" &&
    variables(t.body_text).join() === "1,2" &&
    (!t.header_type || ["none", "text"].includes(t.header_type.toLowerCase())) &&
    variables(t.header_content).length === 0 &&
    variables(JSON.stringify(t.buttons ?? null)).length === 0
  );
}

/** Text to paste when creating the template in Meta. Variables may not start or end the body. */
export const SUGGESTED_REVIEW_TEMPLATE =
  "Namaste {{1}}, aapka furniture deliver ho gaya hai. Aapka experience kaisa raha? Yahan se apna Google review likh sakte hain: {{2}} Aapke 1 minute se humein bahut madad milegi.";

/**
 * Is this failure about our WhatsApp account or template (every other customer
 * would fail the same way) rather than about this one customer?
 */
export function isAccountProblem(result: { skipped?: boolean; error?: string; errorCode?: number }) {
  if (result.skipped) return true; // WhatsApp is not configured
  const code = result.errorCode;
  if (code === undefined) return !/contact phone invalid|contact not found/i.test(result.error ?? "");
  return (
    [0, 2, 3, 4, 10, 190, 368, 80007, 130429, 131005, 131016, 131031, 131042, 131045, 131048, 131057, 133010].includes(code) ||
    (code >= 200 && code < 300) ||
    (code >= 132000 && code < 133000)
  );
}

/** Last 10 digits: how two spellings of one Indian number are compared. */
export function phoneKey(phone: string) {
  return phone.replace(/\D/g, "").slice(-10);
}

/** Name used after "Namaste". Whole name: the first word of "Delhi Public School" or "Dr. Rao" is not a name. */
export function greetingName(name: string) {
  return name.replace(/\s+/g, " ").trim().slice(0, 60) || "Sir/Madam";
}

/** 10:00-18:59 in India. */
export function withinSendingHours(now: Date) {
  const hour = new Date(now.getTime() + 5.5 * 3_600_000).getUTCHours();
  return hour >= 10 && hour < 19;
}

/** Public base for links sent to customers; null when it would not open on their phone. */
export function reviewLinkBase(value = process.env.NEXT_PUBLIC_APP_URL): string | null {
  try {
    const url = new URL((value ?? "").trim());
    if (url.protocol !== "https:" || !url.hostname.includes(".")) return null;
    return url.origin;
  } catch {
    return null;
  }
}
