import "server-only";
import { prisma } from "@/lib/db";
import { summariseLines } from "@/lib/commerce/order-rules";
import { buildGoogleReviewUrl } from "@/lib/review-qr/draft-prompt";
import { newReviewQrCode } from "@/lib/review-qr/service";
import {
  greetingName,
  isAccountProblem,
  isReviewRequestTemplate,
  phoneKey,
  reviewLinkBase,
  withinSendingHours,
} from "@/lib/review-qr/request-rules";
import { notifyContactByWhatsApp } from "@/lib/whatsapp/crm-notify";
import { isValidE164, normalizePhoneForMetaIndia } from "@/lib/whatsapp/phone-utils";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** Asking weeks later is odd, and stops a backlog going out after a long outage. */
const MAX_AGE_MS = 14 * DAY;
const ASK_AGAIN_AFTER_MS = 30 * DAY;
const MAX_PER_RUN = 50;

/** Approved templates that take exactly {{1}} = name and {{2}} = link. */
export async function getReviewRequestTemplates() {
  const account =
    (await prisma.waWhatsappConfig.findFirst({ where: { status: "connected" }, select: { user_id: true } })) ??
    (await prisma.waWhatsappConfig.findFirst({ select: { user_id: true } }));
  if (!account) return [];
  const templates = await prisma.waMessageTemplate.findMany({
    where: { user_id: account.user_id, status: "Approved" },
    orderBy: [{ name: "asc" }, { language: "asc" }],
  });
  return templates
    .filter(isReviewRequestTemplate)
    .map((t) => ({ name: t.name, language: t.language, bodyText: t.body_text }));
}

interface DeliveredOrder {
  orderKey: string;
  itemName: string;
  contact: { id: number; name: string; phone: string };
}

async function findDelivered(from: Date, to: Date): Promise<DeliveredOrder[]> {
  const contact = { select: { id: true, name: true, phone: true } } as const;
  // Leave out orders already handled, so a long list can never hide newer ones.
  const handled = await prisma.reviewRequest.findMany({
    where: { createdAt: { gte: from } },
    select: { orderKey: true },
  });
  const ids = (kind: string) =>
    handled.filter((r) => r.orderKey.startsWith(`${kind}:`)).map((r) => Number(r.orderKey.split(":")[1]));
  const [orders, custom] = await Promise.all([
    prisma.order.findMany({
      where: { id: { notIn: ids("order") }, status: "DELIVERED", deliveryDate: { gte: from, lte: to } },
      select: { id: true,
        quantity: true, product: { select: { name: true } },
        items: { select: { name: true, quantity: true, kind: true }, orderBy: { sortOrder: "asc" } }, contact },
      orderBy: { deliveryDate: "asc" },
      take: MAX_PER_RUN,
    }),
    // Custom orders record the delivery moment only in their timeline.
    prisma.customOrder.findMany({
      where: {
        id: { notIn: ids("custom") },
        status: "DELIVERED",
        timeline: { some: { event: "Status updated to DELIVERED", date: { gte: from, lte: to } } },
      },
      select: { id: true, type: true, contact },
      orderBy: { id: "asc" },
      take: MAX_PER_RUN,
    }),
  ]);
  return [
    ...orders.map((o) => ({ orderKey: `order:${o.id}`, itemName: summariseLines(o.items, { name: o.product?.name, quantity: o.quantity }).product, contact: o.contact })),
    ...custom.map((o) => ({ orderKey: `custom:${o.id}`, itemName: o.type, contact: o.contact })),
  ];
}

export interface ReviewRequestRun {
  sent: number;
  skipped: number;
  failed: number;
  reason?: string;
}

const INTERRUPTED = "No clear answer from WhatsApp, so it may have been delivered. Check the chat before sending again.";

type StoreRow = NonNullable<Awaited<ReturnType<typeof loadStore>>>;
const loadStore = () => prisma.storeSettings.findUnique({ where: { id: 1 } });

/** The template to send, or the reason nothing can be sent right now. */
async function readySetup(s: StoreRow): Promise<{ template: { name: string; language: string } } | { problem: string }> {
  if (!buildGoogleReviewUrl(s)) return { problem: "Add your Google review link first." };
  if (!reviewLinkBase()) return { problem: "NEXT_PUBLIC_APP_URL must be your public https address." };
  const template = (await getReviewRequestTemplates()).find(
    (t) => t.name === s.reviewRequestTemplate && t.language === s.reviewRequestLanguage,
  );
  return template ? { template } : { problem: "The chosen WhatsApp template is not approved (any more)." };
}

/** Hourly: ask customers whose order was delivered a while ago for a Google review. */
export async function sendDueReviewRequests(now = new Date()): Promise<ReviewRequestRun> {
  const run: ReviewRequestRun = { sent: 0, skipped: 0, failed: 0 };

  // A send cut off by a restart may have reached the customer: never repeat it by itself.
  await prisma.reviewRequest.updateMany({
    where: { status: "SENDING", updatedAt: { lt: new Date(Date.now() - 10 * 60_000) } },
    data: { status: "FAILED", error: INTERRUPTED },
  });

  const s = await loadStore();
  if (!s?.reviewRequestEnabled || !s.reviewRequestSince) return { ...run, reason: "off" };
  if (!withinSendingHours(now)) return { ...run, reason: "outside 10 am - 7 pm" };

  const from = new Date(Math.max(s.reviewRequestSince.getTime(), now.getTime() - MAX_AGE_MS));
  const to = new Date(now.getTime() - s.reviewRequestDelayHours * HOUR);
  const setup = await readySetup(s);
  let problem = "problem" in setup ? setup.problem : null;

  if ("template" in setup && to >= from) {
    // An "account" failure is believed once a second customer fails the same way.
    // If the next one goes through, it was about the first customer after all.
    let suspect: { orderKey: string; error: string } | null = null;
    for (const order of await findDelivered(from, to)) {
      // The unique orderKey is the claim: a second run cannot take the same order.
      const { count } = await prisma.reviewRequest.createMany({
        data: [
          {
            token: newReviewQrCode(16),
            orderKey: order.orderKey,
            contactId: order.contact.id,
            customerName: order.contact.name,
            phone: order.contact.phone,
            itemName: order.itemName.slice(0, 120),
          },
        ],
        skipDuplicates: true,
      });
      if (!count) continue;
      const outcome = await deliver(order.orderKey, setup.template, now);
      if (outcome.status === "ACCOUNT") {
        if (!suspect) {
          suspect = { orderKey: order.orderKey, error: outcome.error };
          continue;
        }
        await release(order.orderKey);
        break;
      }
      if (outcome.status === "SENT" && suspect) {
        await prisma.reviewRequest.updateMany({
          where: { orderKey: suspect.orderKey, status: "SENDING" },
          data: { status: "FAILED", error: suspect.error.slice(0, 500), sentAt: null },
        });
        run.failed++;
        suspect = null;
      }
      run[outcome.status === "SENT" ? "sent" : outcome.status === "SKIPPED" ? "skipped" : "failed"]++;
    }
    if (suspect) {
      // Give the order back: it is tried again next hour.
      await release(suspect.orderKey);
      problem = suspect.error;
    }
  }
  if (problem !== s.reviewRequestLastError) {
    await prisma.storeSettings.update({ where: { id: 1 }, data: { reviewRequestLastError: problem?.slice(0, 500) ?? null } });
  }
  return problem ? { ...run, reason: problem } : run;
}

/** Forget an unsent request so a later run can take the order again. */
function release(orderKey: string) {
  return prisma.reviewRequest.deleteMany({ where: { orderKey, status: "SENDING" } });
}

type Outcome =
  | { status: "SENT" | "SKIPPED" | "FAILED"; error: string | null }
  /** Our account or template is the problem; the row is still SENDING. */
  | { status: "ACCOUNT"; error: string };

/** Send one claimed (SENDING) request. */
async function deliver(orderKey: string, template: { name: string; language: string }, now: Date): Promise<Outcome> {
  const request = await prisma.reviewRequest.findUniqueOrThrow({ where: { orderKey } });
  /** sentAt also marks "may have been delivered", so the 30-day rule counts it. */
  const finish = async (status: "SENT" | "SKIPPED" | "FAILED", error: string | null, reached: boolean): Promise<Outcome> => {
    await prisma.reviewRequest.update({
      where: { id: request.id },
      data: { status, error: error?.slice(0, 500) ?? null, sentAt: reached ? new Date() : null },
    });
    return { status, error };
  };

  const phone = normalizePhoneForMetaIndia(request.phone);
  const key = phoneKey(request.phone);
  if (key.length < 10 || !isValidE164(phone)) return finish("SKIPPED", "No valid mobile number", false);

  const recent = await prisma.reviewRequest.count({
    where: {
      contactId: request.contactId,
      id: { not: request.id },
      OR: [{ sentAt: { gte: new Date(now.getTime() - ASK_AGAIN_AFTER_MS) } }, { status: "SENDING" }],
    },
  });
  if (recent) return finish("SKIPPED", "Already asked in the last 30 days", false);

  // WhatsApp contacts are stored as typed ("+91 98765 43210"), so compare digits, not strings.
  const optedOut = await prisma.waContact.findMany({ where: { opted_out_at: { not: null } }, select: { phone: true } });
  if (optedOut.some((c) => phoneKey(c.phone) === key)) {
    return finish("SKIPPED", "Customer opted out of WhatsApp messages", false);
  }

  // Set before sending: if the server dies now, this still counts as "asked".
  await prisma.reviewRequest.update({ where: { id: request.id }, data: { sentAt: new Date() } });
  const result = await notifyContactByWhatsApp({
    phone: request.phone,
    name: request.customerName,
    templateName: template.name,
    language: template.language,
    templateParams: [greetingName(request.customerName), `${reviewLinkBase()}/review/${request.token}`],
  });
  if (result.sent) return finish("SENT", null, true);
  if (result.uncertain) return finish("FAILED", INTERRUPTED, true);
  const reason = result.error ?? result.reason ?? "WhatsApp did not accept the message";
  if (isAccountProblem(result)) return { status: "ACCOUNT", error: reason };
  return finish("FAILED", reason, false);
}

/** Manual "send again" for a failed request. Skipped ones have a lasting reason (opted out, no mobile, asked recently). */
export async function retryReviewRequest(id: number) {
  const s = await loadStore();
  if (!s) throw new Error("Add your Google review link first.");
  if (!withinSendingHours(new Date())) throw new Error("Customers are only messaged between 10 am and 7 pm.");
  const setup = await readySetup(s);
  if ("problem" in setup) throw new Error(setup.problem);
  const claim = await prisma.reviewRequest.updateMany({
    where: { id, status: "FAILED" },
    data: { status: "SENDING", error: null, sentAt: null },
  });
  if (!claim.count) throw new Error("Only a failed request can be sent again.");
  const { orderKey } = await prisma.reviewRequest.findUniqueOrThrow({ where: { id }, select: { orderKey: true } });
  const outcome = await deliver(orderKey, setup.template, new Date());
  if (outcome.status === "ACCOUNT") {
    await prisma.reviewRequest.update({
      where: { id },
      data: { status: "FAILED", error: outcome.error.slice(0, 500), sentAt: null },
    });
    return { status: "FAILED" as const, error: outcome.error };
  }
  return outcome;
}
