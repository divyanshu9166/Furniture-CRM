/**
 * Pure helpers for scraped prospects: Indian phone classification, address
 * parsing, email cleanup and the "premium bulk buyer" score.
 */

export type PhoneType = "MOBILE" | "LANDLINE" | "UNKNOWN";

export interface ParsedPhone {
  /** 10 digits for Indian numbers (no 0 / 91 prefix); other digits otherwise. */
  digits: string;
  type: PhoneType;
  /** Meta / wa.me format: 91XXXXXXXXXX. Only for mobiles. */
  whatsapp: string | null;
}

/**
 * Google Maps shows Indian mobiles as "098290 12345" / "+91 98290 12345" and
 * landlines as "0141 234 5678" / "079 2658 1234". STD codes can start with 6-8
 * (Ahmedabad 79, Bengaluru 80), so the digit grouping is used when present.
 */
export function parseIndianPhone(raw: string | null | undefined): ParsedPhone | null {
  if (!raw) return null;
  const text = String(raw).trim();
  let digits = text.replace(/\D/g, "");
  if (!digits) return null;

  if (/^1800\d{6,7}$|^1860\d{7}$/.test(digits)) return { digits, type: "LANDLINE", whatsapp: null };

  let hadTrunkZero = false;
  if (digits.startsWith("0091")) digits = digits.slice(4);
  else if (digits.length === 12 && digits.startsWith("91")) digits = digits.slice(2);
  if (digits.length === 11 && digits.startsWith("0")) {
    digits = digits.slice(1);
    hadTrunkZero = true;
  }
  if (digits.length !== 10) {
    return digits.length >= 6 && digits.length <= 15 ? { digits, type: "UNKNOWN", whatsapp: null } : null;
  }

  // Look at the first group as written, minus +91 / trunk 0.
  const rawDigitCount = text.replace(/\D/g, "").length;
  const hasCountryCode = rawDigitCount === 12 || rawDigitCount === 14;
  const groups = (hasCountryCode ? text.replace(/^(\+|00)?\s*91[\s-]*/, "") : text)
    .replace(/^\(?0(?=\d)/, "")
    .split(/[\s-]+/)
    .filter(Boolean);
  const firstGroupLen = groups.length > 1 ? groups[0].replace(/\D/g, "").length : 0;

  let type: PhoneType;
  if (firstGroupLen >= 2 && firstGroupLen <= 4) {
    // "0141 234 5678": a 2-4 digit STD code.
    type = "LANDLINE";
  } else if (!/^[6-9]/.test(digits)) {
    type = "LANDLINE";
  } else if (hadTrunkZero && firstGroupLen === 0) {
    // "07926581235" could be an Ahmedabad landline (STD 79) or a mobile
    // written with a trunk 0: never guess WhatsApp for it.
    type = "UNKNOWN";
  } else {
    type = "MOBILE";
  }

  return { digits, type, whatsapp: type === "MOBILE" ? `91${digits}` : null };
}

/**
 * Pick the primary number. Numbers shown on Google Maps (`trusted`) win over
 * numbers crawled from the website, then mobiles over landlines.
 */
export function choosePhones(
  trusted: Array<string | null | undefined>,
  extra: Array<string | null | undefined> = [],
) {
  const seen = new Set<string>();
  const parsed: Array<ParsedPhone & { trusted: boolean }> = [];
  const add = (list: Array<string | null | undefined>, isTrusted: boolean) => {
    for (const raw of list) {
      const p = parseIndianPhone(raw);
      if (!p || seen.has(p.digits)) continue;
      seen.add(p.digits);
      parsed.push({ ...p, trusted: isTrusted });
    }
  };
  add(trusted, true);
  add(extra, false);
  const rank = (p: ParsedPhone & { trusted: boolean }) =>
    (p.trusted ? 0 : 10) + (p.type === "MOBILE" ? 0 : p.type === "LANDLINE" ? 1 : 2);
  parsed.sort((a, b) => rank(a) - rank(b));
  const [primary, ...rest] = parsed;
  return {
    phone: primary?.digits ?? null,
    phoneType: (primary?.type ?? "UNKNOWN") as PhoneType,
    altPhones: rest.map((p) => p.digits).slice(0, 8),
  };
}

const EMAIL_RE = /^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,24}$/;
const JUNK_EMAIL = [
  /\.(png|jpe?g|gif|svg|webp|css|js)$/,
  /@(example|domain|email|yourdomain|sentry|wixpress|sentry-next)\./,
  /@2x\./,
  /^(noreply|no-reply|donotreply|postmaster|webmaster|abuse)@/,
  /@sentry\.io$/,
  /^[0-9a-f]{20,}@/,
];

export function cleanEmails(values: Array<string | null | undefined>, limit = 6): string[] {
  const out: string[] = [];
  for (const raw of values) {
    if (typeof raw !== "string") continue;
    const email = raw
      .trim()
      .replace(/^mailto:/i, "")
      .split("?")[0]
      .replace(/[.,;:)>\]]+$/, "")
      .toLowerCase();
    if (email.length > 254 || !EMAIL_RE.test(email)) continue;
    if (JUNK_EMAIL.some((re) => re.test(email))) continue;
    if (!out.includes(email)) out.push(email);
    if (out.length >= limit) break;
  }
  return out;
}

const STATES = [
  "Andhra Pradesh", "Arunachal Pradesh", "Assam", "Bihar", "Chhattisgarh", "Goa", "Gujarat", "Haryana",
  "Himachal Pradesh", "Jharkhand", "Karnataka", "Kerala", "Madhya Pradesh", "Maharashtra", "Manipur",
  "Meghalaya", "Mizoram", "Nagaland", "Odisha", "Punjab", "Rajasthan", "Sikkim", "Tamil Nadu", "Telangana",
  "Tripura", "Uttar Pradesh", "Uttarakhand", "West Bengal", "Delhi", "Jammu and Kashmir", "Ladakh",
  "Chandigarh", "Puducherry", "Andaman and Nicobar Islands", "Dadra and Nagar Haveli and Daman and Diu",
  "Lakshadweep",
];

export function parseAddress(address: string | null | undefined, fallbackCity?: string | null) {
  const text = address ?? "";
  const pincode = text.match(/\b[1-9]\d{2}\s?\d{3}\b/)?.[0]?.replace(/\s/g, "") ?? null;
  const state = STATES.find((s) => new RegExp(`\\b${s.replace(/ /g, "\\s+")}\\b`, "i").test(text)) ?? null;
  let city = fallbackCity?.trim() || null;
  if (pincode) {
    // "..., Jaipur, Rajasthan 302017" → the part before the state / pincode.
    const parts = text.split(",").map((p) => p.trim());
    // Maps often inserts "Jaipur Nagar Nigam Area" / "Mumbai Suburban" before the state: skip those.
    const idx = parts.findIndex((p) => p.includes(pincode) || (state ? p.includes(state) : false));
    for (let i = idx - 1; i >= 0 && i >= idx - 3; i--) {
      const candidate = parts[i].replace(/\d+/g, "").trim();
      if (!candidate || candidate.length > 40) continue;
      if (/nigam|municipal|corporation|\barea\b|district|division|suburban|tehsil|road|marg|nagar|sector|street|lane|colony|vihar|\brd\b/i.test(candidate)) continue;
      city = candidate;
      break;
    }
  }
  return { pincode, state, city };
}

const PREMIUM_HINTS = [
  /international/i, /\bglobal\b/i, /\bworld school\b/i, /\bpublic school\b/i, /\bcbse\b/i, /\bicse\b/i, /\bib\b/i,
  /\buniversity\b/i, /\binstitute of\b/i, /medical college/i, /engineering college/i, /group of (institutions|colleges)/i,
  /multi[\s-]?speciality/i, /super[\s-]?speciality/i, /\bcampus\b/i, /\bresidential\b/i, /\bapollo\b/i,
  /\bfortis\b/i, /\bmanipal\b/i, /\baiims\b/i, /\bnarayana\b/i, /\bmedanta\b/i, /\bdps\b/i, /\bkendriya\b/i,
  /\bhospital & research\b/i, /\bresearch (centre|center|institute)\b/i,
];
const SMALL_HINTS = [/\bcoaching\b/i, /\btuition/i, /\bplay ?school\b/i, /\bpre[\s-]?school\b/i, /\bclinic\b/i, /\bdaycare\b/i, /\bclasses\b/i];

export interface ScoreInput {
  name: string;
  mapsCategory?: string | null;
  rating?: number | null;
  reviewCount?: number | null;
  website?: string | null;
  emails?: string[];
  phoneType?: PhoneType;
}

/** 0-100. Higher = bigger, better-reachable institution (likely bulk buyer). */
export function scoreProspect(p: ScoreInput): number {
  let score = 0;
  const reviews = Math.max(0, p.reviewCount ?? 0);
  score += Math.min(30, Math.round(Math.log10(reviews + 1) * 12));
  if ((p.rating ?? 0) >= 4) score += 5;
  if ((p.rating ?? 0) >= 4.5) score += 3;
  if (p.website) score += 10;
  if (p.emails?.length) score += 15;
  if (p.phoneType === "MOBILE") score += 15;
  else if (p.phoneType === "LANDLINE") score += 7;
  const text = `${p.name} ${p.mapsCategory ?? ""}`;
  const premium = PREMIUM_HINTS.filter((re) => re.test(text)).length;
  score += Math.min(22, premium * 11);
  if (SMALL_HINTS.some((re) => re.test(text))) score -= 15;
  return Math.max(0, Math.min(100, score));
}

export const CATEGORY_QUERIES: Record<"SCHOOL" | "COLLEGE" | "HOSPITAL", string> = {
  SCHOOL: "schools",
  COLLEGE: "colleges",
  HOSPITAL: "hospitals",
};

/** The text typed into Google Maps for a search. */
export function buildMapsQuery(category: keyof typeof CATEGORY_QUERIES | "CUSTOM", keyword: string, city: string) {
  const what = keyword.trim() || (category === "CUSTOM" ? "" : CATEGORY_QUERIES[category]);
  return `${what} in ${city.trim()}`.replace(/\s+/g, " ").trim();
}
