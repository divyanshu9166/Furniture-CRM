import type { Prisma } from '@prisma/client'
import { lockProducts, moveTotalStock } from '../inventory/stock'
import { validateSellableItems } from '../inventory/products'
import { activeStaff, assertId, billingContact, nextDocumentId } from './documents'
import { applyOrderAdvances, syncOrderPayment } from "./order-payments";
import { assertPayment, calculateBill, invoiceBalance, settleTender } from './rules'
import { validateInvoiceIntent, type CreateInvoiceInput, type UpdateInvoiceInput } from '../validations/invoice'
import { supplyState, validGstin, type InvoiceSnapshot, type InvoiceStore } from '../billing/invoice-document'

export async function lockedInvoice(tx: Prisma.TransactionClient, id: number) {
  assertId(id)
  await tx.$queryRaw`SELECT id FROM "Invoice" WHERE id = ${id} FOR UPDATE`
  const invoice = await tx.invoice.findUnique({ where: { id }, include: { items: true, payments: true, creditNotes: true } })
  if (!invoice) throw new Error('Invoice not found')
  if (invoice.invoiceStatus !== 'ACTIVE') throw new Error('Only active invoices can be changed')
  return invoice
}

export async function issueInvoiceStock(tx: Prisma.TransactionClient, invoice: { id: number; displayId: string; orderId?: number | null; items: { productId: number | null; quantity: number }[] }, actor: string) {
  // A bill raised from an order never moves stock: the order does, on delivery.
  if (invoice.orderId) return;
  const goods = invoice.items.filter((item): item is { productId: number; quantity: number } => item.productId !== null);
  await lockProducts(
    tx,
    goods.map((item) => item.productId))
  const error = await validateSellableItems(tx, goods.map((item) => item.productId))
  if (error) throw new Error(error)
  for (const item of goods) await moveTotalStock(tx, item.productId, -item.quantity, 'OUT', { referenceType: 'Invoice', referenceId: invoice.id, notes: invoice.displayId, createdBy: actor })
}

async function reverseInvoiceStock(tx: Prisma.TransactionClient, id: number, actor: string) {
  // Reverse only net, recorded movements. Never infer old invoices issued stock.
  const ledger = await tx.stockLedger.findMany({ where: { referenceType: 'Invoice', referenceId: id } })
  await lockProducts(tx, ledger.map(row => row.productId))
  const net = new Map<number, number>()
  for (const row of ledger) net.set(row.productId, (net.get(row.productId) || 0) + row.quantity)
  for (const [productId, quantity] of net) if (quantity < 0) await moveTotalStock(tx, productId, -quantity, 'RETURN', { referenceType: 'Invoice', referenceId: id, reverseBatches: true, notes: 'Invoice void/edited stock reversal', createdBy: actor })
}

export async function saveInvoice(tx: Prisma.TransactionClient, input: CreateInvoiceInput | UpdateInvoiceInput, actor: string, id?: number,
  /** Set when the bill is being raised from a sales order. */
  link?: { orderId: number; contactId: number }) {
  validateInvoiceIntent(input)
  const current = id ? await lockedInvoice(tx, id) : null
  if (current && (current.isRCM || current.cess > 0 || !['INTRASTATE', 'INTERSTATE'].includes(current.supplyType))) throw new Error('This specialised GST invoice cannot be edited through standard POS. Preserve its tax history and ask your accountant to use the appropriate adjustment workflow')
  if (current?.creditNotes.length) throw new Error('Invoices with credit notes cannot be edited; preserve the adjustment history')
  if (current && input.payments?.length) throw new Error('Use the payment action to record payments; invoice edits preserve payment history')
  if (current && input.isHeld && !current.heldAt) throw new Error('An issued invoice cannot become a held bill');
  const orderId = link?.orderId ?? current?.orderId ?? null;
  const productIds = input.items.flatMap((item) => (item.productId ? [item.productId] : []));
  if (!orderId && productIds.length !== input.items.length) throw new Error("Every bill line needs a product");
  if (current?.orderId) assertSameGoods(current.items, input.items)
  await activeStaff(tx, input.salespersonId)
  await lockProducts(tx, [...productIds, ...(current?.items.flatMap((item) => (item.productId ? [item.productId] : [])) || [])])
  const error = productIds.length ? await validateSellableItems(tx, productIds) : null
  if (error) throw new Error(error)
  const settings = await tx.storeSettings.findUnique({ where: { id: 1 } })
  const previous = current?.documentSnapshot as InvoiceSnapshot | null | undefined
  const supplierGstin = previous?.version === 1 ? previous.seller.gstNumber : settings?.gstNumber
  const supplyType = input.supplyType || 'INTRASTATE'
  const destination = supplyState(input.placeOfSupply)
  if (validGstin(supplierGstin) && !input.isHeld) {
    if (!destination) throw new Error('A recognised place-of-supply state is required for a GST invoice')
    if ((supplierGstin!.slice(0, 2) !== destination.code) !== (supplyType === 'INTERSTATE')) throw new Error('Supply type must match supplier GST state and place of supply')
  }
  const products = await tx.product.findMany({ where: { id: { in: productIds } } })
  const hsnValues = [...new Set(input.items.map(item => item.hsnCode ?? products.find(p => p.id === item.productId)?.hsnCode).filter((code): code is string => !!code))]
  const hsnCodes = hsnValues.length ? await tx.hsnCode.findMany({ where: { code: { in: hsnValues } } }) : []
  if (hsnCodes.some(code => code.cessRate > 0)) throw new Error('This HSN requires cess. Standard POS does not yet support cess calculation; do not issue a bill with missing tax')
  const authoritativeItems = input.items.map(item => {
    const product = products.find(row => row.id === item.productId)
    const hsnCode = item.hsnCode ?? product?.hsnCode ?? undefined
    return { ...item, productId: item.productId ?? null,
      name: product?.name ?? item.name,
      sku: product?.sku ?? item.sku, hsnCode, gstRate: item.gstRate ?? hsnCodes.find(h => h.code === hsnCode)?.gstRate ?? settings?.gstRate ?? 18 }
  })
  const bill = calculateBill(authoritativeItems, input.discount, input.discountType, settings?.gstRate ?? 18, supplyType === 'INTERSTATE', input.transportCost)
  const payments = current ? current.payments : settleTender(input.payments || [], bill.total)
  const paid = payments.reduce((sum, payment) => sum + payment.amount, 0)
  if (paid > bill.total) throw new Error('Payments exceed the invoice total; resolve payments before reducing the total')
  // An order already knows its customer; do not match (or create) one by phone.
  const contact = link
    ? await tx.contact.findUniqueOrThrow({ where: { id: link.contactId } })
    : await billingContact(tx, input)
  const now = new Date()
  const displayId = current?.displayId ?? await nextDocumentId(tx, 'invoice', (settings?.invoicePrefix || 'INV-').trim() || 'INV-', settings?.invoicePadding ?? 4)
  if (!current && !/^[A-Za-z0-9/-]{1,16}$/.test(displayId)) throw new Error('Invoice prefix/number must fit the GST 16-character limit (letters, digits, / and - only)')
  // Whitelist document fields: never copy SMTP credentials or other settings.
  const seller: InvoiceStore = previous?.version === 1 ? previous.seller : {
    storeName: settings?.storeName, address: settings?.address, phone: settings?.phone,
    email: settings?.email, gstNumber: settings?.gstNumber, invoiceTerms: settings?.invoiceTerms,
    bankName: settings?.bankName, bankAccountName: settings?.bankAccountName,
    bankAccountNumber: settings?.bankAccountNumber, bankIfsc: settings?.bankIfsc,
    bankUpiId: settings?.bankUpiId, paymentQr: settings?.paymentQr,
  }
  const documentSnapshot = {
    version: 1, seller,
    buyer: { customer: contact.name, phone: contact.phone, address: input.address !== undefined ? input.address.trim() || null : contact.address, gstNumber: input.gstNumber !== undefined ? input.gstNumber || null : contact.gstNumber },
    deliveryAddress: input.deliveryAddress || null,
    units: input.items.map(item => products.find(product => product.id === item.productId)?.unitOfMeasure || (item.productId ? "" : "NOS")),
  }
  const cashChange = current ? 0 : Math.max(0, (input.payments || []).reduce((sum, p) => sum + p.amount, 0) - bill.total)
  const data = {
    displayId, contactId: contact.id,
    ...(link ? { orderId: link.orderId } : {}), subtotal: bill.subtotal, discount: bill.discount, discountType: input.discountType,
    gst: bill.gst, cgst: bill.cgst, sgst: bill.sgst, igst: bill.igst, transportCost: input.transportCost,
    total: bill.total, ...invoiceBalance(bill.total, paid), paymentMethod: current?.paymentMethod || payments[0]?.method || 'Cash',
    supplyType, placeOfSupply: destination?.name || input.placeOfSupply?.trim() || null, dueDate: input.dueDate ? new Date(input.dueDate) : null,
    documentSnapshot: JSON.parse(JSON.stringify(documentSnapshot)) as Prisma.InputJsonValue,
    salespersonId: input.salespersonId ?? null, notes: [input.notes, cashChange ? `POS cash change returned: ${cashChange}` : ''].filter(Boolean).join('\n') || null,
    items: { ...(current ? { deleteMany: {} } : {}), create: bill.rows.map(({ gstAmount: _gstAmount, ...item }) => item) },
  }
  let stockTracked = false
  if (current && !current.heldAt) stockTracked = !!await tx.stockLedger.count({ where: { referenceType: 'Invoice', referenceId: current.id } })
  if (stockTracked) await reverseInvoiceStock(tx, current!.id, actor)
  const invoice = current
    ? await tx.invoice.update({ where: { id: current.id }, data, include: { items: true, payments: true } })
    : await tx.invoice.create({ data: { ...data, date: now, time: now.toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: true }), heldAt: input.isHeld ? now : null, payments: { create: payments.map(payment => ({ ...payment, date: now })) } }, include: { items: true, payments: true } })
  if ((!current && !input.isHeld) || stockTracked) await issueInvoiceStock(tx, invoice, actor)
  if (invoice.orderId) await syncOrderPayment(tx, invoice.orderId);
  return invoice;
}

/** The goods on an order's bill must stay what the order ships (stock follows the order). */
function assertSameGoods(
  before: { productId: number | null; quantity: number }[],
  after: { productId?: number; quantity: number }[],
) {
  const totals = (lines: { productId?: number | null; quantity: number }[]) => {
    const map = new Map<number, number>();
    for (const l of lines) if (l.productId) map.set(l.productId, (map.get(l.productId) || 0) + l.quantity);
    return JSON.stringify([...map].sort((a, b) => a[0] - b[0]));
  };
  if (totals(before) !== totals(after)) {
    throw new Error("Products and quantities on this bill come from its order and cannot be changed here");
  }
}

export async function addInvoicePayment(tx: Prisma.TransactionClient, data: { invoiceId: number; amount: number; method: string; reference?: string; notes?: string }) {
  const invoice = await lockedInvoice(tx, data.invoiceId)
  if (invoice.heldAt) throw new Error('Finalize the held bill before collecting payment')
  const paid = invoice.payments.reduce((s, p) => s + p.amount, 0)
  const credited = invoice.creditNotes.reduce((s, c) => s + c.amount, 0)
  const balance = invoiceBalance(invoice.total, paid, credited)
  assertPayment(data.amount, balance.balanceDue)
  if (data.reference?.trim() && invoice.payments.some(p => p.method === data.method && p.reference === data.reference!.trim())) throw new Error('This payment reference was already recorded')
  await tx.payment.create({ data: { ...data, reference: data.reference?.trim() || null } })
  const updated = await tx.invoice.update({ where: { id: invoice.id }, data: invoiceBalance(invoice.total, paid + data.amount, credited) });
  if (invoice.orderId) await syncOrderPayment(tx, invoice.orderId);
  return updated
}

export async function voidInvoice(tx: Prisma.TransactionClient, id: number, actor: string) {
  const invoice = await lockedInvoice(tx, id)
  if (invoice.payments.length || invoice.creditNotes.length) throw new Error('A paid/credited invoice cannot be cancelled. Use a credit note to preserve financial history')
  await reverseInvoiceStock(tx, id, actor)
  const cancelled = await tx.invoice.update({ where: { id }, data: { invoiceStatus: 'CANCELLED', balanceDue: 0 } });
  if (invoice.orderId) await syncOrderPayment(tx, invoice.orderId);
  return cancelled
}

export async function creditInvoice(tx: Prisma.TransactionClient, data: { invoiceId: number; amount: number; reason: string }) {
  const invoice = await lockedInvoice(tx, data.invoiceId)
  if (invoice.heldAt) throw new Error('Held bills cannot have credit notes')
  const credited = invoice.creditNotes.reduce((sum, note) => sum + note.amount, 0)
  assertPayment(data.amount, invoice.total - credited)
  const displayId = await nextDocumentId(tx, 'creditNote', 'CN-')
  await tx.creditNote.create({ data: { ...data, displayId } })
  const updated = await tx.invoice.update({ where: { id: invoice.id }, data: { ...invoiceBalance(invoice.total, invoice.payments.reduce((s, p) => s + p.amount, 0), credited + data.amount), ...(credited + data.amount === invoice.total ? { invoiceStatus: 'REFUNDED' as const } : {}) } })
  if (invoice.orderId) await syncOrderPayment(tx, invoice.orderId);
  // Credit adjusts financial liability only. It is not evidence that physical
  // goods returned; do not manufacture a stock receipt from a money amount.
  return updated
}

export async function finalizeInvoice(tx: Prisma.TransactionClient, id: number, actor: string) {
  const invoice = await lockedInvoice(tx, id)
  if (!invoice.heldAt) throw new Error('Invoice is not held')
  const snapshot = invoice.documentSnapshot as InvoiceSnapshot | null
  if (validGstin(snapshot?.seller.gstNumber)) {
    const destination = supplyState(invoice.placeOfSupply)
    if (!destination || (snapshot!.seller.gstNumber!.slice(0, 2) !== destination.code) !== (invoice.supplyType === 'INTERSTATE')) throw new Error('Edit this held bill and correct its GST place of supply/supply type before finalizing')
  }
  if (await tx.stockLedger.count({ where: { referenceType: 'Invoice', referenceId: id } })) throw new Error('Held bill has unexpected stock history; review it before finalizing')
  await issueInvoiceStock(tx, invoice, actor)
  const finalized = await tx.invoice.update({ where: { id }, data: { heldAt: null } });
  if (invoice.orderId) await applyOrderAdvances(tx, id);
  return finalized
}
