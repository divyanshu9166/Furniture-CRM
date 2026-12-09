// Prospect scraper worker.
//
// Consumes "prospect-scrape" jobs queued by the CRM (Prospects page) and runs
// them one at a time; the search itself lives in job.js.
import { Worker } from "bullmq";
import IORedis from "ioredis";
import { assertCrmConfig } from "./crm.js";
import { DAILY_PLACE_LIMIT, createJobProcessor } from "./job.js";

const QUEUE = "prospect-scrape"; // keep in sync with lib/queues/jobs.ts
const REDIS_URL = process.env.REDIS_URL || "redis://localhost:6379";

assertCrmConfig();
const connection = new IORedis(REDIS_URL, { maxRetriesPerRequest: null, enableReadyCheck: false });

const worker = new Worker(QUEUE, createJobProcessor(connection), {
  connection,
  concurrency: 1,
  // One search can take several minutes; the lock is renewed while it runs.
  lockDuration: 120_000,
  // A stalled job (container killed mid-search) fails instead of silently
  // re-scraping; the CRM then marks the search failed (see getProspectSearches).
  maxStalledCount: 0,
});

worker.on("ready", () => console.log(`[scraper] waiting for jobs on "${QUEUE}" (daily limit ${DAILY_PLACE_LIMIT} places)`));
worker.on("failed", (job, error) => console.error(`[scraper] job ${job?.id} failed: ${error.message}`));
worker.on("error", (error) => console.error("[scraper] worker error:", error.message));

async function shutdown(signal) {
  console.log(`[scraper] ${signal}: finishing current job and exiting`);
  // Give the running search a moment to finish, but never hang the shutdown.
  await Promise.race([worker.close().catch(() => {}), new Promise((r) => setTimeout(r, 45_000))]);
  await connection.quit().catch(() => {});
  process.exit(0);
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
