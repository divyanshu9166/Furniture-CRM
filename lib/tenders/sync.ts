import "server-only";
import { prisma } from "@/lib/db";
import { notifyManagers } from "@/lib/notify";
import { escapeHtml } from "@/lib/billing/invoice-document";
import { fetchGemBids } from "@/lib/tenders/gem";
import { normalizeTenderKeywords, rateTender } from "@/lib/tenders/relevance";

export async function getTenderState() {
  return prisma.tenderRadarState.upsert({ where: { id: 1 }, update: {}, create: { id: 1 } });
}

export interface TenderSyncResult {
  checked: number;
  relevant: number;
  /** Newly opened bids we had not seen. */
  created: number;
  failed: string[];
}

/**
 * A run refreshes runningSince after every page; one GeM page can take about
 * three minutes of retries. Older than this means the run died.
 */
export const RUN_STALE_MS = 5 * 60_000;
const DAY = 86_400_000;

/** Fetch open furniture bids from GeM and store the relevant ones. */
export async function syncTenders(): Promise<TenderSyncResult> {
  const state = await getTenderState();
  // Claim the run so "Check now" and the schedule never overlap. `mine` is our
  // claim: only the run that still holds it may refresh or clear it.
  let mine = new Date();
  const claim = await prisma.tenderRadarState.updateMany({
    where: { id: 1, OR: [{ runningSince: null }, { runningSince: { lt: new Date(mine.getTime() - RUN_STALE_MS) } }] },
    data: { runningSince: mine, lastError: null },
  });
  if (!claim.count) throw new Error("A tender sync is already running.");
  const alive = async () => {
    const next = new Date();
    if (next.getTime() - mine.getTime() < 20_000) return;
    const { count } = await prisma.tenderRadarState.updateMany({ where: { id: 1, runningSince: mine }, data: { runningSince: next } });
    if (count) mine = next;
  };

  try {
    const firstRun = (await prisma.tender.count()) === 0;
    // Once a day read every open bid, because GeM extends closing dates of old
    // ones. In between, recent bids are enough (two days of overlap).
    const full = !state.lastSuccessAt || !state.lastFullAt || Date.now() - state.lastFullAt.getTime() > 0.8 * DAY;
    const since = full ? null : new Date(state.lastSuccessAt!.getTime() - 2 * DAY);
    const { bids, failed, truncated } = await fetchGemBids(normalizeTenderKeywords(state.keywords), { since, onPage: alive });

    const now = new Date();
    const fresh: Array<{ title: string; endDate: Date; department: string | null }> = [];
    let relevant = 0;
    for (const bid of bids) {
      if (bid.endDate <= now) continue;
      const rating = rateTender(bid.title);
      if (!rating.relevant) continue;
      relevant++;
      const externalId = `gem:${bid.id}`;
      const data = {
        bidNumber: bid.bidNumber,
        title: bid.title,
        quantity: bid.quantity,
        ministry: bid.ministry,
        department: bid.department,
        startDate: bid.startDate,
        endDate: bid.endDate,
        url: bid.url,
        highValue: bid.highValue,
        score: rating.score,
        matched: rating.matched,
      };
      // createMany + skipDuplicates tells us reliably whether this one is new.
      const { count } = await prisma.tender.createMany({ data: [{ externalId, ...data }], skipDuplicates: true });
      if (!count) await prisma.tender.update({ where: { externalId }, data });
      // New to us is not always new: after a changed word or a broken run, bids
      // that opened weeks ago turn up. Only announce the ones GeM just opened.
      else if (bid.startDate && now.getTime() - bid.startDate.getTime() < 3 * DAY) fresh.push(bid);
    }

    // The words may have been changed meanwhile; then this run did not cover the new ones.
    const current = await getTenderState();
    const sameWords = JSON.stringify(current.keywords) === JSON.stringify(state.keywords);
    const notes = [
      failed.length ? `GeM stopped answering for: ${failed.join(", ")}. The rest was saved.` : "",
      truncated.length ? `Only the newest 400 bids were read for: ${truncated.join(", ")}.` : "",
    ].filter(Boolean);
    await prisma.tenderRadarState.updateMany({
      where: { id: 1, runningSince: mine },
      data: {
        runningSince: null,
        // A partial run must not move the window forward past bids it never saw.
        ...(failed.length || !sameWords ? {} : { lastSuccessAt: now, ...(full ? { lastFullAt: now } : {}) }),
        lastError: notes.join(" ") || null,
      },
    });

    // The first run finds everything already open; that is a list, not news.
    if (fresh.length && !firstRun) await alertNewTenders(fresh);
    return { checked: bids.length, relevant, created: fresh.length, failed };
  } catch (error) {
    await prisma.tenderRadarState.updateMany({
      where: { id: 1, runningSince: mine },
      data: { runningSince: null, lastError: (error instanceof Error ? error.message : String(error)).slice(0, 500) },
    });
    throw error;
  }
}

/** At server start no run can be alive in this process: free a claim left by a crash. */
export async function clearDeadTenderRun() {
  await prisma.tenderRadarState.updateMany({ where: { id: 1 }, data: { runningSince: null } });
}

async function alertNewTenders(tenders: Array<{ title: string; endDate: Date; department: string | null }>) {
  const day = (d: Date) => d.toLocaleDateString("en-IN", { day: "numeric", month: "short", timeZone: "Asia/Kolkata" });
  const title = tenders.length === 1 ? "New furniture tender on GeM" : `${tenders.length} new furniture tenders on GeM`;
  const top = tenders.slice(0, 10);
  await notifyManagers({
    type: "new_tenders",
    title,
    subtitle: `${top[0].title.slice(0, 90)} (closes ${day(top[0].endDate)})`,
    href: "/tenders",
    metadata: { count: tenders.length },
    emailSubject: title,
    emailHtml: `<div style="font-family:Arial,sans-serif;max-width:600px"><h2>${title}</h2><ul>${top
      .map((t) => `<li style="margin-bottom:8px">${escapeHtml(t.title.slice(0, 160))}<br><small>${escapeHtml(t.department ?? "")} · closes ${day(t.endDate)}</small></li>`)
      .join("")}</ul><p>Open Tenders in the CRM to see them all.</p></div>`,
    whatsappText: `*${title}*\n\n${top.map((t) => `• ${t.title.slice(0, 100)} (closes ${day(t.endDate)})`).join("\n")}`,
  });
}
