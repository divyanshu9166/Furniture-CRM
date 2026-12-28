'use server'

import { requireSection } from "@/lib/section-access";

import { prisma } from '@/lib/db'
import { revalidatePath } from 'next/cache'
import { billOrderSchema,
  convertQuotationSchema,
  createOrderSchema,
  orderAdvanceSchema,
  updateOrderStatusSchema,
} from "@/lib/validations/order";
import { billOrder, changeOrderStatus, convertQuotation } from "@/lib/commerce/sales-orders";
import { recordOrderAdvance } from "@/lib/commerce/order-payments";
import { allowedStatuses, movesStock, netReceived, summariseLines } from "@/lib/commerce/order-rules";
import { nextDocumentId } from "@/lib/commerce/documents";
import type { OrderSource, PaymentStatus } from '@prisma/client'
import { requireAuth } from '@/lib/auth-helpers'
import { defaultGodown, inventoryError, inventoryTransaction, moveStock } from '@/lib/inventory/stock'
import { isManualCategory } from '@/lib/inventory/category'

export async function getOrders(source?: string) {
  await requireSection("orders");
  const where = source && source !== 'All'
    ? { source: source.toUpperCase() as OrderSource }
    : {}

  const orders = await prisma.order.findMany({
    where,
    include: { contact: true, product: true,
      items: { orderBy: { sortOrder: "asc" } },
      quotation: { select: { displayId: true } },
      invoices: { where: { invoiceStatus: { not: "CANCELLED" } }, select: { displayId: true, heldAt: true } } },
    orderBy: { date: 'desc' },
  })

  return {
    success: true,
    data: orders.map(o => ({
      id: o.displayId,
      customer: o.contact.name,
      phone: o.contact.phone,
      ...summariseLines(o.items, { name: o.product?.name,
      quantity: o.quantity }),
      // Every item, for the packaging slip.
      goods: o.items.filter((i) => i.kind === "ITEM").map((i) => ({ name: i.name, quantity: i.quantity })),
      amount: o.amount,
      status: titleCase(o.status),
      statusKey: o.status,
      date: o.date.toISOString().split('T')[0],
      deliveryDate: o.deliveryDate?.toISOString().split('T')[0] || null,
      expectedDate: o.expectedDate?.toISOString().split("T")[0] || null,
      payment: titleCase(o.payment),
      source: titleCase(o.source),
      quotationNo: o.quotation?.displayId ?? null,
      billNo: o.invoices[0]?.displayId ?? null,
      billDraft: Boolean(o.invoices[0]?.heldAt),
      dbId: o.id,
    })),
  }
}

/** Everything about one order: lines, money, linked quotation and bill. */
export async function getOrderDetail(id: number) {
  const { user } = await requireSection("orders");
  const order = await prisma.order.findUnique({
    where: { id },
    include: {
      contact: true,
      godown: { select: { id: true, name: true } },
      items: {
        orderBy: { sortOrder: "asc" },
        include: { product: { select: { stock: true, godownStocks: { select: { godownId: true, quantity: true } } } } },
      },
      quotation: { select: { id: true, displayId: true } },
      invoices: {
        where: { invoiceStatus: { not: "CANCELLED" } },
        select: { id: true, displayId: true, heldAt: true, total: true, amountPaid: true, balanceDue: true },
      },
      dailyPayments: { orderBy: { date: "asc" } },
    },
  });
  if (!order) return { success: false as const, error: "Order not found" };
  const [godowns, settings] = await Promise.all([
    prisma.godown.findMany({ select: { id: true, name: true }, orderBy: [{ isDefault: "desc" }, { id: "asc" }] }),
    prisma.storeSettings.findUnique({ where: { id: 1 }, select: { gstNumber: true } }),
  ]);
  const bill = order.invoices[0] ?? null;
  return {
    success: true as const,
    data: {
      dbId: order.id,
      id: order.displayId,
      customer: order.contact.name,
      phone: order.contact.phone,
      address: order.contact.address,
      state: order.contact.state,
      needsState: Boolean(settings?.gstNumber),
      status: order.status,
      statuses: allowedStatuses(order.status),
      payment: order.payment,
      source: order.source,
      amount: order.amount,
      discount: order.discount,
      gstPercent: order.gstPercent,
      date: order.date.toISOString().split("T")[0],
      expectedDate: order.expectedDate?.toISOString().split("T")[0] || null,
      deliveryDate: order.deliveryDate?.toISOString().split("T")[0] || null,
      notes: order.notes,
      godownId: order.godownId,
      godowns,
      stockIssued: Boolean(order.stockIssuedAt),
      needsStockOnDelivery: !order.stockIssuedAt && movesStock(order.source),
      lines: order.items.map((line) => ({
        id: line.id,
        kind: line.kind,
        name: line.name,
        description: line.description,
        quantity: line.quantity,
        price: line.price,
        stock: line.product?.stock ?? null,
        stockByGodown: line.product?.godownStocks ?? [],
      })),
      quotation: order.quotation,
      bill: bill && { ...bill, heldAt: bill.heldAt?.toISOString() ?? null },
      received: netReceived(order.dailyPayments),
      payments: order.dailyPayments.map((p) => ({
        id: p.id,
        displayId: p.displayId,
        amount: p.amount,
        type: p.type,
        method: p.method,
        status: p.status,
        date: p.date.toISOString().split("T")[0],
      })),
      canBill: user.sections.includes("billing"),
      canCancel: user.role !== "STAFF",
    },
  };
}

function orderAction<T>(operation: (actor: string, role: string) => Promise<T>) {
  return async () => {
    try {
      const { user } = await requireSection("orders");
      const data = await operation(user.name, user.role);
      for (const path of ["/orders", "/quotations", "/billing", "/inventory", "/godowns", "/payments"]) revalidatePath(path);
      return { success: true as const, data };
    } catch (error) {
      return { success: false as const, error: inventoryError(error) };
    }
  };
}

export async function convertQuotationToOrder(input: unknown) {
  const parsed = convertQuotationSchema.safeParse(input);
  if (!parsed.success) return { success: false as const, error: parsed.error.issues[0].message };
  return orderAction(async () => {
    await requireSection("quotations");
    const order = await inventoryTransaction(prisma, (tx) => convertQuotation(tx, parsed.data));
    return { id: order.id, displayId: order.displayId };
  })();
}

export async function updateOrderStatus(data: unknown) {
  const parsed = updateOrderStatusSchema.safeParse(data);
  if (!parsed.success) return { success: false as const, error: parsed.error.issues[0].message };
  return orderAction(async (actor, role) => {
    if (parsed.data.status === "CANCELLED" && role === "STAFF") throw new Error("Only a manager or admin can cancel an order");
    const order = await inventoryTransaction(prisma, (tx) => changeOrderStatus(tx, parsed.data, actor));
    return { status: order.status };
  })();
}

export async function createBillFromOrder(input: unknown) {
  const parsed = billOrderSchema.safeParse(input);
  if (!parsed.success) return { success: false as const, error: parsed.error.issues[0].message };
  return orderAction(async (actor) => {
    await requireSection("billing");
    const invoice = await inventoryTransaction(prisma, (tx) => billOrder(tx, parsed.data, actor));
    return { id: invoice.id, displayId: invoice.displayId, total: invoice.total };
  })();
}

export async function addOrderAdvance(input: unknown) {
  const parsed = orderAdvanceSchema.safeParse(input);
  if (!parsed.success) return { success: false as const, error: parsed.error.issues[0].message };
  const { orderId, ...advance } = parsed.data;
  return orderAction(async () => {
    const payment = await inventoryTransaction(prisma, (tx) => recordOrderAdvance(tx, orderId, advance));
    return { displayId: payment.displayId };
  })();
}

export async function getOrder(id: number) {
  await requireSection("orders");
  const order = await prisma.order.findUnique({
    where: { id },
    include: { contact: true, product: true, items: true },
  })
  if (!order) return { success: false, error: 'Order not found' }
  return { success: true, data: order }
}

function titleCase(value: string) {
  return value.charAt(0) + value.slice(1).toLowerCase();
}

export async function createOrder(data: unknown) {
  try { await requireSection("orders");
    await requireAuth() } catch { return { success: false, error: 'Access denied' } }
  const parsed = createOrderSchema.safeParse(data)
  if (!parsed.success) return { success: false, error: parsed.error.issues[0].message }

  const { customer, phone, productId, quantity, amount, source, payment, notes, godownId } = parsed.data
  const orderSource = source as OrderSource
  const shouldDeductStock = orderSource === 'STORE' || orderSource === 'SHOPIFY'
  let targetGodownId: number | undefined
  let usingGodownStock = false

  // Find or create contact
  let contact = await prisma.contact.findFirst({ where: { phone } })
  if (!contact) {
    contact = await prisma.contact.create({ data: { name: customer, phone } })
  }
  const prefix = orderSource === 'STORE' ? 'ORD' : orderSource === 'AMAZON' ? 'AMZ' : orderSource === 'FLIPKART' ? 'FK' : 'SHP'

  // Check stock availability
  const product = await prisma.product.findUnique({ where: { id: productId }, include: { category: true } })
  if (!product) return { success: false, error: 'Product not found' }
  if (isManualCategory(product.category.name)) return { success: false, error: 'Raw materials and consumables are not for sale' }

  if (shouldDeductStock) {
    const godownCount = await prisma.godown.count()
    usingGodownStock = godownCount > 0

    if (usingGodownStock) {
      if (orderSource === 'STORE') {
        if (!godownId) return { success: false, error: 'Please select a showroom/godown for offline orders' }
        targetGodownId = godownId
      } else if (godownId) {
        targetGodownId = godownId
      } else {
        const location = await prisma.godown.findFirst({ orderBy: [{ isDefault: 'desc' }, { id: 'asc' }] })
        targetGodownId = location?.id
      }

      const selectedGodown = await prisma.godown.findUnique({
        where: { id: targetGodownId },
        select: { id: true, name: true },
      })
      if (!selectedGodown) return { success: false, error: 'Selected showroom/godown not found' }

      targetGodownId = selectedGodown.id
    } else if (product.stock < quantity) {
      return { success: false, error: `Only ${product.stock} units in stock` }
    }
  }

  try {
  const order = await inventoryTransaction(prisma, async tx => {
  const effectiveGodownId = shouldDeductStock ? targetGodownId ?? (await defaultGodown(tx)).id : targetGodownId;
    const displayId = await nextDocumentId(tx, "order", `${prefix}-`);
    const created = await tx.order.create({
    data: {
      displayId,
      stockIssuedAt: shouldDeductStock ? new Date() : null,
      items: {
        create: {
          productId,
          name: product.name,
          sku: product.sku,
          quantity,
          price: Math.round(amount / quantity),
        },
      },
      contactId: contact.id,
      productId,
      quantity,
      amount,
      source: orderSource,
      payment: payment as PaymentStatus,
      status: 'CONFIRMED',
      date: new Date(),
      notes,
      godownId: effectiveGodownId,
    },
  })

  if (shouldDeductStock) {
    if (effectiveGodownId) {
      await moveStock(tx, productId, effectiveGodownId, -quantity, 'OUT', {
        referenceType: 'Order',
        referenceId: created.id,
        notes: `${orderSource} order ${created.displayId}`,
        createdBy: 'Orders',
      })
      await tx.product.update({
        where: { id: productId },
        data: { sold: { increment: quantity } },
      })
    }
  }
  return created
  })

  revalidatePath('/orders')
  revalidatePath('/inventory')
  revalidatePath('/godowns')
  return { success: true, data: order }
  } catch (error) { return { success: false, error: inventoryError(error) } }
}

export async function getOrdersBySource() {
  await requireSection("orders");
  const counts = await prisma.order.groupBy({
    by: ['source'],
    where: { status: { not: "CANCELLED" } },
    _count: true,
    _sum: { amount: true },
  })

  return {
    success: true,
    data: counts.map(c => ({
      source: c.source,
      count: c._count,
      revenue: c._sum.amount || 0,
    })),
  }
}
