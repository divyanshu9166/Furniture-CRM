import "server-only";
import type { Prisma, ProspectCategory, ProspectSearchStatus } from "@prisma/client";
import { prisma } from "@/lib/db";
import { PROSPECT_LEAD_SOURCE } from "@/lib/lead-sources";
import { finishWatchRun } from "@/lib/prospects/watch";
import { choosePhones, cleanEmails, parseAddress, scoreProspect } from "@/lib/prospects/normalize";

export interface ScrapedPlace {
  placeKey: string;
  name: string;
  mapsCategory?: string | null;
  phone?: string | null;
  website?: string | null;
  address?: string | null;
  rating?: number | null;
  reviewCount?: number | null;
  mapsUrl?: string | null;
  emails: string[];
  phones: string[];
  siteText?: string | null;
  raw?: Record<string, unknown>;
}


const CATEGORY_LABEL: Record<ProspectCategory, string> = {
  SCHOOL: "School",
  COLLEGE: "College",
  HOSPITAL: "Hospital",
  CUSTOM: "Institution",
};

export function categoryLabel(category: ProspectCategory) {
  return CATEGORY_LABEL[category];
}

function safeWebsite(value?: string | null) {
  if (!value) return null;
  try {
    const url = new URL(value.startsWith("http") ? value : `https://${value}`);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    // Maps wraps some links in a google redirect: keep the real target.
    if (/(^|\.)google\.[a-z.]+$/.test(url.hostname) && url.searchParams.get("q")) {
      return safeWebsite(url.searchParams.get("q"));
    }
    return url.toString().slice(0, 500);
  } catch {
    return null;
  }
}

/** Upsert a batch of places for a search. Never touches status, notes or the lead link. */
export async function ingestScrapedPlaces(searchId: number, places: ScrapedPlace[]) {
  const search = await prisma.prospectSearch.findUnique({
    where: { id: searchId },
    select: { id: true, category: true, city: true },
  });
  if (!search) return { found: 0, created: 0 };

  let created = 0;
  for (const place of places) {
    const existing = await prisma.prospect.findUnique({ where: { placeKey: place.placeKey } });
    // The Maps number stays primary; numbers from the website are extras.
    const phones = choosePhones(
      [place.phone, existing?.phone],
      [...place.phones, ...(existing?.altPhones ?? [])],
    );
    const emails = cleanEmails([...(existing?.emails ?? []), ...place.emails]);
    const website = safeWebsite(place.website) ?? existing?.website ?? null;
    const address = place.address?.trim() || existing?.address || null;
    const { pincode, state, city } = parseAddress(address, search.city);
    const rating = place.rating ?? existing?.rating ?? null;
    const reviewCount = place.reviewCount ?? existing?.reviewCount ?? null;
    const name = place.name.trim().slice(0, 300);
    const mapsCategory = place.mapsCategory?.trim() || existing?.mapsCategory || null;
    const score = scoreProspect({
      name,
      mapsCategory,
      rating,
      reviewCount,
      website,
      emails,
      phoneType: phones.phoneType,
    });

    const data = {
      name,
      mapsCategory,
      phone: phones.phone,
      phoneType: phones.phoneType,
      altPhones: phones.altPhones,
      emails,
      website,
      address,
      city,
      state,
      pincode,
      rating,
      reviewCount,
      mapsUrl: place.mapsUrl?.slice(0, 2000) || existing?.mapsUrl || null,
      score,
      siteText: place.siteText || existing?.siteText || null,
      rawPayload: (place.raw ?? undefined) as Prisma.InputJsonValue | undefined,
    };

    if (existing) {
      await prisma.prospect.update({ where: { id: existing.id }, data });
    } else {
      try {
        await prisma.prospect.create({
          data: { ...data, placeKey: place.placeKey, category: search.category, searchId: search.id },
        });
        created++;
      } catch (error) {
        // Another batch created it a moment ago: update instead.
        if ((error as { code?: string }).code === "P2002") {
          await prisma.prospect.update({ where: { placeKey: place.placeKey }, data });
        } else {
          throw error;
        }
      }
    }
  }
  return { found: places.length, created };
}

const TERMINAL: ProspectSearchStatus[] = ["DONE", "FAILED", "BLOCKED", "CANCELLED"];

export async function updateSearchStatus(
  searchId: number,
  update: { status?: Exclude<ProspectSearchStatus, "QUEUED" | "CANCELLED">; error?: string | null; found: number; created: number; partial?: boolean; listComplete?: boolean },
) {
  const exists = await prisma.prospectSearch.findUnique({ where: { id: searchId }, select: { id: true } });
  if (!exists) return null;
  let finished = false;
  if (update.status) {
    // Conditional write: a search cancelled (or finished) in the meantime is never reopened.
    const terminal = TERMINAL.includes(update.status);
    const { count } = await prisma.prospectSearch.updateMany({
      where: { id: searchId, status: { notIn: TERMINAL } },
      data: {
        status: update.status,
        ...(update.error ? { error: update.error.slice(0, 1000) } : {}),
        ...(terminal ? { finishedAt: new Date() } : {}),
      },
    });
    // True for exactly one caller, even if the scraper repeats its last message.
    finished = update.status === "DONE" && count === 1;
    if (update.status === "RUNNING") {
      await prisma.prospectSearch.updateMany({
        where: { id: searchId, startedAt: null },
        data: { startedAt: new Date() },
      });
    }
  }
  const search = await prisma.prospectSearch.update({
    where: { id: searchId },
    data: { foundCount: { increment: update.found }, newCount: { increment: update.created } },
  });
  if (finished && search.watchId) {
    try {
      await finishWatchRun({ ...search, watchId: search.watchId, partial: Boolean(update.partial), listComplete: update.listComplete !== false });
    } catch (error) {
      console.error("[prospects] weekly search follow-up failed:", error);
    }
  }
  return search;
}

function buildLeadNotes(p: {
  name: string;
  website: string | null;
  mapsUrl: string | null;
  address: string | null;
  emails: string[];
  altPhones: string[];
  rating: number | null;
  reviewCount: number | null;
  score: number;
  mapsCategory: string | null;
}) {
  return [
    `Found via Google Maps prospecting (score ${p.score}/100).`,
    p.mapsCategory ? `Type: ${p.mapsCategory}` : "",
    p.rating != null ? `Google rating: ${p.rating} (${p.reviewCount ?? 0} reviews)` : "",
    p.website ? `Website: ${p.website}` : "",
    p.emails.length > 1 ? `Other emails: ${p.emails.slice(1).join(", ")}` : "",
    p.altPhones.length ? `Other phones: ${p.altPhones.join(", ")}` : "",
    p.address ? `Address: ${p.address}` : "",
    p.mapsUrl ? `Maps: ${p.mapsUrl}` : "",
  ]
    .filter(Boolean)
    .join("\n")
    .slice(0, 4000);
}

export interface ConvertOptions {
  assignedToId?: number | null;
  /** WhatsApp workspace owner; when set, mobile prospects are added as tagged WhatsApp contacts. */
  whatsappUserId?: string | null;
}

export interface ConvertResult {
  converted: number;
  skipped: number;
  whatsappAdded: number;
  errors: string[];
}

async function findOrCreateTag(userId: string, name: string) {
  const existing = await prisma.waTag.findFirst({ where: { user_id: userId, name } });
  return existing ?? prisma.waTag.create({ data: { user_id: userId, name, color: "#0ea5e9" } });
}

async function addToWhatsApp(userId: string, digits: string, name: string, tagId: string) {
  const phone = `91${digits}`;
  const variants = [phone, `+${phone}`, digits];
  let contact = await prisma.waContact.findFirst({
    where: { user_id: userId, phone: { in: variants } },
    select: { id: true },
  });
  if (!contact) {
    contact = await prisma.waContact.create({
      data: { user_id: userId, phone, name, company: name },
      select: { id: true },
    });
  }
  await prisma.waContactTag.upsert({
    where: { contact_id_tag_id: { contact_id: contact.id, tag_id: tagId } },
    update: {},
    create: { contact_id: contact.id, tag_id: tagId },
  });
}

/**
 * Turn prospects into CRM Contact + Lead rows (source "Prospecting"). Already
 * converted prospects are skipped, so the action is safe to repeat.
 */
export async function convertProspectsToLeads(ids: number[], options: ConvertOptions = {}): Promise<ConvertResult> {
  const result: ConvertResult = { converted: 0, skipped: 0, whatsappAdded: 0, errors: [] };
  const prospects = await prisma.prospect.findMany({ where: { id: { in: ids } } });
  const tags = new Map<string, string>();

  for (const p of prospects) {
    if (p.leadId) {
      result.skipped++;
      continue;
    }
    try {
      const email = p.emails[0] ?? null;
      const leadId = await prisma.$transaction(async (tx) => {
        // Claim the prospect first: the row lock makes a concurrent conversion
        // of the same prospect wait, then see leadId set and skip.
        const claim = await tx.prospect.updateMany({
          where: { id: p.id, leadId: null },
          data: { status: "CONVERTED" },
        });
        if (claim.count === 0) return null;
        const placeholder = `GM-${p.id}`;
        let contact =
          // Suffix match only for full 10+ digit numbers: a short number would match unrelated contacts.
          (await tx.contact.findFirst({
            where: {
              phone: p.phone
                ? p.phone.length >= 10
                  ? { endsWith: p.phone }
                  : { equals: p.phone }
                : { equals: placeholder },
            },
            orderBy: { id: "asc" },
          })) ??
          (email
            ? await tx.contact.findFirst({ where: { email: { equals: email, mode: "insensitive" } }, orderBy: { id: "asc" } })
            : null);

        if (!contact) {
          contact = await tx.contact.create({
            data: {
              name: p.name,
              // Contact.phone is required and unique: use a stable placeholder when Maps had none.
              phone: p.phone ?? placeholder,
              email,
              address: p.address,
              state: p.state,
              source: PROSPECT_LEAD_SOURCE,
              notes: p.website ? `Website: ${p.website}` : null,
            },
          });
        } else if ((!contact.email && email) || (!contact.address && p.address)) {
          contact = await tx.contact.update({
            where: { id: contact.id },
            data: {
              ...(!contact.email && email ? { email } : {}),
              ...(!contact.address && p.address ? { address: p.address } : {}),
            },
          });
        }

        const lead = await tx.lead.create({
          data: {
            contactId: contact.id,
            interest: `${categoryLabel(p.category)} furniture (bulk)`,
            source: PROSPECT_LEAD_SOURCE,
            status: "NEW",
            notes: buildLeadNotes(p),
            assignedToId: options.assignedToId ?? null,
          },
        });
        await tx.prospect.update({ where: { id: p.id }, data: { leadId: lead.id } });
        return lead.id;
      });
      if (!leadId) {
        result.skipped++;
        continue;
      }
      result.converted++;

      if (options.whatsappUserId && p.phone && p.phoneType === "MOBILE") {
        try {
          const tagName = `Prospect - ${categoryLabel(p.category)}`;
          let tagId = tags.get(tagName);
          if (!tagId) {
            tagId = (await findOrCreateTag(options.whatsappUserId, tagName)).id;
            tags.set(tagName, tagId);
          }
          await addToWhatsApp(options.whatsappUserId, p.phone, p.name, tagId);
          result.whatsappAdded++;
        } catch (error) {
          result.errors.push(`${p.name}: lead created, WhatsApp contact failed (${(error as Error).message})`);
        }
      }
    } catch (error) {
      console.error("[prospects] convert failed:", error);
      result.errors.push(`${p.name}: ${(error as Error).message}`);
    }
  }
  result.skipped += ids.length - prospects.length;
  return result;
}
