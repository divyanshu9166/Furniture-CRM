/**
 * lib/queues/growth-worker.ts
 *
 * Scheduled sales jobs, one BullMQ queue, one at a time (times in India):
 *   prospect-watches  02:30 daily   queue weekly Google Maps searches that are due
 *   tenders           07:30 & 15:30 read new furniture bids from GeM
 *   review-requests   every hour    WhatsApp review link after delivery (10 am - 7 pm)
 *
 *   catch-up          a minute after the server starts: anything missed while it was down
 *
 * Every job is a no-op until switched on in the CRM.
 */
import { createGrowthWorker, getGrowthQueue } from "./jobs";
import { runDueWatches } from "@/lib/prospects/watch";
import { sendDueReviewRequests } from "@/lib/review-qr/requests";
import { clearDeadTenderRun, getTenderState, syncTenders } from "@/lib/tenders/sync";

const TZ = "Asia/Kolkata";
const SCHEDULE = [
  { name: "prospect-watches", pattern: "30 2 * * *" },
  { name: "tenders", pattern: "30 7,15 * * *" },
  { name: "review-requests", pattern: "15 * * * *" },
] as const;

export async function runGrowthJob(name: string) {
  if (name === "prospect-watches") return runDueWatches();
  if (name === "tenders") return (await getTenderState()).enabled ? syncTenders() : { skipped: "off" };
  if (name === "review-requests") return sendDueReviewRequests();
  if (name === "catch-up") {
    const watches = await runDueWatches().catch((e) => ({ error: (e as Error).message }));
    const { enabled, lastSuccessAt } = await getTenderState();
    const missed = enabled && (!lastSuccessAt || Date.now() - lastSuccessAt.getTime() > 20 * 3_600_000);
    return { watches, tenders: missed ? await syncTenders() : "up to date" };
  }
  throw new Error(`Unknown job ${name}`);
}

let started = false;

export function startGrowthWorker() {
  if (started) return;
  started = true;

  const worker = createGrowthWorker(async (job) => {
    const result = await runGrowthJob(job.name);
    console.log(`[growth] ${job.name}:`, JSON.stringify(result));
  });
  worker.on("failed", (job, err) => console.error(`[growth] ${job?.name} failed:`, err?.message));
  worker.on("error", (err) => console.error("[growth] worker error:", err?.message));

  // Nothing can be syncing in a server that has just started.
  clearDeadTenderRun().catch((err) => console.error("[growth] could not reset the tender run:", err?.message));

  const queue = getGrowthQueue();
  for (const { name, pattern } of SCHEDULE) {
    // Idempotent: a restart updates the schedule instead of adding another.
    queue
      .upsertJobScheduler(name, { pattern, tz: TZ }, { name, data: {} })
      .catch((err) => console.error(`[growth] scheduling ${name} failed:`, err?.message));
  }
  // A schedule only fires while the server is up; make up for a missed slot.
  queue
    .add("catch-up", {}, { jobId: "catch-up", delay: 60_000, removeOnComplete: true, removeOnFail: true })
    .catch((err) => console.error("[growth] catch-up failed to queue:", err?.message));
}
