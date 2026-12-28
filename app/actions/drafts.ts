'use server'

import { requireSection } from "@/lib/section-access";

import { prisma } from '@/lib/db'
import { requireAuth } from '@/lib/auth-helpers'
import { revalidatePath } from 'next/cache'
import { requireRole } from '@/lib/auth-helpers'
import { inventoryError, inventoryTransaction, lockProducts, moveStock, moveTotalStock } from '@/lib/inventory/stock'
import {
  InvoiceStatus,
  LeadStatus,
  OrderSource,
  OrderStatus,
  PaymentStatus,
  POStatus,
  QuotationStatus,
  WalkinStatus,
} from '@prisma/client'

import { activeStaff, nextDocumentId } from '@/lib/commerce/documents'
import { netReceived } from "@/lib/commerce/order-rules";
import { liveOrderFor } from "@/lib/commerce/sales-orders";
import { moveInventoryProductToDraft, moveInventoryProductsToDraft, restoreEmptyGodownStocks } from '@/lib/inventory/product-drafts'
import { restoreProductHistory } from '@/lib/inventory/product-history'
import { restoreProductStockSnapshot } from '@/lib/inventory/product-stock-snapshot'
import { z } from 'zod'

const DRAFT_TTL_MS = 30 * 24 * 60 * 60 * 1000

const getDraftExpiry = (now: Date) => new Date(now.getTime() + DRAFT_TTL_MS)

const leadStatusValues = new Set(Object.values(LeadStatus))
const walkinStatusValues = new Set(Object.values(WalkinStatus))
const orderStatusValues = new Set(Object.values(OrderStatus))
const paymentStatusValues = new Set(Object.values(PaymentStatus))
const orderSourceValues = new Set(Object.values(OrderSource))
const quotationStatusValues = new Set(Object.values(QuotationStatus))
const invoiceStatusValues = new Set(Object.values(InvoiceStatus))
const poStatusValues = new Set(Object.values(POStatus))

function coerceEnum<T extends string>(value: unknown, allowed: Set<string>, fallback: T): T {
  if (typeof value === 'string' && allowed.has(value)) return value as T
  return fallback
}

async function adjustGodownStockWithTx(tx: any, params: {
  productId: number
  godownId: number
  quantity: number
  entryType: string
  referenceType?: string
  referenceId?: number
  notes?: string
  createdBy?: string
  reverseBatches?: boolean
}) {
  const { productId, godownId, quantity, entryType, ...options } = params
  return (await moveStock(tx, productId, godownId, quantity, entryType, options)).godownBalance
}

// ─── MOVE CUSTOM ORDER TO DRAFT ────────────────────────

export async function moveCustomOrderToDraft(orderId: number) {
  try {
  await requireSection("custom-orders");
    await requireRole('ADMIN', 'MANAGER')
  const order = await prisma.customOrder.findUnique({
    where: { id: orderId },
    include: {
      contact: { select: { name: true } },
      assignedStaff: { select: { name: true } },
      referenceProduct: { select: { id: true, name: true, sku: true, price: true } },
      timeline: true,
    },
  })
  if (!order) return { success: false, error: 'Order not found' }

  const now = new Date()
  const expiresAt = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000) // +30 days

  // Snapshot the full order data
  const snapshot = {
    displayId: order.displayId,
    customer: order.contact.name,
    phone: order.phone,
    address: order.address,
    type: order.type,
    status: order.status,
    assignedStaff: order.assignedStaff?.name || null,
    assignedStaffId: order.assignedStaffId,
    referenceProductId: order.referenceProductId,
    photos: order.photos,
    date: order.date.toISOString(),
    estimatedDelivery: order.estimatedDelivery?.toISOString() || null,
    measurements: order.measurements,
    referenceImages: order.referenceImages,
    referenceProduct: order.referenceProduct,
    materials: order.materials,
    color: order.color,
    quotedPrice: order.quotedPrice,
    advancePaid: order.advancePaid,
    productionNotes: order.productionNotes,
    timeline: order.timeline.map(t => ({
      event: t.event,
      date: t.date.toISOString(),
      notes: t.notes,
      status: t.status,
      updatedBy: t.updatedBy,
    })),
  }

  await inventoryTransaction(prisma, async tx => {
    await tx.$queryRaw`SELECT id FROM "CustomOrder" WHERE id = ${orderId} FOR UPDATE`
    const current = await tx.customOrder.findUnique({ where: { id: orderId } })
    if (!current || current.updatedAt.getTime() !== order.updatedAt.getTime()) throw new Error('Order changed; refresh before moving to drafts')
    if (current.status !== 'MEASUREMENT_SCHEDULED' || current.advancePaid > 0) throw new Error('Only unstarted custom orders without advances can move to drafts')
    if (await tx.fieldVisit.count({ where: { customOrderId: orderId } }) || await tx.productionOrder.count({ where: { customOrderId: orderId } }) || await tx.customOrderInventory.count({ where: { customOrderId: orderId } }) || await tx.dailyPayment.count({ where: { customOrderId: orderId } })) throw new Error('Custom order has visit, production, inventory or financial history and cannot be deleted')
    await tx.draft.create({ data: { sourceType: 'CustomOrder', sourceId: order.displayId, data: snapshot, deletedBy: 'Manager', deletedAt: now, expiresAt } })
    await tx.customOrder.delete({ where: { id: orderId } })
  })

  revalidatePath('/custom-orders')
  revalidatePath('/staff-portal')
  revalidatePath('/drafts')
  return { success: true }
  } catch (error) { return { success: false, error: inventoryError(error) } }
}

// ─── MOVE SELF VISIT TO DRAFT ─────────────────────────

export async function moveSelfVisitToDraft(visitId: number) {
  await requireSection("staff-portal");
  let session
  try { session = await requireAuth() } catch { return { success: false, error: 'Unauthorized' } }
  const visit = await prisma.fieldVisit.findUnique({
    where: { id: visitId },
    include: { staff: { select: { name: true } } },
  })
  if (!visit) return { success: false, error: 'Visit not found' }
  if (session.user.role !== 'ADMIN' && session.user.role !== 'MANAGER' && session.user.staffId !== visit.staffId) {
    return { success: false, error: 'Forbidden' }
  }

  const now = new Date()
  const expiresAt = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000)

  const snapshot = {
    displayId: visit.displayId,
    staffName: visit.staff.name,
    staffId: visit.staffId,
    customer: visit.customer,
    address: visit.address,
    date: visit.date.toISOString(),
    time: visit.time,
    status: visit.status,
    type: visit.type,
    notes: visit.notes,
    staffNotes: visit.staffNotes,
    measurements: visit.measurements,
    photos: visit.photos,
    photoUrls: visit.photoUrls,
  }

  await prisma.$transaction([
    prisma.draft.create({
      data: {
        sourceType: 'FieldVisit',
        sourceId: visit.displayId,
        data: snapshot,
        deletedBy: visit.staff.name,
        deletedAt: now,
        expiresAt,
      },
    }),
    prisma.fieldVisit.delete({ where: { id: visitId } }),
  ])

  revalidatePath('/staff-portal')
  revalidatePath('/staff')
  revalidatePath('/drafts')
  return { success: true }
}

// ─── MOVE LEAD TO DRAFT ─────────────────────────────

export async function moveLeadToDraft(leadId: number) {
  await requireSection("leads");
  const lead = await prisma.lead.findUnique({
    where: { id: leadId },
    include: {
      contact: true,
      followUps: true,
      assignedTo: { select: { name: true } },
    },
  })
  if (!lead) return { success: false, error: 'Lead not found' }

  const now = new Date()
  const expiresAt = getDraftExpiry(now)

  const snapshot = {
    displayId: `LEAD-${lead.id}`,
    customer: lead.contact.name,
    phone: lead.contact.phone,
    email: lead.contact.email,
    address: lead.contact.address,
    status: lead.status,
    interest: lead.interest,
    budget: lead.budget,
    source: lead.source,
    date: lead.date.toISOString(),
    notes: lead.notes,
    assignedToId: lead.assignedToId,
    assignedTo: lead.assignedTo?.name || null,
    followUps: lead.followUps.map(f => ({
      day: f.day,
      message: f.message,
      sent: f.sent,
      date: f.date.toISOString(),
    })),
    title: lead.contact.name,
    subtitle: lead.interest ? `Lead · ${lead.interest}` : 'Lead',
  }

  await prisma.$transaction([
    prisma.draft.create({
      data: {
        sourceType: 'Lead',
        sourceId: snapshot.displayId,
        data: snapshot,
        deletedBy: 'Manager',
        deletedAt: now,
        expiresAt,
      },
    }),
    prisma.lead.delete({ where: { id: leadId } }),
  ])

  revalidatePath('/leads')
  revalidatePath('/drafts')
  return { success: true }
}

// ─── MOVE WALK-IN TO DRAFT ─────────────────────────

export async function moveWalkinToDraft(walkinId: number) {
  await requireSection("walkins");
  const walkin = await prisma.walkin.findUnique({
    where: { id: walkinId },
    include: { contact: true, assignedTo: { select: { name: true } } },
  })
  if (!walkin) return { success: false, error: 'Walk-in not found' }

  const now = new Date()
  const expiresAt = getDraftExpiry(now)

  const snapshot = {
    displayId: `WALKIN-${walkin.id}`,
    customer: walkin.contact.name,
    phone: walkin.contact.phone,
    email: walkin.contact.email,
    address: walkin.contact.address,
    requirement: walkin.requirement,
    assignedToId: walkin.assignedToId,
    assignedTo: walkin.assignedTo?.name || null,
    date: walkin.date.toISOString(),
    time: walkin.time,
    status: walkin.status,
    budget: walkin.budget,
    notes: walkin.notes,
    source: walkin.source,
    visitDuration: walkin.visitDuration,
    title: walkin.contact.name,
    subtitle: walkin.requirement ? `Walk-in · ${walkin.requirement}` : 'Walk-in',
  }

  await prisma.$transaction([
    prisma.draft.create({
      data: {
        sourceType: 'Walkin',
        sourceId: snapshot.displayId,
        data: snapshot,
        deletedBy: 'Manager',
        deletedAt: now,
        expiresAt,
      },
    }),
    prisma.walkin.delete({ where: { id: walkinId } }),
  ])

  revalidatePath('/walkins')
  revalidatePath('/drafts')
  return { success: true }
}

// ─── MOVE APPOINTMENT TO DRAFT ──────────────────────

export async function moveAppointmentToDraft(appointmentId: number) {
  await requireSection("appointments");
  const appointment = await prisma.appointment.findUnique({
    where: { id: appointmentId },
    include: { contact: true },
  })
  if (!appointment) return { success: false, error: 'Appointment not found' }

  const now = new Date()
  const expiresAt = getDraftExpiry(now)

  const snapshot = {
    displayId: `APT-${appointment.id}`,
    customer: appointment.contact.name,
    phone: appointment.contact.phone,
    address: appointment.contact.address,
    date: appointment.date.toISOString(),
    time: appointment.time,
    purpose: appointment.purpose,
    status: appointment.status,
    notes: appointment.notes,
    title: appointment.contact.name,
    subtitle: appointment.purpose ? `Appointment · ${appointment.purpose}` : 'Appointment',
  }

  await prisma.$transaction([
    prisma.draft.create({
      data: {
        sourceType: 'Appointment',
        sourceId: snapshot.displayId,
        data: snapshot,
        deletedBy: 'Manager',
        deletedAt: now,
        expiresAt,
      },
    }),
    prisma.appointment.delete({ where: { id: appointmentId } }),
  ])

  revalidatePath('/appointments')
  revalidatePath('/drafts')
  return { success: true }
}

// ─── MOVE ORDER TO DRAFT ────────────────────────────

export async function moveOrderToDraft(orderId: number) {
  try { await requireSection("orders");
    await requireRole('ADMIN', 'MANAGER') } catch { return { success: false, error: 'Manager access required' } }
  try {
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    include: {
      contact: true,
      product: { select: { id: true, name: true, sku: true, price: true, sold: true } },
      godown: { select: { id: true, name: true } },
        items: true,
        dailyPayments: true,
        invoices: { where: { invoiceStatus: { not: "CANCELLED" } }, select: { displayId: true } },
    },
  })
  if (!order) return { success: false, error: 'Order not found' };
    // Documents that link to others are cancelled, never deleted.
    if (order.invoices.length)
      return { success: false, error: `This order is billed (${order.invoices[0].displayId}). Cancel the bill first.` };
    if (order.quotationId || order.productId === null || order.items.length > 1)
      return { success: false, error: "This order came from a quotation. Cancel it instead of deleting it." };
    if (netReceived(order.dailyPayments) > 0)
      return { success: false, error: "Money is recorded against this order. Refund or reverse it first." };
    const productId: number = order.productId

  const now = new Date()
  const expiresAt = getDraftExpiry(now)
  // Give stock back only if this order is still holding it.
    const shouldDeductStock = order.stockIssuedAt !== null

  const snapshot = {
    displayId: order.displayId,
    customer: order.contact.name,
    phone: order.contact.phone,
    address: order.contact.address,
    productId:productId,
    productName: order.product?.name,
    productSku: order.product?.sku,
    quantity: order.quantity,
    amount: order.amount,
    status: order.status,
    payment: order.payment,
    source: order.source,
    date: order.date.toISOString(),
    deliveryDate: order.deliveryDate?.toISOString() || null,
    notes: order.notes,
    godownId: order.godownId,
      stockIssued: order.stockIssuedAt !== null,
    godownName: order.godown?.name || null,
    title: order.contact.name,
    subtitle: order.product?.name ? `${order.product.name} · Qty ${order.quantity}` : 'Order',
  }

  await inventoryTransaction(prisma, async (tx) => {
    await tx.$queryRaw`SELECT id FROM "Order" WHERE id = ${orderId} FOR UPDATE`
    const current = await tx.order.findUnique({ where: { id: orderId } })
    if (!current || current.updatedAt.getTime() !== order.updatedAt.getTime()) throw new Error('Order changed. Refresh before moving it to drafts.')
    await lockProducts(tx, [productId])
    if (shouldDeductStock) {
      if (order.godownId) {
        await adjustGodownStockWithTx(tx, {
          productId:productId,
          godownId: order.godownId,
          quantity: order.quantity,
          entryType: 'IN',
          referenceType: 'Order',
          referenceId: order.id,
          notes: `Reversal for deleted order ${order.displayId}`,
          createdBy: 'Orders',
          reverseBatches: true,
        })
        const currentProduct = await tx.product.findUniqueOrThrow({ where: { id:productId } })
        const newSold = Math.max(0, currentProduct.sold - order.quantity)
        await tx.product.update({ where: { id:productId }, data: { sold: newSold } })
      } else {
        const product = await tx.product.findUnique({ where: { id:productId }, select: { sold: true } })
        if (!product) throw new Error('Product not found')
        const newSold = Math.max(0, (product.sold || 0) - order.quantity)
        await moveTotalStock(tx,productId, order.quantity, 'IN', { referenceType: 'Order', referenceId: order.id, notes: `Reversal for deleted order ${order.displayId}`, createdBy: 'Orders', reverseBatches: true })
        await tx.product.update({
          where: { id:productId },
          data: { sold: newSold },
        })
      }
    }

    await tx.draft.create({
      data: {
        sourceType: 'Order',
        sourceId: order.displayId,
        data: snapshot,
        deletedBy: 'Manager',
        deletedAt: now,
        expiresAt,
      },
    })

    await tx.order.delete({ where: { id: orderId } })
  })

  revalidatePath('/orders')
  revalidatePath('/inventory')
  revalidatePath('/drafts')
  revalidatePath('/godowns')
  return { success: true }
  } catch (error) { return { success: false, error: inventoryError(error) } }
}

// ─── MOVE QUOTATION TO DRAFT ────────────────────────

export async function moveQuotationToDraft(quotationId: number) {
  await requireSection("quotations");
  const quotation = await prisma.quotation.findUnique({
    where: { id: quotationId },
    include: { contact: true, items: true },
  })
  if (!quotation) return { success: false, error: 'Quotation not found' }

  const linked = await liveOrderFor(prisma, quotationId);
  if (linked) return { success: false, error: `This quotation is order ${linked.displayId}. Cancel that order first.` };

  const now = new Date()
  const expiresAt = getDraftExpiry(now)

  const snapshot = {
    displayId: quotation.displayId,
    customer: quotation.contact.name,
    phone: quotation.contact.phone,
    email: quotation.contact.email,
    address: quotation.contact.address,
    date: quotation.date.toISOString(),
    validUntil: quotation.validUntil?.toISOString() || null,
    projectName: quotation.projectName,
    deliveryMode: quotation.deliveryMode,
    roadPermit: quotation.roadPermit,
    emailId: quotation.emailId,
    contactPerson: quotation.contactPerson,
    dispatchAddress: quotation.dispatchAddress,
    installationPercent: quotation.installationPercent,
    discountType: quotation.discountType,
    discountValue: quotation.discountValue,
    discountAmount: quotation.discountAmount,
    installationCharge: quotation.installationCharge,
    freightCharge: quotation.freightCharge,
    loadingCharge: quotation.loadingCharge,
    gstPercent: quotation.gstPercent,
    gstAmount: quotation.gstAmount,
    totalBeforeTax: quotation.totalBeforeTax,
    grandTotal: quotation.grandTotal,
    notes: quotation.notes,
    termsAndConditions: quotation.termsAndConditions,
    status: quotation.status,
    items: quotation.items.map(item => ({
      productId: item.productId,
      name: item.name,
      sku: item.sku,
      description: item.description,
      quantity: item.quantity,
      rate: item.rate,
      amount: item.amount,
      referenceImage: item.referenceImage,
      sortOrder: item.sortOrder,
    })),
    title: quotation.contact.name,
    subtitle: `Quotation · ${quotation.displayId}`,
  }

  await prisma.$transaction([
    prisma.draft.create({
      data: {
        sourceType: 'Quotation',
        sourceId: quotation.displayId,
        data: snapshot,
        deletedBy: 'Manager',
        deletedAt: now,
        expiresAt,
      },
    }),
    prisma.quotation.delete({ where: { id: quotationId } }),
  ])

  revalidatePath('/quotations')
  revalidatePath('/drafts')
  return { success: true }
}

// ─── MOVE INVOICE TO DRAFT ──────────────────────────

export async function moveInvoiceToDraft(invoiceId: number) {
  try {
  await requireSection("billing");
    await requireRole('ADMIN', 'MANAGER')
  const invoice = await prisma.invoice.findUnique({
    where: { id: invoiceId },
    include: {
      contact: true,
      items: true,
      payments: true,
      creditNotes: true,
      eWayBills: true,
      salesperson: { select: { name: true } },
    },
  })
  if (!invoice) return { success: false, error: 'Invoice not found' }

  const now = new Date()
  const expiresAt = getDraftExpiry(now)

  const snapshot = {
    displayId: invoice.displayId,
    customer: invoice.contact.name,
    phone: invoice.contact.phone,
    email: invoice.contact.email,
    address: invoice.contact.address,
    subtotal: invoice.subtotal,
    discount: invoice.discount,
    discountType: invoice.discountType,
    gst: invoice.gst,
    cgst: invoice.cgst,
    sgst: invoice.sgst,
    igst: invoice.igst,
    cess: invoice.cess,
    total: invoice.total,
    amountPaid: invoice.amountPaid,
    balanceDue: invoice.balanceDue,
    paymentMethod: invoice.paymentMethod,
    paymentStatus: invoice.paymentStatus,
    invoiceStatus: invoice.invoiceStatus,
    transportCost: invoice.transportCost,
    supplyType: invoice.supplyType,
    placeOfSupply: invoice.placeOfSupply,
    isRCM: invoice.isRCM,
    date: invoice.date.toISOString(),
    time: invoice.time,
    dueDate: invoice.dueDate?.toISOString() || null,
    salespersonId: invoice.salespersonId,
    salesperson: invoice.salesperson?.name || null,
    notes: invoice.notes,
    heldAt: invoice.heldAt?.toISOString() || null,
    items: invoice.items.map(item => ({
      productId: item.productId,
      name: item.name,
      sku: item.sku,
      quantity: item.quantity,
      price: item.price,
      hsnCode: item.hsnCode,
      gstRate: item.gstRate,
      cgst: item.cgst,
      sgst: item.sgst,
      igst: item.igst,
      cess: item.cess,
      taxableAmount: item.taxableAmount,
    })),
    payments: invoice.payments.map(p => ({
      amount: p.amount,
      method: p.method,
      reference: p.reference,
      notes: p.notes,
      date: p.date.toISOString(),
    })),
    creditNotes: invoice.creditNotes.map(cn => ({
      displayId: cn.displayId,
      amount: cn.amount,
      reason: cn.reason,
      date: cn.date.toISOString(),
    })),
    eWayBills: invoice.eWayBills.map(ewb => ({
      ewbNumber: ewb.ewbNumber,
      vehicleNo: ewb.vehicleNo,
      transporterGSTIN: ewb.transporterGSTIN,
      transporterName: ewb.transporterName,
      fromAddress: ewb.fromAddress,
      toAddress: ewb.toAddress,
      distance: ewb.distance,
      goodsDesc: ewb.goodsDesc,
      hsnCode: ewb.hsnCode,
      quantity: ewb.quantity,
      value: ewb.value,
      validFrom: ewb.validFrom?.toISOString() || null,
      validUntil: ewb.validUntil?.toISOString() || null,
      status: ewb.status,
      notes: ewb.notes,
      createdAt: ewb.createdAt.toISOString(),
    })),
    title: invoice.contact.name,
    subtitle: `Invoice · ${invoice.displayId}`,
  }

  await inventoryTransaction(prisma, async (tx) => {
    await tx.$queryRaw`SELECT id FROM "Invoice" WHERE id = ${invoiceId} FOR UPDATE`
    const current = await tx.invoice.findUnique({ where: { id: invoiceId }, include: { payments: true, creditNotes: true, eWayBills: true } })
    if (!current || current.updatedAt.getTime() !== invoice.updatedAt.getTime()) throw new Error('Invoice changed; refresh before moving to drafts');
      // An order's bill has no stock history of its own, so the check below would not protect it.
      if (current.orderId)
        throw new Error("This bill belongs to a sales order. Cancel it instead of moving it to drafts")
    if (current.amountPaid || current.payments.length || current.creditNotes.length || current.eWayBills.length || await tx.dailyPayment.count({ where: { invoiceId } }) || await tx.stockLedger.count({ where: { referenceType: 'Invoice', referenceId: invoiceId } })) throw new Error('Invoice has stock/financial history. Cancel an unpaid invoice or use a credit note; do not delete its audit trail')
    await tx.draft.create({
      data: {
        sourceType: 'Invoice',
        sourceId: invoice.displayId,
        data: snapshot,
        deletedBy: 'Manager',
        deletedAt: now,
        expiresAt,
      },
    })

    await tx.creditNote.deleteMany({ where: { invoiceId } })
    await tx.eWayBill.deleteMany({ where: { invoiceId } })
    await tx.invoice.delete({ where: { id: invoiceId } })
  })

  revalidatePath('/billing')
  revalidatePath('/drafts')
  return { success: true }
  } catch (error) { return { success: false, error: inventoryError(error) } }
}

// ─── MOVE PURCHASE ORDER TO DRAFT ───────────────────

export async function movePurchaseOrderToDraft(poId: number) {
  try { await requireSection("purchases");
    await requireRole('ADMIN', 'MANAGER') } catch { return { success: false, error: 'Access denied' } }
  try {

  const po = await prisma.purchaseOrder.findUnique({
    where: { id: poId },
    include: { supplier: true, items: true, payments: true },
  })
  if (!po) return { success: false, error: 'Purchase order not found' }

  const now = new Date()
  const expiresAt = getDraftExpiry(now)

  const receivedItems = po.items.filter(i => i.receivedQty > 0)
  if (receivedItems.length > 0) {
    const productIds = Array.from(new Set(receivedItems.map(i => i.productId)))
    const products = await prisma.product.findMany({
      where: { id: { in: productIds } },
      select: { id: true, stock: true, name: true },
    })
    const productById = new Map(products.map(p => [p.id, p]))

    for (const item of receivedItems) {
      const product = productById.get(item.productId)
      if (!product) return { success: false, error: `Product not found for item ${item.name}` }
      if (product.stock < item.receivedQty) {
        return { success: false, error: `Cannot delete PO: stock for ${product.name} is below received quantity.` }
      }
    }
  }

  const snapshot = {
    displayId: po.displayId,
    supplierId: po.supplierId,
    supplierName: po.supplier?.name,
    supplierPhone: po.supplier?.phone,
    supplierEmail: po.supplier?.email,
    supplierAddress: po.supplier?.address,
    supplierContactPerson: po.supplier?.contactPerson,
    status: po.status,
    subtotal: po.subtotal,
    discount: po.discount,
    gst: po.gst,
    cgst: po.cgst,
    sgst: po.sgst,
    igst: po.igst,
    total: po.total,
    amountPaid: po.amountPaid,
    balanceDue: po.balanceDue,
    isRCM: po.isRCM,
    itcEligible: po.itcEligible,
    itcCategory: po.itcCategory,
    date: po.date.toISOString(),
    expectedDate: po.expectedDate?.toISOString() || null,
    receivedAt: po.receivedAt?.toISOString() || null,
    notes: po.notes,
    createdBy: po.createdBy,
    items: po.items.map(item => ({
      productId: item.productId,
      name: item.name,
      sku: item.sku,
      hsnCode: item.hsnCode,
      quantity: item.quantity,
      receivedQty: item.receivedQty,
      unitCost: item.unitCost,
      gstRate: item.gstRate,
      amount: item.amount,
    })),
    payments: po.payments.map(p => ({
      amount: p.amount,
      method: p.method,
      reference: p.reference,
      notes: p.notes,
      paidAt: p.paidAt.toISOString(),
      createdBy: p.createdBy,
    })),
    title: po.supplier?.name || 'Purchase Order',
    subtitle: `PO · ${po.displayId}`,
  }

  await inventoryTransaction(prisma, async (tx) => {
    await tx.$queryRaw`SELECT id FROM "PurchaseOrder" WHERE id = ${poId} FOR UPDATE`
    const current = await tx.purchaseOrder.findUnique({ where: { id: poId } })
    if (!current || current.updatedAt.getTime() !== po.updatedAt.getTime()) throw new Error('Purchase order changed. Refresh before moving it to drafts.')
    if (current.amountPaid > 0 || await tx.purchasePayment.count({ where: { poId } }) || await tx.purchaseReturn.count({ where: { poId } })) throw new Error('A purchase with payments or returns cannot move to drafts; preserve its financial history')
    await lockProducts(tx, receivedItems.map(item => item.productId))
    if (receivedItems.length > 0) {
      for (const item of receivedItems) {
        const receipts = await tx.batchMovement.findMany({ where: { quantity: { gt: 0 }, stockLedger: { productId: item.productId, referenceType: 'PurchaseOrder', referenceId: poId } } })
        const batchIds = [...new Set(receipts.flatMap((row: { batchId: number | null }) => row.batchId ? [row.batchId] : []))]
        await moveTotalStock(tx, item.productId, -item.receivedQty, 'OUT', { referenceType: 'PurchaseOrder', referenceId: poId, notes: `Reversal for deleted PO ${po.displayId}`, createdBy: 'Purchases', reverseBatches: true, ...(batchIds.length ? { onlyBatchIds: batchIds } : {}) })
        await tx.stockUpdate.create({
          data: {
            product: item.name,
            warehouse: 'Main',
            action: 'Remove',
            quantity: item.receivedQty,
            date: now,
            time: now.toTimeString().split(' ')[0],
          },
        })
      }
    }

    await tx.draft.create({
      data: {
        sourceType: 'PurchaseOrder',
        sourceId: po.displayId,
        data: snapshot,
        deletedBy: 'Manager',
        deletedAt: now,
        expiresAt,
      },
    })

    await tx.purchaseOrder.delete({ where: { id: poId } })
  })

  revalidatePath('/purchases')
  revalidatePath('/inventory')
  revalidatePath('/drafts')
  revalidatePath('/godowns')
  return { success: true }
  } catch (error) { return { success: false, error: inventoryError(error) } }
}

// ─── MOVE EXPENSE TO DRAFT ──────────────────────────

export async function moveExpenseToDraft(expenseId: number) {
  await requireSection("expenses");
  const expense = await prisma.expense.findUnique({
    where: { id: expenseId },
    include: { category: true, staff: { select: { name: true } } },
  })
  if (!expense) return { success: false, error: 'Expense not found' }

  const now = new Date()
  const expiresAt = getDraftExpiry(now)

  const snapshot = {
    displayId: `EXP-${expense.id}`,
    date: expense.date.toISOString(),
    categoryId: expense.categoryId,
    categoryName: expense.category?.name,
    categoryColor: expense.category?.color,
    categoryIcon: expense.category?.icon,
    amount: expense.amount,
    description: expense.description,
    paymentMode: expense.paymentMode,
    reference: expense.reference,
    receipt: expense.receipt,
    vendor: expense.vendor,
    staffId: expense.staffId,
    staffName: expense.staff?.name || null,
    status: expense.status,
    approvedBy: expense.approvedBy,
    isRecurring: expense.isRecurring,
    notes: expense.notes,
    title: expense.vendor || expense.description,
    subtitle: `Expense · ₹${expense.amount}`,
  }

  await prisma.$transaction(async (tx) => {
    if (expense.paymentMode === 'Cash') {
      const dateOnly = new Date(expense.date.toISOString().split('T')[0] + 'T00:00:00')
      await tx.dailyCashRegister.updateMany({
        where: { date: dateOnly },
        data: { cashOut: { decrement: expense.amount } },
      })
    }

    await tx.draft.create({
      data: {
        sourceType: 'Expense',
        sourceId: snapshot.displayId,
        data: snapshot,
        deletedBy: 'Manager',
        deletedAt: now,
        expiresAt,
      },
    })

    await tx.expense.delete({ where: { id: expenseId } })
  })

  revalidatePath('/expenses')
  revalidatePath('/drafts')
  return { success: true }
}

// ─── MOVE PRODUCT TO DRAFT ──────────────────────────

export async function moveProductToDraft(productId: number, expectedCategory?: 'Raw Material') {
  await requireSection("inventory", "manufacturing");
  let actor: string
  try { actor = (await requireRole('ADMIN', 'MANAGER')).user.name } catch { return { success: false, error: 'Manager access required' } }
  try {
  const result = await inventoryTransaction(prisma, tx => moveInventoryProductToDraft(tx, productId, actor, expectedCategory))

  revalidatePath('/inventory')
  revalidatePath('/drafts')
  revalidatePath('/manufacturing')
  revalidatePath('/godowns')
  return result
  } catch (error) { return { success: false, error: inventoryError(error) } }
}

export async function moveProductsToDraft(productIds: unknown, expectedCategory?: 'Raw Material', options?: { archiveStocked?: boolean }) {
  await requireSection("inventory", "manufacturing");
  let actor: string
  try { actor = (await requireRole('ADMIN', 'MANAGER')).user.name } catch { return { success: false, error: 'Manager access required' } }
  const parsed = z.array(z.number().int().positive()).min(1).max(1000).safeParse(productIds)
  if (!parsed.success) return { success: false, error: 'Select between 1 and 1,000 valid items' }
  const policy = z.object({ archiveStocked: z.boolean().optional() }).strict().safeParse(options || {})
  if (!policy.success || (policy.data.archiveStocked && expectedCategory !== 'Raw Material')) return { success: false, error: 'Invalid raw-material archive option' }
  // One request, independent item transactions: protected items remain untouched
  // and every successful deletion has its own recoverable history snapshot.
  const data = await moveInventoryProductsToDraft(prisma, parsed.data, actor, expectedCategory, policy.data.archiveStocked === true)
  revalidatePath('/inventory'); revalidatePath('/manufacturing'); revalidatePath('/godowns'); revalidatePath('/drafts')
  return { success: true, data }
}

// ─── GET ALL DRAFTS ────────────────────────────────────

export async function getDrafts() {
  try { await requireSection("drafts") } catch { return { success: false, error: 'Manager access required', data: [] } }
  // Auto-purge expired drafts first
  await prisma.draft.deleteMany({
    where: { expiresAt: { lt: new Date() } },
  })

  const drafts = await prisma.draft.findMany({
    orderBy: { deletedAt: 'desc' },
  })

  return {
    success: true,
    data: drafts.map(d => ({
      id: d.id,
      sourceType: d.sourceType,
      sourceId: d.sourceId,
      data: d.data as Record<string, unknown>,
      deletedBy: d.deletedBy,
      deletedAt: d.deletedAt.toISOString(),
      expiresAt: d.expiresAt.toISOString(),
      daysLeft: Math.max(0, Math.ceil((d.expiresAt.getTime() - Date.now()) / (1000 * 60 * 60 * 24))),
    })),
  }
}

// ─── RESTORE CUSTOM ORDER FROM DRAFT ───────────────────

export async function restoreFromDraft(draftId: number) {
  try { await requireSection("drafts");
    await requireRole('ADMIN', 'MANAGER') } catch { return { success: false, error: 'Manager access required' } }
  try {
  const draft = await prisma.draft.findUnique({ where: { id: draftId } })
  if (!draft) return { success: false, error: 'Draft not found' }

  if (draft.sourceType === 'CustomOrder') {
    const data = draft.data as Record<string, any>
    const displayId = await inventoryTransaction(prisma, async tx => {
      await tx.$queryRaw`SELECT id FROM "Draft" WHERE id = ${draftId} FOR UPDATE`
      if (!await tx.draft.findUnique({ where: { id: draftId } })) throw new Error('Draft was already restored')
      let contact = await tx.contact.findFirst({ where: { phone: data.phone } })
      if (!contact) contact = await tx.contact.create({ data: { name: data.customer, phone: data.phone, address: data.address, source: 'Custom Order' } })
      const displayId = await nextDocumentId(tx, 'customOrder', 'CUS-')
      await activeStaff(tx, data.assignedStaffId)
      const referenceProductId = data.referenceProductId || data.referenceProduct?.id || null
      if (referenceProductId && !await tx.product.findUnique({ where: { id: referenceProductId } })) throw new Error('Reference product no longer exists')
      await tx.customOrder.create({ data: {
        displayId, contactId: contact.id, phone: data.phone, address: data.address, type: data.type,
        status: ['MEASUREMENT_SCHEDULED', 'IN_PRODUCTION', 'QUALITY_CHECK', 'DELIVERED'].includes(data.status) ? data.status : 'MEASUREMENT_SCHEDULED',
        assignedStaffId: data.assignedStaffId || null, referenceProductId,
        date: data.date ? new Date(data.date) : draft.deletedAt,
        estimatedDelivery: data.estimatedDelivery ? new Date(data.estimatedDelivery) : null,
        measurements: data.measurements || undefined, photos: data.photos || [], referenceImages: data.referenceImages || [],
        materials: data.materials || null, color: data.color || null, quotedPrice: data.quotedPrice ?? null,
        advancePaid: data.advancePaid || 0, productionNotes: data.productionNotes || null,
        timeline: { create: (data.timeline || []).map((entry: any) => ({ ...entry, date: new Date(entry.date) })) },
      } })
      await tx.draft.delete({ where: { id: draftId } })
      return displayId
    })
    revalidatePath('/custom-orders'); revalidatePath('/staff-portal'); revalidatePath('/drafts')
    return { success: true, data: { displayId } }
  }

  if (draft.sourceType === 'FieldVisit') {
    const data = draft.data as Record<string, unknown>

    // Generate new displayId
    const count = await prisma.fieldVisit.count({ where: { staffId: data.staffId as number, customOrderId: null } })
    const displayId = `SV-${data.staffId}-${count + 1}`

    await prisma.$transaction([
      prisma.fieldVisit.create({
        data: {
          displayId,
          staffId: data.staffId as number,
          customer: data.customer as string,
          address: data.address as string,
          date: new Date(data.date as string),
          time: data.time as string,
          status: data.status as string || 'Completed',
          type: data.type as string,
          notes: data.notes as string || null,
          staffNotes: data.staffNotes as string || null,
          measurements: data.measurements as object || undefined,
          photos: data.photos as number || 0,
          photoUrls: (data.photoUrls as string[]) || [],
        },
      }),
      prisma.draft.delete({ where: { id: draftId } }),
    ])

    revalidatePath('/staff-portal')
    revalidatePath('/staff')
    revalidatePath('/drafts')
    return { success: true, data: { displayId } }
  }

  if (draft.sourceType === 'Lead') {
    const data = draft.data as Record<string, any>

    let contact = await prisma.contact.findFirst({ where: { phone: data.phone as string } })
    if (!contact) {
      contact = await prisma.contact.create({
        data: {
          name: data.customer as string,
          phone: data.phone as string,
          email: (data.email as string) || null,
          address: (data.address as string) || null,
          source: 'Lead',
        },
      })
    } else if (
      (data.customer && contact.name !== data.customer) ||
      (data.email && contact.email !== data.email) ||
      (data.address && contact.address !== data.address)
    ) {
      contact = await prisma.contact.update({
        where: { id: contact.id },
        data: {
          name: data.customer as string,
          email: (data.email as string) || contact.email,
          address: (data.address as string) || contact.address,
        },
      })
    }

    const lead = await prisma.$transaction(async (tx) => {
      const created = await tx.lead.create({
        data: {
          contactId: contact.id,
          interest: data.interest as string,
          budget: (data.budget as string) || null,
          status: coerceEnum(data.status, leadStatusValues, LeadStatus.NEW),
          source: (data.source as string) || null,
          date: data.date ? new Date(data.date as string) : new Date(),
          notes: (data.notes as string) || null,
          assignedToId: (data.assignedToId as number) || null,
          followUps: {
            create: Array.isArray(data.followUps)
              ? data.followUps.map((f: any) => ({
                day: f.day,
                message: f.message,
                sent: !!f.sent,
                date: new Date(f.date),
              }))
              : [],
          },
        },
      })

      await tx.draft.delete({ where: { id: draftId } })
      return created
    })

    revalidatePath('/leads')
    revalidatePath('/drafts')
    return { success: true, data: { id: lead.id } }
  }

  if (draft.sourceType === 'Walkin') {
    const data = draft.data as Record<string, any>

    let contact = await prisma.contact.findFirst({ where: { phone: data.phone as string } })
    if (!contact) {
      contact = await prisma.contact.create({
        data: {
          name: data.customer as string,
          phone: data.phone as string,
          email: (data.email as string) || null,
          address: (data.address as string) || null,
          source: 'Walk-in',
        },
      })
    } else if (
      (data.customer && contact.name !== data.customer) ||
      (data.email && contact.email !== data.email) ||
      (data.address && contact.address !== data.address)
    ) {
      contact = await prisma.contact.update({
        where: { id: contact.id },
        data: {
          name: data.customer as string,
          email: (data.email as string) || contact.email,
          address: (data.address as string) || contact.address,
        },
      })
    }

    const walkin = await prisma.$transaction(async (tx) => {
      const created = await tx.walkin.create({
        data: {
          contactId: contact.id,
          requirement: data.requirement as string,
          assignedToId: (data.assignedToId as number) || null,
          date: data.date ? new Date(data.date as string) : new Date(),
          time: data.time as string,
          status: coerceEnum(data.status, walkinStatusValues, WalkinStatus.BROWSING),
          budget: (data.budget as string) || null,
          notes: (data.notes as string) || null,
          source: (data.source as string) || 'Walk-in',
          visitDuration: (data.visitDuration as string) || null,
        },
      })

      await tx.draft.delete({ where: { id: draftId } })
      return created
    })

    revalidatePath('/walkins')
    revalidatePath('/drafts')
    return { success: true, data: { id: walkin.id } }
  }

  if (draft.sourceType === 'Appointment') {
    const data = draft.data as Record<string, any>

    let contact = await prisma.contact.findFirst({ where: { phone: data.phone as string } })
    if (!contact) {
      contact = await prisma.contact.create({
        data: {
          name: data.customer as string,
          phone: data.phone as string,
          address: (data.address as string) || null,
          source: 'Appointment',
        },
      })
    } else if (
      (data.customer && contact.name !== data.customer) ||
      (data.address && contact.address !== data.address)
    ) {
      contact = await prisma.contact.update({
        where: { id: contact.id },
        data: {
          name: data.customer as string,
          address: (data.address as string) || contact.address,
        },
      })
    }

    const appointment = await prisma.$transaction(async (tx) => {
      const created = await tx.appointment.create({
        data: {
          contactId: contact.id,
          date: data.date ? new Date(data.date as string) : new Date(),
          time: data.time as string,
          purpose: data.purpose as string,
          status: (data.status as string) || 'Scheduled',
          notes: (data.notes as string) || null,
        },
      })

      await tx.draft.delete({ where: { id: draftId } })
      return created
    })

    revalidatePath('/appointments')
    revalidatePath('/drafts')
    return { success: true, data: { id: appointment.id } }
  }

  if (draft.sourceType === 'Order') {
    const data = draft.data as Record<string, any>

    const productId = data.productId as number
    const quantity = data.quantity as number
    const orderSource = coerceEnum(data.source, orderSourceValues, OrderSource.STORE);
      // Older drafts have no flag: they had taken stock if the source does.
    const shouldDeductStock = ['STORE', 'SHOPIFY'].includes(orderSource) && data.stockIssued !== false

    let contact = await prisma.contact.findFirst({ where: { phone: data.phone as string } })
    if (!contact) {
      contact = await prisma.contact.create({
        data: {
          name: data.customer as string,
          phone: data.phone as string,
          address: (data.address as string) || null,
          source: 'Order',
        },
      })
    }

    const product = await prisma.product.findUnique({ where: { id: productId } })
    if (!product) return { success: false, error: 'Product not found for this order' }

    let usingGodownStock = false
    let targetGodownId: number | undefined = data.godownId as number | undefined
    if (shouldDeductStock) {
      const godownCount = await prisma.godown.count()
      usingGodownStock = godownCount > 0

      if (usingGodownStock) {
        if (!targetGodownId) {
          const defaultGodown = await prisma.godown.findFirst({ where: { isDefault: true } }) || await prisma.godown.findFirst({ orderBy: { id: 'asc' } })
          if (!defaultGodown) return { success: false, error: 'No godown available for this order' }
          targetGodownId = defaultGodown.id
        }

        const godownStock = await prisma.godownStock.findUnique({
          where: { productId_godownId: { productId, godownId: targetGodownId } },
          select: { quantity: true },
        })
        const available = godownStock?.quantity || 0
        if (available < quantity) {
          return { success: false, error: `Insufficient stock in selected godown (${available} available)` }
        }
      } else if (product.stock < quantity) {
        return { success: false, error: `Only ${product.stock} units in stock` }
      }
    }

    const prefix = orderSource === 'STORE' ? 'ORD' : orderSource === 'AMAZON' ? 'AMZ' : orderSource === 'FLIPKART' ? 'FK' : 'SHP'
    const lastOrder = await prisma.order.findFirst({
      where: { displayId: { startsWith: prefix } },
      orderBy: { id: 'desc' },
      select: { displayId: true },
    })
    let nextNum = 1
    if (lastOrder?.displayId) {
      const match = lastOrder.displayId.match(/(\d+)$/)
      if (match) nextNum = parseInt(match[1]) + 1
    }
    const displayId = `${prefix}-${String(nextNum).padStart(4, '0')}`

    await inventoryTransaction(prisma, async (tx) => {
      await tx.$queryRaw`SELECT id FROM "Draft" WHERE id = ${draftId} FOR UPDATE`
      if (!await tx.draft.findUnique({ where: { id: draftId } })) throw new Error('Draft was already restored')
      await lockProducts(tx, [productId])
      const created = await tx.order.create({
        data: {
          displayId,
          contactId: contact.id,
          productId,
          quantity,
          amount: data.amount as number,
          source: orderSource,
          payment: coerceEnum(data.payment, paymentStatusValues, PaymentStatus.PENDING),
          status: coerceEnum(data.status, orderStatusValues, OrderStatus.CONFIRMED),
          date: data.date ? new Date(data.date as string) : new Date(),
          deliveryDate: data.deliveryDate ? new Date(data.deliveryDate as string) : null,
          notes: (data.notes as string) || null,
          godownId: targetGodownId,
            stockIssuedAt: shouldDeductStock ? new Date() : null,
            items: {
              create: {
                productId,
                name: product.name,
                sku: product.sku,
                quantity,
                price: Math.round((data.amount as number) / Math.max(1, quantity)),
              },
            },
        },
      })

      if (shouldDeductStock) {
        if (usingGodownStock && targetGodownId) {
          await adjustGodownStockWithTx(tx, {
            productId,
            godownId: targetGodownId,
            quantity: -quantity,
            entryType: 'OUT',
            referenceType: 'Order',
            referenceId: created.id,
            notes: `Restored order ${displayId}`,
            createdBy: 'Orders',
          })
          await tx.product.update({
            where: { id: productId },
            data: { sold: { increment: quantity } },
          })
        } else {
          await moveTotalStock(tx, productId, -quantity, 'OUT', { referenceType: 'Order', referenceId: created.id, notes: `Restored order ${displayId}`, createdBy: 'Orders' })
          await tx.product.update({
            where: { id: productId },
            data: {
              sold: { increment: quantity },
            },
          })
        }
      }

      await tx.draft.delete({ where: { id: draftId } })
    })

    revalidatePath('/orders')
    revalidatePath('/inventory')
    revalidatePath('/drafts')
    return { success: true, data: { displayId } }
  }

  if (draft.sourceType === 'Quotation') {
    const data = draft.data as Record<string, any>

    let contact = await prisma.contact.findFirst({ where: { phone: data.phone as string } })
    if (!contact) {
      contact = await prisma.contact.create({
        data: {
          name: data.customer as string,
          phone: data.phone as string,
          email: (data.email as string) || null,
          address: (data.address as string) || null,
          source: 'Quotation',
        },
      })
    }

    const items = Array.isArray(data.items) ? data.items : []
    const productIds = Array.from(new Set(items.map((item: any) => item.productId).filter(Boolean)))
    if (productIds.length > 0) {
      const products = await prisma.product.findMany({ where: { id: { in: productIds } }, select: { id: true } })
      const existingIds = new Set(products.map(p => p.id))
      const missing = productIds.filter(id => !existingIds.has(id))
      if (missing.length > 0) {
        return { success: false, error: 'One or more products for this quotation no longer exist' }
      }
    }

    const lastQuotation = await prisma.quotation.findFirst({ orderBy: { id: 'desc' }, select: { displayId: true } })
    let nextNum = 1000
    if (lastQuotation?.displayId) {
      const match = lastQuotation.displayId.match(/(\d+)$/)
      if (match) nextNum = parseInt(match[1]) + 1
    }
    const displayId = `Q.${nextNum}`

    await prisma.$transaction(async (tx) => {
      await tx.quotation.create({
        data: {
          displayId,
          contactId: contact.id,
          date: data.date ? new Date(data.date as string) : new Date(),
          validUntil: data.validUntil ? new Date(data.validUntil as string) : null,
          projectName: (data.projectName as string) || null,
          deliveryMode: (data.deliveryMode as string) || null,
          roadPermit: (data.roadPermit as string) || null,
          emailId: (data.emailId as string) || null,
          contactPerson: (data.contactPerson as string) || null,
          dispatchAddress: (data.dispatchAddress as string) || null,
          installationPercent: data.installationPercent as number,
          discountType: (data.discountType as string) || 'PERCENT',
          discountValue: Number(data.discountValue || 0),
          discountAmount: Number(data.discountAmount || 0),
          installationCharge: data.installationCharge as number,
          freightCharge: data.freightCharge as number,
          loadingCharge: data.loadingCharge as number,
          gstPercent: data.gstPercent as number,
          gstAmount: data.gstAmount as number,
          totalBeforeTax: data.totalBeforeTax as number,
          grandTotal: data.grandTotal as number,
          notes: (data.notes as string) || null,
          termsAndConditions: Array.isArray(data.termsAndConditions) ? data.termsAndConditions : [],
          status: coerceEnum(data.status, quotationStatusValues, QuotationStatus.DRAFT),
          items: {
            create: items.map((item: any) => ({
              productId: item.productId || null,
              name: item.name,
              sku: item.sku || null,
              description: item.description || null,
              quantity: item.quantity,
              rate: item.rate,
              amount: item.amount,
              referenceImage: item.referenceImage || null,
              sortOrder: item.sortOrder || 0,
            })),
          },
        },
      })

      await tx.draft.delete({ where: { id: draftId } })
    })

    revalidatePath('/quotations')
    revalidatePath('/drafts')
    return { success: true, data: { displayId } }
  }

  if (draft.sourceType === 'Invoice') {
    const data = draft.data as Record<string, any>

    const restoredDisplayId = await inventoryTransaction(prisma, async tx => {
    await tx.$queryRaw`SELECT id FROM "Draft" WHERE id = ${draftId} FOR UPDATE`
    if (!await tx.draft.findUnique({ where: { id: draftId } })) throw new Error('Draft was already restored')
    let contact = await tx.contact.findFirst({ where: { phone: data.phone as string } })
    if (!contact) {
      contact = await tx.contact.create({
        data: {
          name: data.customer as string,
          phone: data.phone as string,
          email: (data.email as string) || null,
          address: (data.address as string) || null,
          source: 'Invoice',
        },
      })
    } else if (
      (data.customer && contact.name !== data.customer) ||
      (data.address && contact.address !== data.address)
    ) {
      contact = await tx.contact.update({
        where: { id: contact.id },
        data: {
          name: data.customer as string,
          address: (data.address as string) || contact.address,
        },
      })
    }

    const items = Array.isArray(data.items) ? data.items : []
    if (items.length === 0) throw new Error('Invoice items missing')

    const productIds = Array.from(new Set(items.map((item: any) => item.productId)))
    const products = await tx.product.findMany({ where: { id: { in: productIds } }, select: { id: true } })
    const existingIds = new Set(products.map(p => p.id))
    const missing = productIds.filter(id => !existingIds.has(id))
    if (missing.length > 0) throw new Error('One or more products for this invoice no longer exist')

    const settings = await tx.storeSettings.findUnique({ where: { id: 1 } })
    const displayId = await nextDocumentId(tx, 'invoice', (settings?.invoicePrefix || 'INV-').trim() || 'INV-', settings?.invoicePadding ?? 4)
      const invoice = await tx.invoice.create({
        data: {
          displayId,
          contactId: contact.id,
          subtotal: data.subtotal as number,
          discount: data.discount as number,
          discountType: (data.discountType as string) || 'none',
          gst: data.gst as number,
          cgst: data.cgst as number,
          sgst: data.sgst as number,
          igst: data.igst as number,
          cess: data.cess as number,
          total: data.total as number,
          amountPaid: data.amountPaid as number,
          balanceDue: data.balanceDue as number,
          paymentMethod: data.paymentMethod as string,
          paymentStatus: coerceEnum(data.paymentStatus, paymentStatusValues, PaymentStatus.PENDING),
          invoiceStatus: coerceEnum(data.invoiceStatus, invoiceStatusValues, InvoiceStatus.ACTIVE),
          transportCost: (data.transportCost as number) || 0,
          supplyType: (data.supplyType as string) || 'INTRASTATE',
          placeOfSupply: (data.placeOfSupply as string) || null,
          isRCM: !!data.isRCM,
          date: data.date ? new Date(data.date as string) : new Date(),
          time: data.time as string,
          dueDate: data.dueDate ? new Date(data.dueDate as string) : null,
          salespersonId: (data.salespersonId as number) || null,
          notes: (data.notes as string) || null,
          heldAt: data.heldAt ? new Date(data.heldAt as string) : null,
          items: {
            create: items.map((item: any) => ({
              productId: item.productId,
              name: item.name,
              sku: item.sku || '',
              quantity: item.quantity,
              price: item.price,
              hsnCode: item.hsnCode || null,
              gstRate: item.gstRate ?? 18,
              cgst: item.cgst || 0,
              sgst: item.sgst || 0,
              igst: item.igst || 0,
              cess: item.cess || 0,
              taxableAmount: item.taxableAmount || 0,
            })),
          },
          payments: {
            create: Array.isArray(data.payments)
              ? data.payments.map((p: any) => ({
                amount: p.amount,
                method: p.method,
                reference: p.reference || null,
                notes: p.notes || null,
                date: p.date ? new Date(p.date) : new Date(),
              }))
              : [],
          },
        },
      })

      if (Array.isArray(data.creditNotes) && data.creditNotes.length > 0) {
        for (const cn of data.creditNotes) {
          const creditDisplayId = await nextDocumentId(tx, 'creditNote', 'CN-')
          await tx.creditNote.create({ data: { displayId: creditDisplayId, invoiceId: invoice.id, amount: cn.amount, reason: cn.reason, date: cn.date ? new Date(cn.date) : new Date() } })
        }
      }

      if (Array.isArray(data.eWayBills) && data.eWayBills.length > 0) {
        await tx.eWayBill.createMany({
          data: data.eWayBills.map((ewb: any) => ({
            invoiceId: invoice.id,
            ewbNumber: ewb.ewbNumber || null,
            vehicleNo: ewb.vehicleNo || null,
            transporterGSTIN: ewb.transporterGSTIN || null,
            transporterName: ewb.transporterName || null,
            fromAddress: ewb.fromAddress || null,
            toAddress: ewb.toAddress || null,
            distance: ewb.distance || null,
            goodsDesc: ewb.goodsDesc || null,
            hsnCode: ewb.hsnCode || null,
            quantity: ewb.quantity || null,
            value: ewb.value || 0,
            validFrom: ewb.validFrom ? new Date(ewb.validFrom) : null,
            validUntil: ewb.validUntil ? new Date(ewb.validUntil) : null,
            status: ewb.status || 'GENERATED',
            notes: ewb.notes || null,
          })),
        })
      }

      await tx.draft.delete({ where: { id: draftId } })
      return displayId
    })

    revalidatePath('/billing')
    revalidatePath('/drafts')
    return { success: true, data: { displayId: restoredDisplayId } }
  }

  if (draft.sourceType === 'PurchaseOrder') {
    const data = draft.data as Record<string, any>

    let supplierId = data.supplierId as number | undefined
    if (supplierId) {
      const existing = await prisma.supplier.findUnique({ where: { id: supplierId } })
      if (!existing) supplierId = undefined
    }

    if (!supplierId) {
      const existingByName = data.supplierName
        ? await prisma.supplier.findFirst({ where: { name: data.supplierName as string } })
        : null
      if (existingByName) {
        supplierId = existingByName.id
      } else {
        const created = await prisma.supplier.create({
          data: {
            name: data.supplierName as string,
            phone: (data.supplierPhone as string) || null,
            email: (data.supplierEmail as string) || null,
            address: (data.supplierAddress as string) || null,
            contactPerson: (data.supplierContactPerson as string) || null,
          },
        })
        supplierId = created.id
      }
    }

    const items = Array.isArray(data.items) ? data.items : []
    if (items.length === 0) return { success: false, error: 'Purchase order items missing' }

    const productIds = Array.from(new Set(items.map((item: any) => item.productId)))
    const products = await prisma.product.findMany({ where: { id: { in: productIds } }, select: { id: true } })
    const existingIds = new Set(products.map(p => p.id))
    const missing = productIds.filter(id => !existingIds.has(id))
    if (missing.length > 0) return { success: false, error: 'One or more products for this PO no longer exist' }

    const count = await prisma.purchaseOrder.count()
    const displayId = `PO-${String(count + 1).padStart(4, '0')}`

    await inventoryTransaction(prisma, async (tx) => {
      await tx.$queryRaw`SELECT id FROM "Draft" WHERE id = ${draftId} FOR UPDATE`
      if (!await tx.draft.findUnique({ where: { id: draftId } })) throw new Error('Draft was already restored')
      await lockProducts(tx, productIds)
      const created = await tx.purchaseOrder.create({
        data: {
          displayId,
          supplierId: supplierId as number,
          status: coerceEnum(data.status, poStatusValues, POStatus.DRAFT),
          subtotal: data.subtotal as number,
          discount: data.discount as number,
          gst: data.gst as number,
          cgst: data.cgst as number,
          sgst: data.sgst as number,
          igst: data.igst as number,
          total: data.total as number,
          amountPaid: data.amountPaid as number,
          balanceDue: data.balanceDue as number,
          isRCM: !!data.isRCM,
          itcEligible: data.itcEligible !== false,
          itcCategory: (data.itcCategory as string) || 'INPUTS',
          date: data.date ? new Date(data.date as string) : new Date(),
          expectedDate: data.expectedDate ? new Date(data.expectedDate as string) : null,
          receivedAt: data.receivedAt ? new Date(data.receivedAt as string) : null,
          notes: (data.notes as string) || null,
          createdBy: (data.createdBy as string) || null,
          items: {
            create: items.map((item: any) => ({
              productId: item.productId,
              name: item.name,
              sku: item.sku,
              hsnCode: item.hsnCode || null,
              quantity: item.quantity,
              receivedQty: item.receivedQty || 0,
              unitCost: item.unitCost,
              gstRate: item.gstRate || 18,
              amount: item.amount,
            })),
          },
          payments: {
            create: Array.isArray(data.payments)
              ? data.payments.map((p: any) => ({
                amount: p.amount,
                method: p.method || 'Bank Transfer',
                reference: p.reference || null,
                notes: p.notes || null,
                paidAt: p.paidAt ? new Date(p.paidAt) : new Date(),
                createdBy: p.createdBy || null,
              }))
              : [],
          },
        },
      })

      const receivedItems = items.filter((item: any) => item.receivedQty > 0)
      if (receivedItems.length > 0) {
        for (const item of receivedItems) {
          await moveTotalStock(tx, item.productId, item.receivedQty, 'IN', { referenceType: 'PurchaseOrder', referenceId: created.id, notes: `Restored ${created.displayId}`, createdBy: 'Purchases' })
          await tx.product.update({
            where: { id: item.productId },
            data: {
              costPrice: item.unitCost,
              lastRestocked: new Date(),
            },
          })
          await tx.stockUpdate.create({
            data: {
              product: item.name,
              warehouse: 'Main',
              action: 'Add',
              quantity: item.receivedQty,
              date: new Date(),
              time: new Date().toTimeString().split(' ')[0],
            },
          })
        }
        if (created.status !== 'CANCELLED' && created.status !== 'DRAFT') {
          await tx.purchaseOrder.update({
            where: { id: created.id },
            data: { status: created.status },
          })
        }
      }

      await tx.draft.delete({ where: { id: draftId } })
    })

    revalidatePath('/purchases')
    revalidatePath('/inventory')
    revalidatePath('/drafts')
    return { success: true, data: { displayId } }
  }

  if (draft.sourceType === 'Expense') {
    const data = draft.data as Record<string, any>

    let categoryId = data.categoryId as number | undefined
    if (categoryId) {
      const existing = await prisma.expenseCategory.findUnique({ where: { id: categoryId } })
      if (!existing) categoryId = undefined
    }
    if (!categoryId && data.categoryName) {
      const existingByName = await prisma.expenseCategory.findFirst({ where: { name: data.categoryName as string } })
      if (existingByName) {
        categoryId = existingByName.id
      } else {
        const created = await prisma.expenseCategory.create({
          data: {
            name: data.categoryName as string,
            color: data.categoryColor || null,
            icon: data.categoryIcon || null,
          },
        })
        categoryId = created.id
      }
    }
    if (!categoryId) return { success: false, error: 'Expense category missing' }

    const expense = await prisma.$transaction(async (tx) => {
      const created = await tx.expense.create({
        data: {
          date: data.date ? new Date(data.date as string) : new Date(),
          categoryId,
          amount: data.amount as number,
          description: data.description as string,
          paymentMode: (data.paymentMode as string) || 'Cash',
          reference: (data.reference as string) || null,
          receipt: (data.receipt as string) || null,
          vendor: (data.vendor as string) || null,
          staffId: (data.staffId as number) || null,
          status: (data.status as string) || 'Approved',
          approvedBy: (data.approvedBy as string) || null,
          isRecurring: !!data.isRecurring,
          notes: (data.notes as string) || null,
        },
      })

      if ((data.paymentMode as string) === 'Cash') {
        const dateOnly = new Date(created.date.toISOString().split('T')[0] + 'T00:00:00')
        await tx.dailyCashRegister.upsert({
          where: { date: dateOnly },
          create: { date: dateOnly, cashOut: created.amount },
          update: { cashOut: { increment: created.amount } },
        })
      }

      await tx.draft.delete({ where: { id: draftId } })
      return created
    })

    revalidatePath('/expenses')
    revalidatePath('/drafts')
    return { success: true, data: { id: expense.id } }
  }

  if (draft.sourceType === 'Product') {
    const data = draft.data as Record<string, any>

    const existingSku = await prisma.product.findUnique({ where: { sku: data.sku as string } })
    if (existingSku) return { success: false, error: 'SKU already exists. Update the existing product instead.' }

    let categoryId = data.categoryId as number | undefined
    if (categoryId) {
      const existing = await prisma.category.findUnique({ where: { id: categoryId } })
      if (!existing) categoryId = undefined
    }
    if (!categoryId && data.categoryName) {
      const category = await prisma.category.upsert({
        where: { name: data.categoryName as string },
        update: {},
        create: { name: data.categoryName as string },
      })
      categoryId = category.id
    }
    if (!categoryId) return { success: false, error: 'Product category missing' }

    let warehouseId = data.warehouseId as number | undefined
    if (warehouseId) {
      const existing = await prisma.warehouse.findUnique({ where: { id: warehouseId } })
      if (!existing) warehouseId = undefined
    }
    if (!warehouseId && data.warehouseName) {
      const warehouse = await prisma.warehouse.upsert({
        where: { name: data.warehouseName as string },
        update: {},
        create: { name: data.warehouseName as string },
      })
      warehouseId = warehouse.id
    }

    let stockGroupId = data.stockGroupId as number | undefined
    if (stockGroupId) {
      const existing = await prisma.stockGroup.findUnique({ where: { id: stockGroupId } })
      if (!existing) stockGroupId = undefined
    }
    if (!stockGroupId && data.stockGroupName) {
      const stockGroup = await prisma.stockGroup.upsert({
        where: { name: data.stockGroupName as string },
        update: {},
        create: { name: data.stockGroupName as string },
      })
      stockGroupId = stockGroup.id
    }

    const product = await inventoryTransaction(prisma, async tx => {
    // A repeated restore cannot create a second product after the draft is consumed.
    await tx.$queryRaw`SELECT id FROM "Draft" WHERE id = ${draftId} FOR UPDATE`
    if (!await tx.draft.findUnique({ where: { id: draftId } })) throw new Error('Draft was already restored')
    const restored = await tx.product.create({
      data: {
        sku: data.sku as string,
        name: data.name as string,
        categoryId,
        price: data.price as number,
        stock: 0,
        unitSize: (data.unitSize as number) ?? 1,
        createdAt: data.createdAt ? new Date(data.createdAt as string) : undefined,
        brand: (data.brand as string) || null,
        bulkPrice: (data.bulkPrice as number) ?? null,
        sold: data.sold as number,
        reorderLevel: data.reorderLevel as number,
        image: (data.image as string) || null,
        material: (data.material as string) || null,
        color: (data.color as string) || null,
        description: (data.description as string) || null,
        warehouseId: warehouseId || null,
        lastRestocked: data.lastRestocked ? new Date(data.lastRestocked as string) : null,
        hsnCode: (data.hsnCode as string) || null,
        unitOfMeasure: (data.unitOfMeasure as string) || 'PCS',
        costPrice: (data.costPrice as number) || 0,
        stockGroupId: stockGroupId || null,
      },
    })
    if (data.stockSnapshot !== undefined) await restoreProductStockSnapshot(tx, restored.id, data.stockSnapshot, data.stock as number)
    else {
      if ((data.stock as number) > 0) await moveTotalStock(tx, restored.id, data.stock as number, 'IN', { referenceType: 'Manual', notes: 'Product restored from draft', createdBy: 'Manager' })
      await restoreEmptyGodownStocks(tx, restored.id, data.emptyGodownIds)
    }
    await restoreProductHistory(tx, restored.id, data.inventoryHistory)
    await tx.product.update({ where: { id: restored.id }, data: { lastRestocked: data.lastRestocked ? new Date(data.lastRestocked as string) : null } })
    await tx.draft.delete({ where: { id: draftId } })
    return restored
    })

    revalidatePath('/inventory')
    revalidatePath('/drafts')
    revalidatePath('/manufacturing')
    revalidatePath('/godowns')
    return { success: true, data: { id: product.id } }
  }

  return { success: false, error: 'Unsupported draft type' }
  } catch (error) { return { success: false, error: inventoryError(error) } }
}

// ─── PERMANENTLY DELETE A DRAFT ────────────────────────

export async function permanentlyDeleteDraft(draftId: number) {
  try { await requireSection("drafts");
    await requireRole('ADMIN', 'MANAGER') } catch { return { success: false, error: 'Manager access required' } }
  await prisma.draft.delete({ where: { id: draftId } })
  revalidatePath('/drafts')
  return { success: true }
}
