import type { Prisma } from "@prisma/client";
import { nextDocumentId } from "./documents";
import { netReceived, paymentStatusFor } from "./order-rules";
import { assertPayment, indiaDay, invoiceBalance } from "./rules";

type Tx = Prisma.TransactionClient;

/** The bill that currently stands for an order (cancelled ones do not count). */
export function activeBill(tx: Tx, orderId: number) {
  return tx.invoice.findFirst({
    where: { orderId, invoiceStatus: { not: "CANCELLED" } },
    include: { payments: true, creditNotes: true },
    orderBy: { id: "desc" },
  });
}

/**
 * Keep Order.payment true: the bill decides once it is issued, before that the
 * advances recorded against the order do.
 */
export async function syncOrderPayment(tx: Tx, orderId: number) {
  const order = await tx.order.findUnique({ where: { id: orderId }, include: { dailyPayments: true } });
  if (!order) return;
  const bill = await activeBill(tx, orderId);
  let payment = order.payment;
  if (bill && !bill.heldAt) payment = bill.paymentStatus;
  // No payment records at all: keep what staff chose when creating a counter order.
  else if (order.dailyPayments.length) payment = paymentStatusFor(netReceived(order.dailyPayments), order.amount);
  if (payment !== order.payment) await tx.order.update({ where: { id: orderId }, data: { payment } });
}

export interface AdvanceInput {
  amount: number;
  method: string;
  reference?: string;
}

/** Money taken before the bill exists. It moves onto the bill when that is finalised. */
export async function recordOrderAdvance(tx: Tx, orderId: number, input: AdvanceInput) {
  await tx.$queryRaw`SELECT id FROM "Order" WHERE id = ${orderId} FOR UPDATE`;
  const order = await tx.order.findUnique({ where: { id: orderId }, include: { dailyPayments: true } });
  if (!order) throw new Error("Order not found");
  if (order.status === "CANCELLED") throw new Error("This order is cancelled");
  const bill = await activeBill(tx, orderId);
  if (bill && !bill.heldAt) throw new Error(`Already billed. Record the payment on ${bill.displayId} in Billing.`);
  assertPayment(input.amount, order.amount - netReceived(order.dailyPayments));
  const month = indiaDay().slice(0, 7).replace("-", "");
  const displayId = await nextDocumentId(tx, "dailyPayment", `PAY-${month}-`);
  const payment = await tx.dailyPayment.create({
    data: {
      displayId,
      amount: input.amount,
      type: "IN",
      method: input.method,
      reference: input.reference?.trim() || null,
      contactId: order.contactId,
      orderId,
      notes: `Advance against ${order.displayId}`,
    },
  });
  await syncOrderPayment(tx, orderId);
  return payment;
}

/** When an order's bill is issued, put the advances already received on it. */
export async function applyOrderAdvances(tx: Tx, invoiceId: number) {
  const invoice = await tx.invoice.findUnique({ where: { id: invoiceId }, include: { payments: true, creditNotes: true } });
  if (!invoice?.orderId) return;
  const records = await tx.dailyPayment.findMany({ where: { orderId: invoice.orderId }, orderBy: { id: "asc" } });
  const unused = records.filter((p) => !p.invoiceId);
  const credited = invoice.creditNotes.reduce((s, c) => s + c.amount, 0);
  let paid = invoice.payments.reduce((s, p) => s + p.amount, 0);
  // Refunds come off the total first, so only money still held is applied.
  let held = Math.max(0, netReceived(unused));
  for (const record of unused) {
    if (record.type !== "IN" || netReceived([record]) <= 0) continue;
    const amount = Math.min(record.amount, held, invoice.total - credited - paid);
    if (amount <= 0) break;
    await tx.payment.create({
      data: {
        invoiceId,
        amount,
        method: record.method,
        reference: record.reference,
        date: record.date,
        notes: `Advance received before billing (${record.displayId})`,
      },
    });
    await tx.dailyPayment.update({ where: { id: record.id }, data: { invoiceId } });
    paid += amount;
    held -= amount;
  }
  await tx.invoice.update({ where: { id: invoiceId }, data: invoiceBalance(invoice.total, paid, credited) });
  await syncOrderPayment(tx, invoice.orderId);
}
