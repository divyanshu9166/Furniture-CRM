import "server-only";
import type { ProspectCategory } from "@prisma/client";
import { prisma } from "@/lib/db";
import { getProspectScrapeQueue } from "@/lib/queues/jobs";
import { buildMapsQuery } from "@/lib/prospects/normalize";

// Shared by the Prospects page ("Find prospects") and the weekly watches.

const QUEUE_TIMEOUT_MS = 8_000;
export const DAILY_SEARCH_LIMIT = Math.max(1, Number(process.env.PROSPECT_DAILY_SEARCH_LIMIT) || 40);

export function withQueueTimeout<T>(promise: Promise<T>, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} timed out: is Redis running?`)), QUEUE_TIMEOUT_MS);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

export function searchJobId(searchId: number) {
  return `prospect-search-${searchId}`;
}

/** Searches still allowed in the rolling 24 hours. */
export async function remainingSearches() {
  const since = new Date(Date.now() - 24 * 3600 * 1000);
  return DAILY_SEARCH_LIMIT - (await prisma.prospectSearch.count({ where: { createdAt: { gte: since } } }));
}

export async function isScraperOnline() {
  try {
    return (await withQueueTimeout(getProspectScrapeQueue().getWorkersCount(), "Checking the scraper")) > 0;
  } catch {
    return false;
  }
}

/** Create a search and hand it to the scraper. Throws (and marks it FAILED) if the queue is down. */
export async function queueSearch(input: {
  category: ProspectCategory;
  keyword: string;
  city: string;
  maxResults: number;
  createdById?: number | null;
  watchId?: number | null;
}) {
  const { category, keyword, city, maxResults, createdById = null, watchId = null } = input;
  const search = await prisma.prospectSearch.create({
    data: { category, keyword, city, maxResults, createdById, watchId },
  });
  try {
    await withQueueTimeout(
      getProspectScrapeQueue().add(
        "scrape",
        {
          searchId: search.id,
          query: buildMapsQuery(category, keyword, city),
          city,
          maxResults,
          // Weekly runs only open places the CRM has never seen.
          skipKnown: watchId !== null,
        },
        { jobId: searchJobId(search.id) },
      ),
      "Queueing the search",
    );
  } catch (error) {
    await prisma.prospectSearch.update({
      where: { id: search.id },
      data: { status: "FAILED", error: (error as Error).message, finishedAt: new Date() },
    });
    throw error;
  }
  return search;
}

const STALE_AFTER_MS = 2 * 60_000;

/**
 * A search can be left QUEUED/RUNNING if the scraper died mid-run or could not
 * reach the CRM. Compare open searches with their BullMQ job and close the ones
 * whose job is gone or failed, so the page does not wait (and poll) forever.
 * Queued jobs waiting for an offline scraper are left alone.
 */
export async function reconcileOpenSearches() {
  const open = await prisma.prospectSearch.findMany({
    where: { status: { in: ["QUEUED", "RUNNING"] }, updatedAt: { lt: new Date(Date.now() - STALE_AFTER_MS) } },
    select: { id: true },
    take: 100,
  });
  if (!open.length) return;
  const queue = getProspectScrapeQueue();
  for (const { id } of open) {
    let state: string;
    let reason = "";
    try {
      const job = await withQueueTimeout(queue.getJob(searchJobId(id)), "Checking the job");
      state = job ? await withQueueTimeout(job.getState(), "Checking the job") : "missing";
      if (job?.failedReason) reason = `: ${job.failedReason}`;
    } catch {
      return; // Redis unreachable: leave everything as it is and try next time.
    }
    if (!["failed", "missing", "completed", "unknown"].includes(state)) continue;
    await prisma.prospectSearch.updateMany({
      where: { id, status: { in: ["QUEUED", "RUNNING"] } },
      data: {
        status: "FAILED",
        error: `The scraper stopped before finishing${reason}`.slice(0, 1000),
        finishedAt: new Date(),
      },
    });
  }
}
