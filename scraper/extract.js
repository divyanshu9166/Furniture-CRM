// Pure extraction helpers for institution websites and Google Maps pages.
// No network or browser here so everything can be unit tested.
import * as cheerio from "cheerio";

const EMAIL_RE = /[a-z0-9._%+-]{1,64}@[a-z0-9.-]{1,190}\.[a-z]{2,24}/gi;
const OBFUSCATED_RE =
  /([a-z0-9._%+-]{1,64})\s*(?:\[\s*at\s*\]|\(\s*at\s*\)|\{\s*at\s*\})\s*([a-z0-9-]{1,63}(?:(?:\s*\[\s*dot\s*\]\s*|\s*\(\s*dot\s*\)\s*|\.)[a-z0-9-]{1,63}){1,4})/gi;
const PHONE_RE = /(?:\+91[\s-]?|0091[\s-]?|\b0)?(?:[6-9]\d{4}[\s-]?\d{5}|\d{2,4}[\s-]\d{3,4}[\s-]?\d{3,4})\b/g;
const JUNK_EMAIL =
  /\.(png|jpe?g|gif|svg|webp|css|js|ico)$|@(example|domain|email|yourdomain|sentry|wixpress|sentry-next)\.|@2x\.|^(noreply|no-reply|donotreply)@|^[0-9a-f]{20,}@/i;

/** Decode Cloudflare "email protection" (data-cfemail hex). */
export function decodeCfEmail(hex) {
  if (!/^[0-9a-f]+$/i.test(hex) || hex.length < 4 || hex.length % 2) return null;
  const key = parseInt(hex.slice(0, 2), 16);
  let out = "";
  for (let i = 2; i < hex.length; i += 2) out += String.fromCharCode(parseInt(hex.slice(i, i + 2), 16) ^ key);
  return out;
}

export function normalizeEmail(raw) {
  const email = String(raw || "")
    .trim()
    .replace(/^mailto:/i, "")
    .split("?")[0]
    .replace(/^[^a-z0-9]+|[.,;:)>\]]+$/gi, "")
    .toLowerCase();
  if (!/^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,24}$/.test(email) || email.length > 254) return null;
  if (JUNK_EMAIL.test(email)) return null;
  return email;
}

function unique(list) {
  return [...new Set(list.filter(Boolean))];
}

export function emailsFromText(text) {
  const found = [];
  for (const m of String(text || "").matchAll(EMAIL_RE)) found.push(normalizeEmail(m[0]));
  for (const m of String(text || "").matchAll(OBFUSCATED_RE)) {
    const domain = m[2].replace(/\s*(?:\[\s*dot\s*\]|\(\s*dot\s*\)|\s+dot\s+)\s*/gi, ".").replace(/\s+/g, "");
    if (/\.[a-z]{2,24}$/i.test(domain)) found.push(normalizeEmail(`${m[1]}@${domain}`));
  }
  return unique(found);
}

export function phonesFromText(text) {
  const out = [];
  for (const m of String(text || "").matchAll(PHONE_RE)) {
    const digits = m[0].replace(/\D/g, "");
    // 10 digits (+ prefix) only; avoids pin codes, years and fax fragments.
    if (digits.length >= 10 && digits.length <= 13) out.push(m[0].trim());
  }
  return unique(out);
}

/**
 * Pull emails, phone numbers and WhatsApp numbers out of one HTML page, plus
 * same-site links that probably lead to contact details.
 */
export function extractFromHtml(html, pageUrl) {
  const $ = cheerio.load(html);
  const emails = [];
  const phones = [];
  const contactLinks = [];
  let base;
  try {
    base = new URL(pageUrl);
  } catch {
    base = null;
  }

  $("[data-cfemail]").each((_, el) => emails.push(normalizeEmail(decodeCfEmail($(el).attr("data-cfemail") || ""))));
  $("a[href]").each((_, el) => {
    const href = ($(el).attr("href") || "").trim();
    const text = $(el).text().replace(/\s+/g, " ").trim();
    if (/^mailto:/i.test(href)) {
      let target = href.replace(/^mailto:/i, "").split("?")[0];
      try {
        target = decodeURIComponent(target); // "%20info@x.org" → " info@x.org"
      } catch {
        // keep the raw value
      }
      for (const part of target.split(/[,;\s]+/)) emails.push(normalizeEmail(part));
      return;
    }
    if (/\/cdn-cgi\/l\/email-protection#([0-9a-f]+)/i.test(href)) {
      emails.push(normalizeEmail(decodeCfEmail(href.split("#")[1])));
      return;
    }
    if (/^tel:/i.test(href)) {
      phones.push(decodeURIComponent(href.replace(/^tel:/i, "")).trim());
      return;
    }
    const wa = href.match(/(?:wa\.me\/|api\.whatsapp\.com\/send\/?\?phone=|whatsapp:\/\/send\?phone=)\+?(\d{10,13})/i);
    if (wa) {
      phones.push(`+${wa[1].length === 10 ? `91${wa[1]}` : wa[1]}`);
      return;
    }
    if (base && /contact|reach[\s-]?us|get[\s-]?in[\s-]?touch|about|enquir|admission|facilit|infrastructure|campus|hostel/i.test(`${href} ${text}`)) {
      try {
        const url = new URL(href, base);
        if (url.hostname.replace(/^www\./, "") === base.hostname.replace(/^www\./, "") && /^https?:$/.test(url.protocol)) {
          url.hash = "";
          contactLinks.push(url.toString());
        }
      } catch {
        // ignore bad links
      }
    }
  });

  const title = $("title").first().text().replace(/\s+/g, " ").trim();
  const description = ($('meta[name="description"]').attr("content") || "").replace(/\s+/g, " ").trim();
  $("script, style, noscript, svg, template").remove();
  // Join text nodes with spaces: .text() glues "a@b.com" to the next element's words.
  const parts = [];
  $("body")
    .find("*")
    .addBack()
    .contents()
    .each((_, node) => {
      if (node.type === "text" && node.data) parts.push(node.data);
    });
  const text = parts.join(" ").replace(/\s+/g, " ");
  // Menus, headers and footers hold contacts but say nothing about the place.
  $("nav, header, footer, form, select, button, [class*='menu'], [id*='menu']").remove();
  const story = $("body")
    .find("h1, h2, h3, h4, p, li, td")
    .toArray()
    .map((el) => $(el).text().replace(/\s+/g, " ").trim())
    .filter((t) => t.length >= 15)
    .join(". ");
  emails.push(...emailsFromText(text));
  phones.push(...phonesFromText(text));

  // Contact pages first, then about/admissions.
  const rank = (u) => (/contact|reach|touch|enquir/i.test(u) ? 0 : 1);
  return {
    emails: unique(emails),
    phones: unique(phones),
    text: [title, description, story.length > 200 ? story : text].filter(Boolean).join(". ").trim(),
    contactLinks: unique(contactLinks).sort((a, b) => rank(a) - rank(b)),
  };
}

const PRIVATE_USE_RE = new RegExp("[" + String.fromCharCode(0xe000) + "-" + String.fromCharCode(0xf8ff) + "]", "g");

/** "Address: 12, MI Road, Jaipur" → "12, MI Road, Jaipur" */
export function stripLabel(value) {
  return String(value || "")
    .replace(/^\s*(address|phone|website|located in|plus code)\s*:\s*/i, "")
    .replace(PRIVATE_USE_RE, "") // Maps icon glyphs (Unicode private use area)
    .trim();
}

/** Parse "4.5" and "(1,234)" / "1,234 reviews" from a Maps rating block. */
export function parseRating(text) {
  const t = String(text || "").replace(/\s+/g, " ");
  const rating = t.match(/\b([0-5][.,]\d)\b/);
  const count = t.match(/\(([\d,.]+)\)/) || t.match(/([\d,.]+)\s+reviews?/i);
  return {
    rating: rating ? Number(rating[1].replace(",", ".")) : null,
    reviewCount: count ? Number(count[1].replace(/[,.]/g, "")) : null,
  };
}

/** Stable id for a place from its Maps URL. */
export function placeKeyFromUrl(url) {
  const s = String(url || "");
  const feature = s.match(/!1s(0x[0-9a-f]+:0x[0-9a-f]+)/i);
  if (feature) return feature[1].toLowerCase();
  const cid = s.match(/[?&]cid=(\d+)/);
  if (cid) return `cid:${cid[1]}`;
  const chij = s.match(/!19s(ChIJ[\w-]+)/);
  if (chij) return chij[1];
  return null;
}

export function isBlockedPage(url, bodyText) {
  return (
    /\/sorry\/|google\.com\/sorry/i.test(url) ||
    /unusual traffic from your computer network|detected unusual traffic|not a robot/i.test(bodyText || "")
  );
}
