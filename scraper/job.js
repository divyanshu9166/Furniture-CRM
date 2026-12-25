// One prospect search: Google Maps → institution websites → CRM ingest API.
// Shared by the BullMQ worker (index.js) and local test runs.
import { BlockedError, scrapeMaps } from "./maps.js";
import { crawlWebsite } from "./website.js";
import { fetchKnownKeys, postIngest } from "./crm.js";

export const DAILY_PLACE_LIMIT = Math.max(1, Number(process.env.SCRAPER_DAILY_PLACE_LIMIT) || 600);
const BLOCK_COOLDOWN_HOURS = Math.max(1, Number(process.env.SCRAPER_BLOCK_COOLDOWN_HOURS) || 6);
const BATCH_SIZE = 5;
const COOLDOWN_KEY = "scraper:blocked-until";

function todayKey() {
  // Day boundary in India time.
  const ist = new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().slice(0, 10);
  return `scraper:places:${ist}`;
}

/** `connection` is an ioredis client (daily counter + block cooldown). */
export function createJobProcessor(connection) {
  return async function processJob(job) {
    const { searchId, query, maxResults, skipKnown = false } = job.data;
    const say = (m) => console.log(`[scraper] search ${searchId}: ${m}`);

    const blockedUntil = Number(await connection.get(COOLDOWN_KEY)) || 0;
    if (blockedUntil > Date.now()) {
      const mins = Math.ceil((blockedUntil - Date.now()) / 60000);
      await postIngest({
        searchId,
        status: "BLOCKED",
        error: `Google blocked the last search. Paused to protect the server: try again in about ${mins} minutes.`,
      });
      return;
    }

    const start = await postIngest({ searchId, status: "RUNNING" });
    if (start.cancelled) return say("cancelled before start");

    let batch = [];
    let cancelled = false;
    let limitHit = false;

    const flush = async () => {
      if (!batch.length) return;
      const places = batch;
      batch = [];
      const res = await postIngest({ searchId, places });
      if (res.cancelled) cancelled = true;
    };

    const shouldStop = async () => {
      if (cancelled) return true;
      const used = Number(await connection.get(todayKey())) || 0;
      if (used >= DAILY_PLACE_LIMIT) limitHit = true;
      return limitHit;
    };

    const onPlace = async (place) => {
      let emails = [];
      let phones = [];
      let siteText = "";
      if (place.website) {
        try {
          ({ emails, phones, text: siteText } = await crawlWebsite(place.website));
        } catch (error) {
          say(`website crawl failed for ${place.website}: ${error.message}`);
        }
      }
      batch.push({
        ...place,
        emails: emails.filter((e) => e.length <= 320).slice(0, 20),
        phones: phones.map((p) => p.trim()).filter((p) => p && p.length <= 60).slice(0, 20),
        siteText: siteText || null,
      });
      const key = todayKey();
      await connection.multi().incr(key).expire(key, 2 * 24 * 3600).exec();
      if (batch.length >= BATCH_SIZE) await flush();
    };

    if (await shouldStop()) {
      await postIngest({
        searchId,
        status: "DONE",
        partial: true,
        error: limitHit
          ? `Not started: daily limit of ${DAILY_PLACE_LIMIT} places reached. Try again tomorrow.`
          : null,
      });
      return;
    }

    try {
      const { scraped, known, missed, listComplete } = await scrapeMaps({
        query,
        maxResults,
        onPlace,
        shouldStop,
        knownKeys: skipKnown ? fetchKnownKeys : null,
        log: say,
      });
      await flush();
      say(`finished, ${scraped} places${cancelled ? " (cancelled)" : ""}`);
      await postIngest({
        searchId,
        status: "DONE",
        known,
        listComplete,
        // A page or two that will not open is normal; many means the list is incomplete.
        partial: limitHit || cancelled || missed > Math.max(2, (scraped + known) * 0.1),
        error: limitHit
          ? `Stopped early: daily limit of ${DAILY_PLACE_LIMIT} places reached. The rest can be searched tomorrow.`
          : scraped + known === 0
            ? "Google Maps returned no results for this search."
            : null,
      });
    } catch (error) {
      await flush().catch(() => {});
      if (error instanceof BlockedError) {
        await connection.set(COOLDOWN_KEY, String(Date.now() + BLOCK_COOLDOWN_HOURS * 3600 * 1000));
        say("blocked by Google");
        await postIngest({ searchId, status: "BLOCKED", error: error.message });
        return;
      }
      say(`failed: ${error.stack || error.message}`);
      await postIngest({ searchId, status: "FAILED", error: `Scraper error: ${error.message}`.slice(0, 900) }).catch(() => {});
      throw error;
    }
  };
}
