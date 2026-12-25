// Crawl an institution's own website (home + a few contact pages) for
// emails and phone numbers. Plain HTTP fetch, no browser.
import { lookup as dnsLookup } from "node:dns";
import { lookup } from "node:dns/promises";
import http from "node:http";
import https from "node:https";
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

/**
 * DNS lookup used by the actual connection: refuses private addresses, so a
 * hostname cannot pass isSafePublicUrl() and then re-resolve to an internal
 * IP for the real request (DNS rebinding).
 */
function guardedLookup(hostname, options, callback) {
  dnsLookup(hostname, { ...options, all: true }, (error, addresses) => {
    if (error) return callback(error);
    const list = Array.isArray(addresses) ? addresses : [{ address: addresses, family: options.family || 4 }];
    const safe = list.filter((a) => !isPrivateIp(a.address));
    if (!safe.length) return callback(new Error(`blocked private address for ${hostname}`));
    if (options.all) return callback(null, safe);
    return callback(null, safe[0].address, safe[0].family);
  });
}

function request(url) {
  return new Promise((resolve) => {
    const client = url.protocol === "https:" ? https : http;
    const req = client.request(
      url,
      {
        method: "GET",
        lookup: guardedLookup,
        timeout: TIMEOUT_MS,
        headers: {
          "User-Agent": USER_AGENT,
          Accept: "text/html,application/xhtml+xml",
          "Accept-Language": "en-IN,en;q=0.9",
          "Accept-Encoding": "identity",
        },
      },
      (res) => {
        const status = res.statusCode || 0;
        if (status >= 300 && status < 400 && res.headers.location) {
          res.resume();
          return resolve({ redirect: res.headers.location });
        }
        const type = String(res.headers["content-type"] || "");
        if (status < 200 || status >= 300 || !/text\/html|application\/xhtml/i.test(type)) {
          res.resume();
          return resolve(null);
        }
        const chunks = [];
        let size = 0;
        res.on("data", (chunk) => {
          size += chunk.length;
          if (size > MAX_BYTES) {
            res.destroy();
            return;
          }
          chunks.push(chunk);
        });
        const done = () => resolve({ html: Buffer.concat(chunks).toString("utf8") });
        res.on("end", done);
        res.on("close", done);
        res.on("error", () => resolve(chunks.length ? { html: Buffer.concat(chunks).toString("utf8") } : null));
      },
    );
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", () => resolve(null));
    req.end();
  });
}

async function fetchHtml(url) {
  // Follow redirects by hand so every hop is checked.
  let current = url;
  for (let hop = 0; hop < 4; hop++) {
    if (!(await isSafePublicUrl(current))) return null;
    const res = await request(new URL(current));
    if (!res) return null;
    if (res.redirect) {
      try {
        current = new URL(res.redirect, current).toString();
      } catch {
        return null;
      }
      continue;
    }
    return { url: current, html: res.html };
  }
  return null;
}

/** Maps sometimes wraps the website in google.com/url?q=...: use the real target. */
export function unwrapGoogleRedirect(value) {
  try {
    const url = new URL(/^https?:\/\//i.test(value) ? value : `https://${value}`);
    if (/(^|\.)google\.[a-z.]+$/i.test(url.hostname) && url.pathname === "/url") {
      const target = url.searchParams.get("q") || url.searchParams.get("url");
      if (target && /^https?:\/\//i.test(target)) return target;
    }
    return url.toString();
  } catch {
    return null;
  }
}

/** Returns { emails: string[], phones: string[], text: string } found on the site. */
export async function crawlWebsite(website) {
  const result = { emails: new Set(), phones: new Set() };
  const texts = [];
  let start;
  try {
    const unwrapped = unwrapGoogleRedirect(website);
    if (!unwrapped) return { emails: [], phones: [], text: "" };
    start = new URL(unwrapped);
  } catch {
    return { emails: [], phones: [], text: "" };
  }
  if (SKIP_HOSTS.test(start.hostname)) return { emails: [], phones: [], text: "" };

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
    // Up to 2500 characters per page, so one long page cannot crowd out the rest.
    if (found.text) texts.push(found.text.slice(0, 2500));
    // One contact page, then pages that describe the place (sorted that way).
    const info = found.contactLinks.filter((l) => !/contact|reach|touch|enquir/i.test(l));
    const contact = found.contactLinks.filter((l) => !info.includes(l));
    for (const link of [...contact.slice(0, 1), ...info.slice(0, 2)]) if (!seen.has(link)) queue.push(link);
    if (!addedFallbacks && pages === 1 && !found.contactLinks.length) {
      addedFallbacks = true;
      const origin = new URL(page.url).origin;
      for (const p of FALLBACK_PATHS.slice(0, 2)) queue.push(origin + p);
    }
  }
  return { emails: [...result.emails].slice(0, 8), phones: [...result.phones].slice(0, 8), text: texts.join("\n").slice(0, 7500) };
}
