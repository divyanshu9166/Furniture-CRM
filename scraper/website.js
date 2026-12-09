// Crawl an institution's own website (home + a few contact pages) for
// emails and phone numbers. Plain HTTP fetch, no browser.
import { lookup } from "node:dns/promises";
import net from "node:net";
import { extractFromHtml } from "./extract.js";

const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";
const MAX_BYTES = 1_500_000;
const TIMEOUT_MS = 12_000;
const MAX_PAGES = 4;
const FALLBACK_PATHS = ["/contact", "/contact-us", "/contactus", "/contact.html", "/contact-us.html"];
const SKIP_HOSTS = /(^|\.)(facebook|instagram|twitter|x|linkedin|youtube|google|goo|wa)\.(com|gl|me)$|(^|\.)justdial\.com$|(^|\.)sulekha\.com$/i;

function isPrivateIp(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split(".").map(Number);
    return (
      a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224
    );
  }
  const v6 = ip.toLowerCase();
  return v6 === "::1" || v6 === "::" || v6.startsWith("fc") || v6.startsWith("fd") || v6.startsWith("fe80") ||
    (v6.startsWith("::ffff:") && isPrivateIp(v6.slice(7)));
}

/** Only public http(s) hosts: never let a listing point the scraper at internal services. */
export async function isSafePublicUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (!/^https?:$/.test(url.protocol) || url.username || url.password) return false;
  if (url.port && !["80", "443", "8080"].includes(url.port)) return false;
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (!host.includes(".") || /\.(local|internal|lan)$/i.test(host)) return false;
  try {
    const addrs = net.isIP(host) ? [{ address: host }] : await lookup(host, { all: true });
    return addrs.length > 0 && addrs.every((a) => !isPrivateIp(a.address));
  } catch {
    return false;
  }
}

async function fetchHtml(url) {
  // Follow redirects by hand so every hop is checked.
  let current = url;
  for (let hop = 0; hop < 4; hop++) {
    if (!(await isSafePublicUrl(current))) return null;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    try {
      const res = await fetch(current, {
        redirect: "manual",
        signal: controller.signal,
        headers: { "User-Agent": USER_AGENT, Accept: "text/html,application/xhtml+xml", "Accept-Language": "en-IN,en;q=0.9" },
      });
      if (res.status >= 300 && res.status < 400 && res.headers.get("location")) {
        current = new URL(res.headers.get("location"), current).toString();
        continue;
      }
      if (!res.ok || !/text\/html|application\/xhtml/i.test(res.headers.get("content-type") || "")) return null;
      const reader = res.body?.getReader();
      if (!reader) return null;
      const chunks = [];
      let size = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > MAX_BYTES) {
          await reader.cancel();
          break;
        }
        chunks.push(value);
      }
      return { url: current, html: Buffer.concat(chunks.map((c) => Buffer.from(c))).toString("utf8") };
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }
  return null;
}

/** Returns { emails: string[], phones: string[] } found on the site. */
export async function crawlWebsite(website) {
  const result = { emails: new Set(), phones: new Set() };
  let start;
  try {
    start = new URL(/^https?:\/\//i.test(website) ? website : `https://${website}`);
  } catch {
    return { emails: [], phones: [] };
  }
  if (SKIP_HOSTS.test(start.hostname)) return { emails: [], phones: [] };

  const queue = [start.toString()];
  const seen = new Set();
  let pages = 0;
  let addedFallbacks = false;
  while (queue.length && pages < MAX_PAGES) {
    const next = queue.shift();
    if (seen.has(next)) continue;
    seen.add(next);
    const page = await fetchHtml(next);
    pages++;
    if (!page) continue;
    const found = extractFromHtml(page.html, page.url);
    found.emails.forEach((e) => result.emails.add(e));
    found.phones.forEach((p) => result.phones.add(p));
    for (const link of found.contactLinks.slice(0, 3)) if (!seen.has(link)) queue.push(link);
    if (!addedFallbacks && pages === 1 && !found.contactLinks.length) {
      addedFallbacks = true;
      const origin = new URL(page.url).origin;
      for (const p of FALLBACK_PATHS.slice(0, 2)) queue.push(origin + p);
    }
    // Enough to reach them: stop early and go easy on small school servers.
    if (result.emails.size >= 3) break;
  }
  return { emails: [...result.emails].slice(0, 8), phones: [...result.phones].slice(0, 8) };
}
