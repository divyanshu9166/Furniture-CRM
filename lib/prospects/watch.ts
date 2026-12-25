import "server-only";
import type { ProspectCategory } from "@prisma/client";
import { prisma } from "@/lib/db";
import { notifyManagers } from "@/lib/notify";
import { escapeHtml } from "@/lib/billing/invoice-document";
import { queueSearch, reconcileOpenSearches, remainingSearches } from "@/lib/prospects/search-queue";

const DAY = 86_400_000;
// Google Maps lists at most ~120 places per search: ask for all of them, so a
// school that was merely ranked low last week is not mistaken for a new one.
export const WATCH_MAX_RESULTS = 120;
// The sweep runs once a night, so "a week later" must fall just before it.
const NEXT_RUN_MS = 6.5 * DAY;
/** Places with more reviews than this have clearly been around for a while. */
export const ESTABLISHED_REVIEWS = 25;

/** A first-seen place counts as an arrival only if its reviews do not show an old institution. */
export function looksNew(reviewCount: number | null | undefined) {
  return (reviewCount ?? 0) <= ESTABLISHED_REVIEWS;
}

export async function runDueWatches(now = new Date()) {
  // A run the scraper never finished would otherwise block its watch for good.
  await reconcileOpenSearches();
  const due = await prisma.prospectWatch.findMany({
    where: {
      active: true,
      nextRunAt: { lte: now },
      searches: { none: { status: { in: ["QUEUED", "RUNNING"] } } },
    },
    orderBy: { nextRunAt: "asc" },
    take: 50,
  });
  // Leave room for searches people start by hand.
  let budget = Math.floor((await remainingSearches()) / 2);
  let queued = 0;
  for (const watch of due) {
    if (budget <= 0) break;
    // Claim it: retry tomorrow unless the run completes (see finishWatchRun).
    const claim = await prisma.prospectWatch.updateMany({
      where: { id: watch.id, active: true, nextRunAt: watch.nextRunAt },
      data: { nextRunAt: new Date(now.getTime() + 0.9 * DAY) },
    });
    if (!claim.count) continue;
    await queueSearch({
      category: watch.category,
      keyword: watch.keyword,
      city: watch.city,
      maxResults: WATCH_MAX_RESULTS,
      watchId: watch.id,
    });
    queued++;
    budget--;
  }
  return { due: due.length, queued };
}

/**
 * Called once when a watch's search finishes. The first complete run becomes
 * the baseline; later runs flag what they found first and alert the managers.
 */
export async function finishWatchRun(search: {
  id: number;
  watchId: number;
  partial: boolean;
  /** Google showed the end of the list (or the maximum), so nothing was left out. */
  listComplete: boolean;
  foundCount: number;
  newCount: number;
}) {
  const watch = await prisma.prospectWatch.findUnique({ where: { id: search.watchId } });
  if (!watch) return;
  // An empty or cut-short run proves nothing: keep tomorrow's retry.
  if (search.partial || search.foundCount === 0) return;
  // A list that stopped loading early is no baseline: the rest would look new next
  // week. Try again tomorrow, until a night brings nothing we did not already have.
  if (!watch.baselineAt && !search.listComplete && search.newCount > 0) return;

  const now = new Date();
  await prisma.prospectWatch.update({
    where: { id: watch.id },
    data: { nextRunAt: new Date(now.getTime() + NEXT_RUN_MS), ...(watch.baselineAt ? {} : { baselineAt: now }) },
  });
  if (!watch.baselineAt) return;

  // A run that was cut short earlier may have left first-seen places behind; include them.
  const candidates = await prisma.prospect.findMany({
    where: {
      search: { watchId: watch.id },
      createdAt: { gt: watch.baselineAt },
      newArrivalAt: null,
      status: { in: ["NEW", "SHORTLISTED"] },
    },
    select: { id: true, name: true, city: true, phone: true, reviewCount: true },
    orderBy: { score: "desc" },
  });
  const arrivals = candidates.filter((p) => looksNew(p.reviewCount));
  if (!arrivals.length) return;
  await prisma.prospect.updateMany({ where: { id: { in: arrivals.map((p) => p.id) } }, data: { newArrivalAt: now } });

  const what = watchLabel(watch);
  const title =
    arrivals.length === 1 ? `First seen this week: ${arrivals[0].name}` : `${arrivals.length} institutions first seen this week`;
  await notifyManagers({
    type: "new_prospects",
    title,
    subtitle: `${what}: could be newly opened. Check before calling.`,
    href: "/prospects?new=1",
    metadata: { watchId: watch.id, count: arrivals.length },
    emailSubject: `${title} (${what})`,
    emailHtml: `<div style="font-family:Arial,sans-serif;max-width:600px"><h2>${escapeHtml(title)}</h2><p>${escapeHtml(what)}. These were not on Google Maps results in earlier weeks, so some may be newly opened.</p><ul>${arrivals
      .slice(0, 15)
      .map((p) => `<li>${escapeHtml(p.name)}${p.phone ? ` · ${escapeHtml(p.phone)}` : ""}</li>`)
      .join("")}</ul></div>`,
    whatsappText: `*${title}*\n${what}\n\n${arrivals.slice(0, 15).map((p) => `• ${p.name}`).join("\n")}`,
  });
}

const CATEGORY_PLURAL: Record<ProspectCategory, string> = {
  SCHOOL: "Schools",
  COLLEGE: "Colleges",
  HOSPITAL: "Hospitals",
  CUSTOM: "Places",
};

export function watchLabel(w: { category: ProspectCategory; keyword: string; city: string }) {
  return `${w.keyword || CATEGORY_PLURAL[w.category]} in ${w.city}`;
}
