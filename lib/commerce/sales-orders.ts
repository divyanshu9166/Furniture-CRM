/**
 * Quotation → Sales Order → Delivery → Bill.
 *
 * Rules that keep stock and money right:
 *  - one live order per quotation, and a converted quotation is locked;
 *  - goods leave stock exactly once: counter orders when created, quotation
 *    orders when delivered. A bill raised from an order never moves stock;
 *  - linked records are cancelled, not deleted.
 */
import type { Prisma } from "@prisma/client";
import { lockProducts, moveStock, moveTotalStock } from "../inventory/stock";
import { validateSellableItems } from "../inventory/products";
import { supplyState, validGstin } from "../billing/invoice-document";
import { nextDocumentId } from "./documents";
import { saveInvoice } from "./invoices";
import { activeBill, recordOrderAdvance, type AdvanceInput } from "./order-payments";
import { allowedStatuses, movesStock, netReceived, type OrderStageValue } from "./order-rules";
import { indiaDay } from "./rules";

type Tx = Prisma.TransactionClient;

/** The live order made from a quotation, if any. */
export function liveOrderFor(tx: Pick<Tx, "order">, quotationId: number) {
  return tx.order.findFirst({
    where: { quotationId, status: { not: "CANCELLED" } },
    select: { id: true, displayId: true },
  });
}

export interface ConvertInput {
  quotationId: number;
  expectedDate?: string;
  godownId?: number;
  advance?: AdvanceInput;
}

export async function convertQuotation(tx: Tx, input: ConvertInput) {
  await tx.$queryRaw`SELECT id FROM "Quotation" WHERE id = ${input.quotationId} FOR UPDATE`;
  const quotation = await tx.quotation.findUnique({
    where: { id: input.quotationId },
    include: { items: { orderBy: { sortOrder: "asc" } } },
  });
  if (!quotation) throw new Error("Quotation not found");
  if (quotation.status === "REJECTED") throw new Error("This quotation was rejected. Change its status first.");
  const existing = await liveOrderFor(tx, quotation.id);
  if (existing) throw new Error(`Already converted to ${existing.displayId}`);
  if (!quotation.items.length || quotation.grandTotal <= 0) throw new Error("This quotation has no amount to order");

  const productIds = quotation.items.flatMap((i) => (i.productId ? [i.productId] : []));
  const invalid = productIds.length ? await validateSellableItems(tx, productIds) : null;
  if (invalid) throw new Error(invalid);
  if (input.godownId && !(await tx.godown.findUnique({ where: { id: input.godownId } }))) {
    throw new Error("Selected showroom/godown not found");
  }

  const goods = quotation.items.map((item, index) => ({
    productId: item.productId,
    kind: "ITEM" as const,
    name: item.name,
    sku: item.sku,
    description: item.description,
    quantity: item.quantity,
    price: item.rate,
    sortOrder: index,
  }));
  const charges = (
    [
      ["Installation charges", quotation.installationCharge],
      ["Freight charges", quotation.freightCharge],
      ["Loading / unloading charges", quotation.loadingCharge],
    ] as const
  )
    .filter(([, price]) => price > 0)
    .map(([name, price], index) => ({
      kind: "CHARGE" as const,
      name,
      quantity: 1,
      price,
      sortOrder: goods.length + index,
    }));

  const displayId = await nextDocumentId(tx, "order", "ORD-");
  const single = goods.length === 1 ? goods[0].productId : null;
  const order = await tx.order.create({
    data: {
      displayId,
      contactId: quotation.contactId,
      quotationId: quotation.id,
      productId: single,
      quantity: goods.reduce((sum, line) => sum + line.quantity, 0),
      amount: quotation.grandTotal,
      discount: quotation.discountAmount,
      gstPercent: quotation.gstPercent,
      status: "CONFIRMED",
      source: "STORE",
      payment: "PENDING",
      date: new Date(),
      expectedDate: input.expectedDate ? new Date(input.expectedDate) : null,
      godownId: input.godownId ?? null,
      notes: `From quotation ${quotation.displayId}${quotation.projectName ? ` · ${quotation.projectName}` : ""}`,
      items: { create: [...goods, ...charges] },
    },
  });
  await tx.quotation.update({ where: { id: quotation.id }, data: { status: "APPROVED" } });
  if (input.advance?.amount) await recordOrderAdvance(tx, order.id, input.advance);
  // The customer's most recent open lead is now won.
  const lead = await tx.lead.findFirst({
    where: { contactId: quotation.contactId, status: { notIn: ["WON", "LOST"] } },
    orderBy: { date: "desc" },
    select: { id: true },
  });
  if (lead) await tx.lead.update({ where: { id: lead.id }, data: { status: "WON" } });
  return order;
}

async function lockedOrder(tx: Tx, id: number) {
  await tx.$queryRaw`SELECT id FROM "Order" WHERE id = ${id} FOR UPDATE`;
  const order = await tx.order.findUnique({
    where: { id },
    include: { items: true, dailyPayments: true },
  });
  if (!order) throw new Error("Order not found");
  return order;
}

/** Units of each inventory product the order needs. */
function goodsNeeded(order: { items: { productId: number | null; quantity: number; kind: string }[] }) {
  const needed = new Map<number, number>();
  for (const line of order.items) {
    if (line.kind === "ITEM" && line.productId) needed.set(line.productId, (needed.get(line.productId) || 0) + line.quantity);
  }
  return needed;
}

async function issueOrderStock(tx: Tx, order: { id: number; displayId: string; godownId: number | null; items: any[] }, actor: string) {
  const needed = goodsNeeded(order);
  if (!needed.size) return;
  await lockProducts(tx, [...needed.keys()]);
  const godown = order.godownId ? await tx.godown.findUnique({ where: { id: order.godownId } }) : null;
  const products = await tx.product.findMany({
    where: { id: { in: [...needed.keys()] } },
    include: { godownStocks: true },
  });
  // Report every shortfall at once, not one per attempt.
  const short = products.flatMap((p) => {
    const available = godown ? (p.godownStocks.find((g) => g.godownId === godown.id)?.quantity ?? 0) : p.stock;
    const want = needed.get(p.id)!;
    return available + 1e-6 < want ? [`${p.name}: need ${want}, have ${available}`] : [];
  });
  if (short.length) {
    throw new Error(`Not enough stock${godown ? ` in ${godown.name}` : ""}. ${short.join("; ")}`);
  }
  for (const [productId, quantity] of needed) {
    const options = { referenceType: "Order", referenceId: order.id, notes: order.displayId, createdBy: actor };
    if (godown) await moveStock(tx, productId, godown.id, -quantity, "OUT", options);
    else await moveTotalStock(tx, productId, -quantity, "OUT", options);
    await tx.product.update({ where: { id: productId }, data: { sold: { increment: quantity } } });
  }
}

/** Put back exactly what this order's ledger shows it took, where it took it from. */
export async function returnOrderStock(tx: Tx, order: { id: number; displayId: string }, actor: string) {
  const ledger = await tx.stockLedger.findMany({ where: { referenceType: "Order", referenceId: order.id } });
  if (!ledger.length) return;
  await lockProducts(tx, ledger.map((row) => row.productId));
  const net = new Map<string, { productId: number; godownId: number; quantity: number }>();
  for (const row of ledger) {
    const key = `${row.productId}:${row.godownId}`;
    const entry = net.get(key) ?? { productId: row.productId, godownId: row.godownId, quantity: 0 };
    entry.quantity += row.quantity;
    net.set(key, entry);
  }
  for (const { productId, godownId, quantity } of net.values()) {
    if (quantity >= 0) continue;
    await moveStock(tx, productId, godownId, -quantity, "RETURN", {
      referenceType: "Order",
      referenceId: order.id,
      reverseBatches: true,
      notes: `${order.displayId} cancelled`,
      createdBy: actor,
    });
    const product = await tx.product.findUniqueOrThrow({ where: { id: productId }, select: { sold: true } });
    await tx.product.update({ where: { id: productId }, data: { sold: Math.max(0, product.sold + Math.round(quantity)) } });
  }
}

export async function changeOrderStatus(
  tx: Tx,
  input: { id: number; status: OrderStageValue; godownId?: number | null },
  actor: string,
) {
  const order = await lockedOrder(tx, input.id);
  if (order.status === input.status) return order;
  if (!allowedStatuses(order.status).includes(input.status)) {
    throw new Error(`A ${order.status.toLowerCase()} order cannot be changed`);
  }

  if (input.status === "CANCELLED") {
    const bill = await activeBill(tx, order.id);
    // A fully credited bill has already reversed the sale; any other bill must be dealt with first.
    if (bill && bill.invoiceStatus !== "REFUNDED") {
      throw new Error(
        bill.payments.length
          ? `Raise a full credit note on bill ${bill.displayId} first.`
          : `Cancel bill ${bill.displayId} first.`,
      );
    }
    // Money on that credited bill is settled there; loose advances must be returned here.
    const held = netReceived(order.dailyPayments.filter((p) => !bill || p.invoiceId !== bill.id));
    if (held > 0) throw new Error(`₹${held} is still recorded as received. Refund or reverse it in Daily Payments first.`);
    if (order.stockIssuedAt) await returnOrderStock(tx, order, actor);
    return tx.order.update({ where: { id: order.id }, data: { status: "CANCELLED", stockIssuedAt: null } });
  }

  if (input.status !== "DELIVERED") {
    return tx.order.update({ where: { id: order.id }, data: { status: input.status } });
  }

  const godownId = input.godownId === undefined ? order.godownId : input.godownId;
  const issue = !order.stockIssuedAt && movesStock(order.source);
  if (issue) await issueOrderStock(tx, { ...order, godownId }, actor);
  const now = new Date();
  return tx.order.update({
    where: { id: order.id },
    data: { status: "DELIVERED", deliveryDate: now, ...(issue ? { stockIssuedAt: now, godownId } : {}) },
  });
}

export interface BillInput {
  orderId: number;
  placeOfSupply?: string;
  dueDate?: string;
}

/**
 * Raise a draft (held) bill from an order. It is reviewed and finalised in
 * Billing; advances go onto it then.
 */
export async function billOrder(tx: Tx, input: BillInput, actor: string) {
  const order = await lockedOrder(tx, input.orderId);
  if (order.status === "CANCELLED") throw new Error("This order is cancelled");
  const existing = await activeBill(tx, order.id);
  if (existing) throw new Error(`Already billed: ${existing.displayId}`);
  if (!order.items.length) throw new Error("This order has no lines to bill");

  const [contact, settings] = await Promise.all([
    tx.contact.findUniqueOrThrow({ where: { id: order.contactId } }),
    tx.storeSettings.findUnique({ where: { id: 1 } }),
  ]);
  const destination = supplyState(input.placeOfSupply || contact.state || "");
  const gstin = settings?.gstNumber;
  const interstate = Boolean(destination && validGstin(gstin) && gstin!.slice(0, 2) !== destination.code);

  return saveInvoice(
    tx,
    {
      customer: contact.name,
      phone: contact.phone,
      address: contact.address ?? undefined,
      gstNumber: contact.gstNumber ?? undefined,
      items: [...order.items]
        .sort((a, b) => a.sortOrder - b.sortOrder)
        .map((line) => ({
          productId: line.productId ?? undefined,
          name: line.name,
          sku: line.sku ?? "",
          quantity: line.quantity,
          price: line.price,
          ...(order.gstPercent != null ? { gstRate: order.gstPercent } : {}),
        })),
      discount: order.discount,
      discountType: order.discount ? "flat" : "none",
      payments: [],
      transportCost: 0,
      isHeld: true,
      placeOfSupply: destination?.name,
      supplyType: interstate ? "INTERSTATE" : "INTRASTATE",
      dueDate: input.dueDate || undefined,
      notes: `Against order ${order.displayId} (${indiaDay(order.date)})`,
    },
    actor,
    undefined,
    { orderId: order.id, contactId: order.contactId },
  );
}
