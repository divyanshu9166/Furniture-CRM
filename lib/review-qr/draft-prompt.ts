/**
 * Pure helpers for the public Google-review QR page. No I/O here so the
 * prompt, cleanup and fallback logic can be unit tested.
 */

export const REVIEW_LANGUAGES = ["English", "Hindi", "Hinglish"] as const;
export type ReviewLanguage = (typeof REVIEW_LANGUAGES)[number];

export const DEFAULT_REVIEW_HIGHLIGHTS = [
  "Build quality",
  "On-time delivery",
  "Fair pricing",
  "Helpful staff",
  "Installation",
  "Customisation",
];

export const DEFAULT_REVIEW_PRODUCTS = [
  "School furniture",
  "College furniture",
  "Hospital furniture",
  "Office furniture",
  "Home furniture",
];

export const MAX_DRAFT_CHARS = 700;
const MAX_CHIP_CHARS = 40;
const MAX_CHIPS = 12;

export interface DraftOptions {
  product?: string | null;
  highlights?: string[];
  language?: ReviewLanguage;
}

export interface DraftContext {
  storeName: string;
  businessContext?: string | null;
  staffName?: string | null;
}

/** Parse an admin-configured chip list (JSON column) into clean, unique labels. */
export function normalizeChips(value: unknown, fallback: string[] = []): string[] {
  if (!Array.isArray(value)) return [...fallback];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== "string") continue;
    const label = item.replace(/\s+/g, " ").trim().slice(0, MAX_CHIP_CHARS);
    const key = label.toLowerCase();
    if (!label || seen.has(key)) continue;
    seen.add(key);
    out.push(label);
    if (out.length >= MAX_CHIPS) break;
  }
  return out;
}

/**
 * Keep only options the business actually offers, so a public caller cannot
 * smuggle arbitrary text into the prompt.
 */
export function sanitizeDraftOptions(
  raw: unknown,
  allowed: { products: string[]; highlights: string[] },
): Required<DraftOptions> {
  const input = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const pick = (list: string[], value: unknown) =>
    typeof value === "string" ? list.find((item) => item.toLowerCase() === value.trim().toLowerCase()) : undefined;

  const product = pick(allowed.products, input.product) ?? null;
  const highlights = Array.isArray(input.highlights)
    ? Array.from(new Set(input.highlights.map((h) => pick(allowed.highlights, h)).filter((h): h is string => Boolean(h)))).slice(0, 4)
    : [];
  const language = (REVIEW_LANGUAGES as readonly string[]).includes(String(input.language))
    ? (input.language as ReviewLanguage)
    : "English";
  return { product, highlights, language };
}

const LENGTHS = [
  "2 short sentences (about 25-35 words)",
  "3 sentences (about 40-55 words)",
  "4 sentences (about 55-75 words)",
];
const TONES = ["warm and grateful", "calm and matter-of-fact", "genuinely impressed but not over the top", "friendly and casual"];
const OPENINGS = [
  "start with what you bought",
  "start with how the experience felt overall",
  "start with one specific thing that stood out",
  "start with why you chose this business",
  "start with the end result in the room or building",
];

export function pickVariation(seed: number) {
  const n = Math.abs(Math.floor(seed));
  return {
    length: LENGTHS[n % LENGTHS.length],
    tone: TONES[Math.floor(n / 3) % TONES.length],
    opening: OPENINGS[Math.floor(n / 12) % OPENINGS.length],
  };
}

function languageRule(language: ReviewLanguage) {
  if (language === "Hindi") return "Write in simple, natural Hindi using Devanagari script.";
  if (language === "Hinglish")
    return "Write in natural Hinglish (Hindi words in Roman/English script, mixed with common English words), the way Indian customers type on their phone.";
  return "Write in simple, natural Indian English.";
}

export function buildReviewPrompt(ctx: DraftContext, opts: DraftOptions, seed: number): string {
  const v = pickVariation(seed);
  const language = opts.language ?? "English";
  const lines = [
    `You are helping a real customer of "${ctx.storeName}" put their own experience into words for a Google review.`,
    ctx.businessContext
      ? `Background about the business (for tone only, NOT what this customer bought): ${ctx.businessContext.slice(0, 400)}`
      : "",
    opts.product
      ? `The customer bought: ${opts.product}.`
      : "The customer did not say what they bought: refer to it only as 'furniture' or 'our order', never name specific items.",
    opts.highlights?.length ? `What the customer liked: ${opts.highlights.join(", ")}.` : "",
    ctx.staffName ? `The customer was helped by ${ctx.staffName}; you may mention them by first name once.` : "",
    "",
    "Rules:",
    `- Length: ${v.length}. Tone: ${v.tone}. To open, ${v.opening}.`,
    `- ${languageRule(language)}`,
    "- First person, as the customer. Sound like a normal person, not marketing copy.",
    "- Mention only the product and points given above. Do not invent prices, dates, quantities, names, places, buildings, events or any other facts about the customer.",
    "- No star ratings, no hashtags, no emojis, no quotation marks, no headings, no lists.",
    "- Do not use the words 'highly recommend' and do not start with 'I recently'.",
    "- Output only the review text.",
  ];
  return lines.filter((line, i, arr) => line !== "" || arr[i - 1] !== "").join("\n").trim();
}

/** Strip model chatter, markdown and wrapping quotes; cap the length. */
export function cleanDraft(raw: string): string {
  let text = String(raw ?? "").replace(/\r/g, "").trim();
  text = text.replace(/^(here(?:'s| is)[^:\n]*:|review:|draft:)\s*/i, "");
  text = text.replace(/[*_#`>]+/g, "");
  text = text.replace(/^["'“”‘’]+|["'“”‘’]+$/g, "").trim();
  text = text.replace(/\n{2,}/g, "\n").replace(/[ \t]+/g, " ").trim();
  if (text.length > MAX_DRAFT_CHARS) {
    const cut = text.slice(0, MAX_DRAFT_CHARS);
    const end = Math.max(cut.lastIndexOf(". "), cut.lastIndexOf("। "), cut.lastIndexOf("! "));
    text = end > 80 ? cut.slice(0, end + 1) : cut.trim();
  }
  return text;
}

/** Pick from `list` using successive "digits" of the seed. */
function pick<T>(list: T[], seed: number, slot: number): T {
  const step = [1, 7, 53, 389, 2851][slot] ?? 1;
  return list[Math.floor(seed / step) % list.length];
}

function joinList(items: string[], and: string) {
  return items.length > 1 ? `${items.slice(0, -1).join(", ")} ${and} ${items[items.length - 1]}` : items[0];
}

/**
 * A usable draft when the AI is unavailable. Combines sentence parts chosen
 * by the seed (hundreds of variants per language) so customers rarely get the
 * same text: Google filters out identical reviews.
 */
export function fallbackDraft(ctx: DraftContext, opts: DraftOptions, seed: number): string {
  const n = Math.abs(Math.floor(seed));
  const store = ctx.storeName || "this store";
  const item = opts.product ? opts.product.toLowerCase() : null;
  const liked = (opts.highlights ?? []).map((h) => h.toLowerCase());
  const staff = ctx.staffName?.split(" ")[0];

  if (opts.language === "Hinglish") {
    const a = pick(
      [
        `${store} se ${item ?? "furniture"} liya aur experience kaafi achha raha.`,
        `Humne ${store} se ${item ?? "furniture"} order kiya tha, sab smoothly ho gaya.`,
        `${store} ka kaam dekh ke khushi hui.`,
        `${item ? `${item} ke liye` : "Furniture ke liye"} ${store} sahi choice nikla.`,
      ],
      n, 0,
    );
    const b = liked.length
      ? pick([`Khaas taur pe ${joinList(liked, "aur")} bahut achhi lagi.`, `${joinList(liked, "aur")} mein koi complaint nahi.`, `Sabse achha laga ${joinList(liked, "aur")}.`], n, 1)
      : pick(["Quality achhi hai aur team ne poora support kiya.", "Finishing badhiya hai aur kaam time pe hua.", "Material strong hai, team bhi cooperative thi."], n, 1);
    const c = pick([staff ? `${staff} ji ka shukriya.` : "Team ka shukriya.", "Dobara bhi yahin se lenge.", "Recommend karenge.", ""], n, 2);
    return [a, b, c].filter(Boolean).join(" ");
  }

  if (opts.language === "Hindi") {
    const a = pick(
      [
        `${store} से ${item ?? "फर्नीचर"} लिया और अनुभव बहुत अच्छा रहा।`,
        `हमने ${store} से ${item ?? "फर्नीचर"} मंगवाया था, सब कुछ आराम से हो गया।`,
        `${store} का काम देखकर खुशी हुई।`,
        `${store} के साथ काम करना अच्छा अनुभव रहा।`,
      ],
      n, 0,
    );
    const b = liked.length
      ? pick([`खासकर ${joinList(liked, "और")} बहुत अच्छी लगी।`, `${joinList(liked, "और")} से हम संतुष्ट हैं।`], n, 1)
      : pick(["क्वालिटी अच्छी है और टीम ने पूरा सहयोग किया।", "फिनिशिंग बढ़िया है और काम समय पर हुआ।", "सामान मज़बूत है और टीम मददगार रही।"], n, 1);
    const c = pick([staff ? `${staff} जी का धन्यवाद।` : "पूरी टीम का धन्यवाद।", "आगे भी यहीं से लेंगे।", ""], n, 2);
    return [a, b, c].filter(Boolean).join(" ");
  }

  const a = pick(
    [
      `We bought ${item ?? "furniture"} from ${store} and the whole experience was smooth.`,
      `Got our ${item ?? "furniture"} from ${store} and we are happy with how it turned out.`,
      `Good experience with ${store}${item ? ` for our ${item}` : ""}.`,
      `Ordered ${item ?? "furniture"} from ${store} and it went well from start to finish.`,
      `Glad we went with ${store}${item ? ` for ${item}` : ""}.`,
    ],
    n, 0,
  );
  const b = liked.length
    ? pick(
        [
          `What stood out for us was the ${joinList(liked, "and")}.`,
          `Really liked the ${joinList(liked, "and")}.`,
          `The ${joinList(liked, "and")} felt just right for us.`,
        ],
        n, 1,
      )
    : pick(
        [
          "The quality is solid and the team was easy to work with.",
          "Finish is neat and everything was handled on time.",
          "Sturdy material and a helpful team.",
          "The team explained everything clearly and kept their word.",
        ],
        n, 1,
      );
  const c = pick(
    [staff ? `Thanks to ${staff} for the help.` : "Thanks to the whole team.", "Would happily come back.", "Will order again.", ""],
    n, 2,
  );
  return [a, b, c].filter(Boolean).join(" ");
}

/**
 * The link that opens the Google review box. An explicit "Ask for reviews"
 * link wins; otherwise build one from the place id. Null when not configured.
 */
export function buildGoogleReviewUrl(settings: {
  googleReviewUrl?: string | null;
  googlePlaceId?: string | null;
}): string | null {
  const url = settings.googleReviewUrl?.trim();
  if (url && isSafeGoogleReviewUrl(url)) return url;
  const placeId = settings.googlePlaceId?.trim();
  if (placeId && /^[A-Za-z0-9_-]{10,300}$/.test(placeId)) {
    return `https://search.google.com/local/writereview?placeid=${encodeURIComponent(placeId)}`;
  }
  return null;
}

// Google's own country domains only: google.com, google.co.in, google.com.au,
// google.de ... Anchored so lookalikes such as google.evil.com never match.
const GOOGLE_DOMAIN = String.raw`google\.(?:com|co\.[a-z]{2}|com\.[a-z]{2}|[a-z]{2})`;
const GOOGLE_REVIEW_HOSTS = [
  /^g\.page$/,
  /^maps\.app\.goo\.gl$/,
  /^goo\.gl$/,
  new RegExp(`^(?:www\\.|maps\\.|search\\.)?${GOOGLE_DOMAIN}$`),
];

/** Only https links on Google hosts may be used as the redirect target. */
export function isSafeGoogleReviewUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && GOOGLE_REVIEW_HOSTS.some((re) => re.test(url.hostname.toLowerCase()));
  } catch {
    return false;
  }
}

/** A Place ID looks like "ChIJ..."; accept a pasted Maps URL containing one too. */
export function extractPlaceId(value: string): string | null {
  const text = value.trim();
  if (!text) return null;
  const fromParam = text.match(/[?&](?:placeid|place_id)=([A-Za-z0-9_-]{10,300})/i);
  if (fromParam) return fromParam[1];
  if (/^[A-Za-z0-9_-]{10,300}$/.test(text)) return text;
  return null;
}
