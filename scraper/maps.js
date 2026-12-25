// Google Maps search scraper (Playwright / Chromium).
//
// Google changes its Maps markup from time to time. Every selector lives in
// SELECTORS below so a layout change is a one-place fix. The scraper is slow on
// purpose (random pauses, one search at a time) and stops when Google shows a
// CAPTCHA / "unusual traffic" page instead of trying to get around it.
import { createHash } from "node:crypto";
import { chromium } from "playwright";
import { isBlockedPage, parseRating, placeKeyFromUrl, stripLabel } from "./extract.js";

export const SELECTORS = {
  feed: 'div[role="feed"]',
  resultLink: 'div[role="feed"] a[href*="/maps/place/"]',
  endOfList: "text=/reached the end of the list/i",
  title: "h1",
  titlePreferred: "h1.DUwDvf",
  category: 'button.DkEaL, button[jsaction*="category"]',
  address: 'button[data-item-id="address"]',
  phone: 'button[data-item-id^="phone:tel:"]',
  website: 'a[data-item-id="authority"]',
  ratingBlock: "div.F7nice",
  ratingStars: 'span[role="img"][aria-label*="star"]',
  reviewsLabel: 'div.F7nice span[aria-label*="review"], button[aria-label*="review"]',
  consentReject: 'button:has-text("Reject all"), form[action*="consent"] button:has-text("Reject")',
};

const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

export class BlockedError extends Error {
  constructor(message = "Google is asking for a CAPTCHA (unusual traffic). Scraping paused; try again in a few hours.") {
    super(message);
    this.name = "BlockedError";
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rand = (min, max) => Math.floor(min + Math.random() * (max - min));

async function assertNotBlocked(page) {
  const text = await page.locator("body").innerText({ timeout: 5000 }).catch(() => "");
  if (isBlockedPage(page.url(), text)) throw new BlockedError();
}

async function handleConsent(page) {
  if (!/consent\.google\./.test(page.url())) return;
  // Choose the privacy-preserving option.
  const button = page.locator(SELECTORS.consentReject).first();
  if (await button.count()) {
    await Promise.all([page.waitForURL(/google\.[a-z.]+\/maps/, { timeout: 30_000 }).catch(() => {}), button.click()]);
  }
}

async function collectResultLinks(page, maxResults, shouldStop, log) {
  const links = new Map();
  let stagnant = 0;
  let complete = false;
  // Google can pause between batches: about 15-20 quiet seconds before giving up.
  while (links.size < maxResults && stagnant < 9) {
    if (await shouldStop()) break;
    const hrefs = await page.$$eval(SELECTORS.resultLink, (as) => as.map((a) => a.href)).catch(() => []);
    const before = links.size;
    for (const href of hrefs) {
      const key = placeKeyFromUrl(href) || href.split("?")[0];
      if (!links.has(key)) links.set(key, href);
    }
    stagnant = links.size === before ? stagnant + 1 : 0;
    if (await page.locator(SELECTORS.endOfList).count().catch(() => 0)) {
      complete = true;
      break;
    }
    await page.$eval(SELECTORS.feed, (el) => el.scrollBy(0, el.scrollHeight)).catch(() => {});
    await sleep(rand(1200, 2400));
    await assertNotBlocked(page);
  }
  complete ||= links.size >= maxResults;
  log(`collected ${links.size} result links${complete ? "" : " (list may be incomplete)"}`);
  return { links: [...links.values()].slice(0, maxResults), complete };
}

async function readPlace(page) {
  return page.evaluate((S) => {
    const q = (s) => document.querySelector(s);
    const text = (el) => (el ? (el.textContent || "").trim() : "");
    const phoneEl = q(S.phone);
    const addressEl = q(S.address);
    const websiteEl = q(S.website);
    return {
      name: text(q(S.titlePreferred)) || text(q(S.title)),
      category: text(q(S.category)),
      address: (addressEl && (addressEl.getAttribute("aria-label") || addressEl.textContent)) || "",
      phoneLabel: (phoneEl && (phoneEl.getAttribute("aria-label") || phoneEl.textContent)) || "",
      phoneTel: phoneEl ? (phoneEl.getAttribute("data-item-id") || "").replace(/^phone:tel:/, "") : "",
      website: websiteEl ? websiteEl.href : "",
      ratingText: text(q(S.ratingBlock)),
      ratingAria: (q(S.ratingStars) && q(S.ratingStars).getAttribute("aria-label")) || "",
      reviewsAria: (q(S.reviewsLabel) && q(S.reviewsLabel).getAttribute("aria-label")) || "",
    };
  }, SELECTORS);
}

async function scrapePlace(page, href) {
  await page.goto(href, { waitUntil: "domcontentloaded", timeout: 45_000 });
  await assertNotBlocked(page);
  await page.waitForSelector(SELECTORS.title, { timeout: 20_000 });
  // Detail buttons render a moment after the title.
  await page.waitForSelector('[data-item-id]', { timeout: 6_000 }).catch(() => {});
  const raw = await readPlace(page);
  if (!raw.name) return null;

  const fromBlock = parseRating(raw.ratingText);
  const fromAria = parseRating(`${raw.ratingAria} ${raw.reviewsAria}`);
  const address = stripLabel(raw.address);
  const url = page.url();
  const placeKey =
    placeKeyFromUrl(url) ||
    placeKeyFromUrl(href) ||
    `h:${createHash("sha1").update(`${raw.name}|${address}`.toLowerCase()).digest("hex").slice(0, 24)}`;

  return {
    placeKey,
    name: raw.name.slice(0, 300),
    mapsCategory: raw.category || null,
    phone: stripLabel(raw.phoneLabel) || raw.phoneTel || null,
    website: raw.website || null,
    address: address || null,
    rating: fromBlock.rating ?? fromAria.rating,
    reviewCount: fromBlock.reviewCount ?? fromAria.reviewCount,
    mapsUrl: url.split("?")[0].slice(0, 2000),
  };
}

/**
 * Search Maps and call onPlace(place) for each result, one at a time.
 * shouldStop() is checked between places (cancellation / daily cap).
 * knownKeys(keys), when given, returns the Set of places to skip.
 * Returns { scraped, known, missed, listComplete }: missed = places whose page
 * failed twice; listComplete = Google showed the whole list.
 */
export async function scrapeMaps({ query, maxResults, onPlace, knownKeys = null, shouldStop = async () => false, log = () => {} }) {
  const browser = await chromium.launch({
    headless: process.env.SCRAPER_HEADLESS !== "false",
    args: ["--no-sandbox", "--disable-dev-shm-usage"],
  });
  try {
    const context = await browser.newContext({
      locale: "en-IN",
      timezoneId: "Asia/Kolkata",
      viewport: { width: 1366, height: 900 },
      userAgent: USER_AGENT,
    });
    // Skip heavy assets: faster and lighter on bandwidth.
    await context.route("**/*", (route) =>
      ["image", "media", "font"].includes(route.request().resourceType()) ? route.abort() : route.continue(),
    );
    const page = await context.newPage();
    const url = `https://www.google.com/maps/search/${encodeURIComponent(query)}?hl=en&gl=in`;
    log(`opening ${url}`);
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 60_000 });
    await handleConsent(page);
    await assertNotBlocked(page);

    const found = await Promise.race([
      page.waitForSelector(SELECTORS.feed, { timeout: 25_000 }).then(() => "feed"),
      page.waitForSelector(SELECTORS.titlePreferred, { timeout: 25_000 }).then(() => "place"),
    ]).catch(() => null);
    await assertNotBlocked(page);

    let links;
    let listComplete = true;
    if (found === "feed") ({ links, complete: listComplete } = await collectResultLinks(page, maxResults, shouldStop, log));
    else if (found === "place") links = [page.url()];
    else {
      log("no results on the page");
      return { scraped: 0, known: 0, missed: 0, listComplete: false };
    }

    let known = 0;
    if (knownKeys) {
      const seen = await knownKeys(links.map(placeKeyFromUrl).filter(Boolean));
      const unseen = links.filter((href) => !seen.has(placeKeyFromUrl(href)));
      known = links.length - unseen.length;
      links = unseen;
      log(`${known} already in the CRM, ${links.length} to open`);
    }

    const detail = await context.newPage();
    let scraped = 0;
    let missed = 0;
    const queue = links.map((href) => ({ href, retry: false }));
    while (queue.length) {
      const { href, retry } = queue.shift();
      if (await shouldStop()) break;
      try {
        const place = await scrapePlace(detail, href);
        if (place) {
          scraped++;
          await onPlace(place);
        }
      } catch (error) {
        // Blocked pages and CRM ingest failures stop the run; only one broken place page is skipped.
        if (error instanceof BlockedError || error.ingest) throw error;
        log(`${retry ? "skipped a place" : "will retry a place"}: ${error.message}`);
        if (retry) missed++;
        else queue.push({ href, retry: true });
      }
      await sleep(rand(1500, 3500));
    }
    return { scraped, known, missed, listComplete };
  } finally {
    await browser.close().catch(() => {});
  }
}
