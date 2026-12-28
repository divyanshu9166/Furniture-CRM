'use client'

import { useCallback, useEffect, useMemo, useState } from 'react'
import Image from 'next/image'
import {
  CalendarDays,
  Eye,
  FileText,
  Image as ImageIcon,
  IndianRupee,
  Mail,
  MessageSquare,
  Package,
  Pencil,
  Phone,
  Plus,
  Printer,
  Download,
  QrCode,
  Search,
  Upload,
  Trash2,
  User,
  X,
} from 'lucide-react'
import { moveQuotationToDraft } from '@/app/actions/drafts'
import Link from "next/link";
import Modal from "@/components/Modal";
import { useSession } from "@/components/AuthProvider";
import ConvertToOrderDialog from "./ConvertToOrderDialog";
import { useAlertToast } from '@/components/AlertToastProvider'
import { createQuotation, getQuotationStats, getQuotations, updateQuotation, updateQuotationStatus } from '@/app/actions/quotations'
import { getProducts } from '@/app/actions/products'
import { getStoreSettings, updateStoreSettings } from '@/app/actions/settings'
import { createQuotationPdf, downloadQuotationPdf, isEmbeddedWebView, quotationDownloadLink, sendQuotationPdf, uploadQuotationPdf } from '@/lib/quotations/quotation-export'

const statusColors = {
  DRAFT: 'bg-gray-500/10 text-gray-700 border-gray-500/20',
  SENT: 'bg-blue-500/10 text-blue-700 border-blue-500/20',
  APPROVED: 'bg-emerald-500/10 text-emerald-700 border-emerald-500/20',
  REJECTED: 'bg-red-500/10 text-red-700 border-red-500/20',
}

const defaultTerms = [
  'Extra work will be accounted separately.',
  '50% payment in advance with purchase order.',
  'Balance payment before dispatch of goods.',
  'GST at applicable rate will be charged extra.',
  'Labour to load/unload vehicle is at consignee expense.',
  'Packing charge and freight are at actual basis.',
  'Once order is confirmed, amendment or cancellation is not allowed.',
]

const createBlankItem = () => ({
  productId: '',
  name: '',
  sku: '',
  description: '',
  quantity: 1,
  rate: 0,
  productImage: '',
  referenceImage: '',
  imageSource: 'REFERENCE',
  isCustom: false,
})

const BANK_DETAILS_KEY = 'quotation_bank_details'

const createBlankBankDetails = () => ({
  accountName: '',
  bankName: '',
  accountNumber: '',
  ifscCode: '',
  branchName: '',
  upiId: '',
})

function getProductAutoDescription(product) {
  if (!product) return ''

  const directDescription = String(product.description || '').trim()
  if (directDescription) return directDescription

  const detailParts = []
  if (product.material?.trim()) detailParts.push(`Material: ${product.material.trim()}`)
  if (product.color?.trim()) detailParts.push(`Color: ${product.color.trim()}`)
  if (product.category?.trim()) detailParts.push(`Category: ${product.category.trim()}`)

  return detailParts.join(' | ')
}

function loadSavedBankDetails() {
  try {
    const saved = localStorage.getItem(BANK_DETAILS_KEY)
    if (saved) return { ...createBlankBankDetails(), ...JSON.parse(saved) }
  } catch { }
  return createBlankBankDetails()
}

function saveBankDetailsToStorage(details) {
  try {
    localStorage.setItem(BANK_DETAILS_KEY, JSON.stringify(details))
  } catch { }
}

// Local calendar date. toISOString() is UTC, which is still yesterday in India before 5:30 am.
const todayLocalDate = () => new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().split('T')[0]

const createInitialForm = () => ({
  customer: '',
  phone: '',
  email: '',
  dispatchAddress: '',
  date: todayLocalDate(),
  validUntil: '',
  projectName: '',
  deliveryMode: 'CARGO BY ROAD',
  roadPermit: 'REQUIRED',
  contactPerson: '',
  installationPercent: 5,
  discountType: 'PERCENT',
  discountValue: 0,
  freightCharge: 0,
  loadingCharge: 0,
  gstPercent: 18,
  bankDetails: createBlankBankDetails(), // will be replaced with saved on open
  notes: '',
  termsText: defaultTerms.join('\n'),
  items: [createBlankItem()],
})

function formatDateDisplay(dateValue) {
  if (!dateValue) return '-'
  const date = new Date(dateValue)
  if (Number.isNaN(date.getTime())) return String(dateValue)
  return date.toLocaleDateString('en-GB', {
    day: '2-digit',
    month: 'long',
    year: 'numeric',
  })
}

function buildFormFromQuotation(quotation) {
  const mappedItems = Array.isArray(quotation?.items) && quotation.items.length > 0
    ? quotation.items.map(item => {
      const productImage = item.productImage || ''
      const savedImage = item.referenceImage || ''
      const imageSource = productImage && savedImage && productImage === savedImage ? 'PRODUCT' : 'REFERENCE'

      return {
        productId: item.productId || '',
        name: item.name || '',
        sku: item.sku || '',
        description: item.description || '',
        quantity: Number(item.quantity) || 1,
        rate: Number(item.rate) || 0,
        productImage,
        referenceImage: imageSource === 'REFERENCE' ? savedImage : '',
        imageSource,
        isCustom: !item.productId,
      }
    })
    : [createBlankItem()]

  return {
    customer: quotation?.customer || '',
    phone: quotation?.phone || '',
    email: quotation?.email || '',
    dispatchAddress: quotation?.dispatchAddress || '',
    date: quotation?.date || todayLocalDate(),
    validUntil: quotation?.validUntil || '',
    projectName: quotation?.projectName || '',
    deliveryMode: quotation?.deliveryMode || 'CARGO BY ROAD',
    roadPermit: quotation?.roadPermit || 'REQUIRED',
    contactPerson: quotation?.contactPerson || '',
    installationPercent: Number(quotation?.installationPercent) || 0,
    discountType: quotation?.discountType === 'FLAT' ? 'FLAT' : 'PERCENT',
    discountValue: Number(quotation?.discountValue) || 0,
    freightCharge: Number(quotation?.freightCharge) || 0,
    loadingCharge: Number(quotation?.loadingCharge) || 0,
    gstPercent: Number(quotation?.gstPercent) || 18,
    bankDetails: {
      accountName: quotation?.bankDetails?.accountName || '',
      bankName: quotation?.bankDetails?.bankName || '',
      accountNumber: quotation?.bankDetails?.accountNumber || '',
      ifscCode: quotation?.bankDetails?.ifscCode || '',
      branchName: quotation?.bankDetails?.branchName || '',
      upiId: quotation?.bankDetails?.upiId || '',
    },
    notes: quotation?.notes || '',
    termsText: Array.isArray(quotation?.termsAndConditions) && quotation.termsAndConditions.length > 0
      ? quotation.termsAndConditions.join('\n')
      : defaultTerms.join('\n'),
    items: mappedItems,
  }
}

function formatCurrency(amount) {
  return `Rs. ${Number(amount || 0).toLocaleString('en-IN')}`
}

function normalizePhoneNumber(value) {
  const digits = String(value || '').replace(/\D/g, '')
  const trimmed = digits.replace(/^0+/, '')
  if (!trimmed) return ''
  if (trimmed.length === 10) return `91${trimmed}`
  return trimmed
}

function buildWhatsAppUrl(phone, message) {
  const normalized = normalizePhoneNumber(phone)
  if (!normalized) return ''
  return `https://wa.me/${normalized}?text=${encodeURIComponent(message)}`
}

function buildQuotationShareMessage(quotation, storeSettings) {
  const storeName = storeSettings?.storeName || 'Furniture Store'
  const contactBits = []
  if (storeSettings?.phone) contactBits.push(`Phone: ${storeSettings.phone}`)
  if (storeSettings?.whatsappNumber) contactBits.push(`WhatsApp: ${storeSettings.whatsappNumber}`)
  if (storeSettings?.email) contactBits.push(`Email: ${storeSettings.email}`)

  return [
    `Hello ${quotation?.customer || ''}`.trim(),
    `Here is your quotation ${quotation?.id || ''} from ${storeName}.`.trim(),
    `Total: ${formatCurrency(quotation?.grandTotal)}`,
    quotation?.validUntil ? `Valid until: ${formatDateDisplay(quotation.validUntil)}` : null,
    contactBits.length > 0 ? `Contact: ${contactBits.join(' | ')}` : null,
  ].filter(Boolean).join('\n')
}

function getItemDisplayImage(item) {
  const productImage = item?.productImage || ''
  const referenceImage = item?.referenceImage || ''

  if (item?.imageSource === 'PRODUCT') {
    return productImage || referenceImage || ''
  }

  return referenceImage || productImage || ''
}

function computeTotals(items, installationPercent, discountType, discountValue, freightCharge, loadingCharge, gstPercent) {
  const normalizedItems = items.map(item => {
    const quantity = Math.max(1, Number(item.quantity) || 1)
    const rate = Math.max(0, Number(item.rate) || 0)
    return {
      ...item,
      quantity,
      rate,
      amount: quantity * rate,
    }
  })

  const subtotal = normalizedItems.reduce((sum, item) => sum + item.amount, 0)
  const normalizedDiscountType = discountType === 'FLAT' ? 'FLAT' : 'PERCENT'
  const normalizedDiscountValue = Math.max(0, Number(discountValue) || 0)
  const rawDiscountAmount = normalizedDiscountType === 'PERCENT'
    ? Math.round((subtotal * normalizedDiscountValue) / 100)
    : Math.round(normalizedDiscountValue)
  const discountAmount = Math.max(0, Math.min(subtotal, rawDiscountAmount))
  const subtotalAfterDiscount = Math.max(0, subtotal - discountAmount)
  const installationCharge = Math.round((subtotalAfterDiscount * (Number(installationPercent) || 0)) / 100)
  const freight = Math.max(0, Number(freightCharge) || 0)
  const loading = Math.max(0, Number(loadingCharge) || 0)
  const totalBeforeTax = subtotalAfterDiscount + installationCharge + freight + loading
  const gstAmount = Math.round((totalBeforeTax * (Number(gstPercent) || 0)) / 100)
  const grandTotal = totalBeforeTax + gstAmount

  return {
    normalizedItems,
    subtotal,
    discountType: normalizedDiscountType,
    discountValue: normalizedDiscountValue,
    discountAmount,
    subtotalAfterDiscount,
    installationCharge,
    freight,
    loading,
    totalBeforeTax,
    gstAmount,
    grandTotal,
  }
}

function getAbsoluteImageUrl(url) {
  if (!url) return ''
  if (url.startsWith('http://') || url.startsWith('https://')) return url
  return `${window.location.origin}${url}`
}

function escapeHtml(value) {
  return String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function buildPrintHtml(quotation, storeSettings) {
  const storeName = storeSettings?.storeName || 'Furniture Store'
  const storeAddress = storeSettings?.address || ''
  const storePhone = storeSettings?.phone || ''
  const storeEmail = storeSettings?.email || ''
  const paymentQr = storeSettings?.paymentQr || ''
  const bankRows = [
    { label: 'Account Name', value: quotation?.bankDetails?.accountName },
    { label: 'Bank Name', value: quotation?.bankDetails?.bankName },
    { label: 'Account Number', value: quotation?.bankDetails?.accountNumber },
    { label: 'IFSC Code', value: quotation?.bankDetails?.ifscCode },
    { label: 'Branch', value: quotation?.bankDetails?.branchName },
    { label: 'UPI ID', value: quotation?.bankDetails?.upiId },
  ]
  const populatedBankRows = bankRows.filter(row => String(row.value || '').trim())
  const paymentQrHtml = paymentQr
    ? `<img src="${escapeHtml(getAbsoluteImageUrl(paymentQr))}" alt="Payment QR" />`
    : '<div class="qr-placeholder">PAYMENT QR NOT ADDED</div>'
  const discountAmount = Number(quotation.discountAmount || 0)
  const discountTypeLabel = quotation.discountType === 'FLAT'
    ? `DISCOUNT (Rs. ${Number(quotation.discountValue || 0).toLocaleString('en-IN')})`
    : `DISCOUNT (${Number(quotation.discountValue || 0)}%)`
  const subtotalAfterDiscount = Math.max(0, Number(quotation.subtotal || 0) - discountAmount)

  const itemRows = quotation.items
    .map((item, idx) => {
      const displayImage = getItemDisplayImage(item)
      const img = displayImage
        ? `<img src="${escapeHtml(getAbsoluteImageUrl(displayImage))}" alt="item" style="width:110px;height:70px;object-fit:cover;border:1px solid #999;" />`
        : '<span style="color:#666;font-size:10px;">No image</span>'

      return `
        <tr>
          <td>${idx + 1}</td>
          <td><div style="font-weight:700;">${escapeHtml(item.name || '-')}</div></td>
          <td>${item.description ? `<div style="font-size:10px;color:#333;white-space:pre-wrap;">${escapeHtml(item.description)}</div>` : '<span style="color:#666;font-size:10px;">-</span>'}</td>
          <td style="text-align:center;">${img}</td>
          <td style="text-align:center;">${item.quantity}</td>
          <td style="text-align:right;">${Number(item.rate || 0).toLocaleString('en-IN')}</td>
          <td style="text-align:right;">${Number(item.amount || 0).toLocaleString('en-IN')}</td>
        </tr>
      `
    })
    .join('')

  const terms = (quotation.termsAndConditions || [])
    .map((term, idx) => `<li${idx === 6 ? ' class="highlight"' : ''}>${idx + 1}. ${escapeHtml(term)}</li>`)
    .join('')

  return `
    <html>
      <head>
        <title>${escapeHtml(quotation.id)} - Quotation</title>
        <style>
          @page { size: A4 portrait; margin: 8mm; }
          body { font-family: Arial, Helvetica, sans-serif; color: #111; margin: 0; }
          .sheet { border: 3px solid #111; }
          .center { text-align: center; }
          .title { font-weight: 700; text-decoration: underline; margin-top: 6px; }
          .company { font-size: 42px; font-weight: 800; color: #06a9d6; line-height: 1.05; margin: 2px 0; letter-spacing: 0.5px; }
          .meta { font-size: 11px; margin-bottom: 4px; }
          .meta.small { font-size: 10px; margin-bottom: 2px; }
          table { width: 100%; border-collapse: collapse; }
          td, th { border: 1.5px solid #111; padding: 4px 6px; font-size: 11px; vertical-align: top; }
          .blue { background: #0ea5d8; color: white; font-weight: 700; text-transform: uppercase; letter-spacing: 0.4px; }
          .section { margin-top: 0; }
          .totals td { font-size: 11px; }
          .totals td:first-child { text-align: right; font-weight: 700; }
          .totals td:last-child { text-align: right; width: 180px; }
          .totals tr.bar td { background:#0ea5d8; color:#fff; font-weight:700; }
          .totals tr.final td { background:#d9f4ff; font-weight:700; }
          .terms { margin: 10px 8px 12px; font-size: 11px; color:#6b4d8e; }
          .terms h4 { margin: 0 0 6px; font-size: 12px; text-decoration: underline; }
          .terms ul { margin: 0; padding: 0; list-style: none; }
          .terms li { margin: 2px 0; }
          .terms li.highlight { background:#0ea5d8; color:#fff; padding:1px 4px; }
          .bank-wrap { margin: 10px 8px 12px; display:flex; align-items:flex-end; justify-content:space-between; gap: 16px; }
          .bank { margin: 0; font-size: 11px; color:#6b4d8e; flex:1; min-width: 0; }
          .bank strong.brand { color:#06a9d6; }
          .bank p { margin: 3px 0; }
          .pay-qr { width: 120px; text-align: center; color: #111; }
          .pay-qr .pay-title { margin: 0 0 4px; font-size: 10px; font-weight: 700; letter-spacing: 0.3px; }
          .pay-qr img { width: 110px; height: 110px; object-fit: contain; border: 1px solid #999; padding: 4px; background: #fff; }
          .pay-qr .qr-placeholder { width: 110px; height: 110px; border: 1px dashed #999; display: flex; align-items: center; justify-content: center; font-size: 9px; color: #666; padding: 6px; box-sizing: border-box; }
        </style>
      </head>
      <body>
        <div class="sheet">
          <div class="center">
            <div class="title">QUOTATION</div>
            <div class="company">${escapeHtml(storeName).toUpperCase()}</div>
            <div class="meta small">Factory Address :- ${escapeHtml(storeAddress)}</div>
            <div class="meta small">Mob :- ${escapeHtml(storePhone)} ${storeEmail ? `| ${escapeHtml(storeEmail)}` : ''}</div>
          </div>

          <table class="section">
            <tr>
              <td style="width:12%;font-weight:700;">TO,</td>
              <td style="width:48%;font-weight:700;">${escapeHtml(quotation.customer || '-')}</td>
              <td style="width:20%;font-weight:700;">QUOTATION NO.</td>
              <td style="width:20%;">${escapeHtml(quotation.id || '-')}</td>
            </tr>
            <tr>
              <td style="font-weight:700;">SITE:</td>
              <td>${escapeHtml(quotation.dispatchAddress || '-')}</td>
              <td style="font-weight:700;">DATE</td>
              <td>${escapeHtml(formatDateDisplay(quotation.date))}</td>
            </tr>
            <tr>
              <td style="font-weight:700;">ROAD PERMIT</td>
              <td>${escapeHtml(quotation.roadPermit || '-')}</td>
              <td style="font-weight:700;">CONTACT PERSON</td>
              <td>${escapeHtml(quotation.contactPerson || '-')}</td>
            </tr>
            <tr>
              <td style="font-weight:700;">EMAIL</td>
              <td>${escapeHtml(quotation.email || '-')}</td>
              <td style="font-weight:700;">VALID UNTIL</td>
              <td>${escapeHtml(formatDateDisplay(quotation.validUntil))}</td>
            </tr>
          </table>

          <table class="section">
            <thead>
              <tr>
                <th class="blue" style="width:6%;">S.NO</th>
                <th class="blue" style="width:18%;">PRODUCT NAME</th>
                <th class="blue" style="width:24%;">DESCRIPTION</th>
                <th class="blue" style="width:27%;">IMAGE</th>
                <th class="blue" style="width:7%;">QTY.</th>
                <th class="blue" style="width:8%;">RATE</th>
                <th class="blue" style="width:10%;">AMOUNT</th>
              </tr>
            </thead>
            <tbody>
              ${itemRows}
            </tbody>
          </table>

          <table class="totals section">
            <tr class="bar"><td>TOTAL Rs.</td><td>${Number(quotation.subtotal || 0).toLocaleString('en-IN')}</td></tr>
            ${discountAmount > 0
      ? `<tr><td>${discountTypeLabel}</td><td>-${discountAmount.toLocaleString('en-IN')}</td></tr><tr><td>DISCOUNTED TOTAL</td><td>${subtotalAfterDiscount.toLocaleString('en-IN')}</td></tr>`
      : ''}
            ${Number(quotation.installationPercent || 0) > 0
      ? `<tr><td>INSTALLATION @${quotation.installationPercent || 0}%</td><td>${Number(quotation.installationCharge || 0).toLocaleString('en-IN')}</td></tr>`
      : ''}
            <tr><td>FREIGHT CHARGES</td><td>${Number(quotation.freightCharge || 0).toLocaleString('en-IN')}</td></tr>
            <tr><td>LABOUR UNLOADING</td><td>${Number(quotation.loadingCharge || 0).toLocaleString('en-IN')}</td></tr>
            <tr class="bar"><td>GRAND TOTAL</td><td>${Number(quotation.totalBeforeTax || 0).toLocaleString('en-IN')}</td></tr>
            <tr><td>ADD. GST @${quotation.gstPercent || 0}%</td><td>${Number(quotation.gstAmount || 0).toLocaleString('en-IN')}</td></tr>
            <tr class="final"><td><strong>FINAL AMOUNT</strong></td><td><strong>${Number(quotation.grandTotal || 0).toLocaleString('en-IN')}</strong></td></tr>
          </table>

          <div class="terms">
            <h4>Terms & Conditions</h4>
            <ul>${terms}</ul>
          </div>

          <div class="bank-wrap">
            <div class="bank">
              <p><strong>Bank Details</strong></p>
              <p>Make Cheques in favor of <strong class="brand">${escapeHtml(storeName).toUpperCase()}</strong></p>
              ${populatedBankRows.length > 0
      ? populatedBankRows
        .map(row => `<p>${escapeHtml(row.label)}: ${escapeHtml(row.value)}</p>`)
        .join('')
      : '<p>No bank details provided for this quotation.</p>'}
            </div>
            <div class="pay-qr">
              <p class="pay-title">SCAN & PAY</p>
              ${paymentQrHtml}
            </div>
          </div>
        </div>
      </body>
    </html>
  `
}

function QuotationSheetPreview({ quotation, storeSettings }) {
  const toINR = value => Number(value || 0).toLocaleString('en-IN')
  const terms = Array.isArray(quotation.termsAndConditions) && quotation.termsAndConditions.length > 0
    ? quotation.termsAndConditions
    : defaultTerms
  const items = Array.isArray(quotation.items) ? quotation.items : []
  const paymentQr = storeSettings?.paymentQr || ''
  const bankRows = [
    { label: 'Account Name', value: quotation?.bankDetails?.accountName },
    { label: 'Bank Name', value: quotation?.bankDetails?.bankName },
    { label: 'Account Number', value: quotation?.bankDetails?.accountNumber },
    { label: 'IFSC Code', value: quotation?.bankDetails?.ifscCode },
    { label: 'Branch', value: quotation?.bankDetails?.branchName },
    { label: 'UPI ID', value: quotation?.bankDetails?.upiId },
  ].filter(row => String(row.value || '').trim())
  const discountAmount = Number(quotation.discountAmount || 0)
  const discountTypeLabel = quotation.discountType === 'FLAT'
    ? `DISCOUNT (Rs. ${toINR(quotation.discountValue || 0)})`
    : `DISCOUNT (${Number(quotation.discountValue || 0)}%)`
  const subtotalAfterDiscount = Math.max(0, Number(quotation.subtotal || 0) - discountAmount)

  return (
    <div className="bg-white text-black border-[3px] border-black rounded-sm overflow-hidden text-[10px]">
      <div className="text-center border-b-2 border-black">
        <p className="font-bold text-[12px] underline mt-1">QUOTATION</p>
        <p className="font-extrabold text-[24px] md:text-[30px] tracking-wide text-[#06a9d6] leading-tight px-2 mt-1">
          {(storeSettings?.storeName || 'Furniture Store').toUpperCase()}
        </p>
        <p className="px-2 text-[10px]">Factory Address :- {storeSettings?.address || 'Store address not set'}</p>
        <p className="px-2 pb-1 text-[10px]">
          Mob :- {storeSettings?.phone || ''}
          {storeSettings?.email ? ` | ${storeSettings.email}` : ''}
        </p>
      </div>

      <table className="w-full border-collapse text-[10px]">
        <tbody>
          <tr>
            <td className="border border-black p-1 font-semibold w-[12%]">TO,</td>
            <td className="border border-black p-1 font-semibold w-[48%]">{quotation.customer || 'Customer Name'}</td>
            <td className="border border-black p-1 font-semibold w-[20%]">QUOTATION NO.</td>
            <td className="border border-black p-1 w-[20%]">{quotation.id || 'Auto'}</td>
          </tr>
          <tr>
            <td className="border border-black p-1 font-semibold">SITE</td>
            <td className="border border-black p-1 whitespace-pre-wrap">{quotation.dispatchAddress || '-'}</td>
            <td className="border border-black p-1 font-semibold">DATE</td>
            <td className="border border-black p-1">{formatDateDisplay(quotation.date)}</td>
          </tr>
          <tr>
            <td className="border border-black p-1 font-semibold">ROAD PERMIT</td>
            <td className="border border-black p-1">{quotation.roadPermit || '-'}</td>
            <td className="border border-black p-1 font-semibold">CONTACT PERSON</td>
            <td className="border border-black p-1">{quotation.contactPerson || '-'}</td>
          </tr>
          <tr>
            <td className="border border-black p-1 font-semibold">EMAIL</td>
            <td className="border border-black p-1">{quotation.email || '-'}</td>
            <td className="border border-black p-1 font-semibold">VALID UNTIL</td>
            <td className="border border-black p-1">{formatDateDisplay(quotation.validUntil)}</td>
          </tr>
        </tbody>
      </table>

      <table className="w-full border-collapse text-[10px]">
        <thead>
          <tr>
            <th className="border border-black bg-[#0ea5d8] text-white font-bold p-1 w-[6%]">S.NO</th>
            <th className="border border-black bg-[#0ea5d8] text-white font-bold p-1 w-[18%]">PRODUCT NAME</th>
            <th className="border border-black bg-[#0ea5d8] text-white font-bold p-1 w-[24%]">DESCRIPTION</th>
            <th className="border border-black bg-[#0ea5d8] text-white font-bold p-1 w-[27%]">IMAGE</th>
            <th className="border border-black bg-[#0ea5d8] text-white font-bold p-1 w-[7%]">QTY.</th>
            <th className="border border-black bg-[#0ea5d8] text-white font-bold p-1 w-[8%]">RATE</th>
            <th className="border border-black bg-[#0ea5d8] text-white font-bold p-1 w-[10%]">AMOUNT</th>
          </tr>
        </thead>
        <tbody>
          {items.map((item, idx) => (
            <tr key={`${item.name}-${idx}`}>
              <td className="border border-black p-1 text-center align-top">{idx + 1}</td>
              <td className="border border-black p-1 align-top font-semibold">{item.name || 'Item name'}</td>
              <td className="border border-black p-1 align-top whitespace-pre-wrap">{item.description || '-'}</td>
              <td className="border border-black p-1 align-top text-center">
                {getItemDisplayImage(item) ? (
                  <Image
                    src={getItemDisplayImage(item)}
                    alt="item"
                    width={96}
                    height={64}
                    unoptimized
                    className="w-24 h-16 object-cover border border-gray-400 mx-auto"
                  />
                ) : (
                  <span className="text-[9px] text-gray-600">No image</span>
                )}
              </td>
              <td className="border border-black p-1 text-center align-top">{item.quantity}</td>
              <td className="border border-black p-1 text-right align-top">{toINR(item.rate)}</td>
              <td className="border border-black p-1 text-right align-top">{toINR(item.amount)}</td>
            </tr>
          ))}
        </tbody>
      </table>

      <table className="w-full border-collapse text-[10px]">
        <tbody>
          <tr>
            <td className="border border-black p-1 text-right font-semibold bg-[#0ea5d8] text-white">TOTAL Rs.</td>
            <td className="border border-black p-1 text-right w-[28%] bg-[#0ea5d8] text-white font-semibold">{toINR(quotation.subtotal)}</td>
          </tr>
          {discountAmount > 0 && (
            <>
              <tr>
                <td className="border border-black p-1 text-right font-semibold">{discountTypeLabel}</td>
                <td className="border border-black p-1 text-right">-{toINR(discountAmount)}</td>
              </tr>
              <tr>
                <td className="border border-black p-1 text-right font-semibold">DISCOUNTED TOTAL</td>
                <td className="border border-black p-1 text-right">{toINR(subtotalAfterDiscount)}</td>
              </tr>
            </>
          )}
          {Number(quotation.installationPercent || 0) > 0 && (
            <tr>
              <td className="border border-black p-1 text-right font-semibold">INSTALLATION @{Number(quotation.installationPercent || 0)}%</td>
              <td className="border border-black p-1 text-right">{toINR(quotation.installationCharge)}</td>
            </tr>
          )}
          <tr>
            <td className="border border-black p-1 text-right font-semibold">FREIGHT CHARGES</td>
            <td className="border border-black p-1 text-right">{toINR(quotation.freightCharge)}</td>
          </tr>
          <tr>
            <td className="border border-black p-1 text-right font-semibold">LABOUR UNLOADING</td>
            <td className="border border-black p-1 text-right">{toINR(quotation.loadingCharge)}</td>
          </tr>
          <tr>
            <td className="border border-black p-1 text-right font-semibold bg-[#0ea5d8] text-white">GRAND TOTAL</td>
            <td className="border border-black p-1 text-right bg-[#0ea5d8] text-white font-semibold">{toINR(quotation.totalBeforeTax)}</td>
          </tr>
          <tr>
            <td className="border border-black p-1 text-right font-semibold">ADD. GST @{Number(quotation.gstPercent || 0)}%</td>
            <td className="border border-black p-1 text-right">{toINR(quotation.gstAmount)}</td>
          </tr>
          <tr>
            <td className="border border-black p-1 text-right font-bold bg-[#e8f7fc]">FINAL AMOUNT</td>
            <td className="border border-black p-1 text-right font-bold bg-[#e8f7fc]">{toINR(quotation.grandTotal)}</td>
          </tr>
        </tbody>
      </table>

      <div className="p-2 border-t-2 border-black">
        <h4 className="text-[11px] font-bold underline mb-1">Terms & Conditions</h4>
        <ul className="space-y-0.5">
          {terms.map((term, idx) => (
            <li key={`${term}-${idx}`} className={`text-[#6b4d8e] ${idx === 6 ? 'bg-[#0ea5d8] text-white px-1' : ''}`}>
              {idx + 1}. {term}
            </li>
          ))}
        </ul>
      </div>

      <div className="px-2 pb-2 text-[10px] text-[#6b4d8e]">
        <div className="flex items-end justify-between gap-3">
          <div className="min-w-0 flex-1">
            <p>Make Cheques in Favor of <span className="text-[#06a9d6] font-bold">{(storeSettings?.storeName || 'Furniture Store').toUpperCase()}</span>.</p>
            {bankRows.length > 0 ? (
              <div className="mt-1 space-y-0.5">
                {bankRows.map(row => (
                  <p key={row.label}>{row.label}: {row.value}</p>
                ))}
              </div>
            ) : (
              <p>No bank details provided for this quotation.</p>
            )}
          </div>
          <div className="w-28 shrink-0 text-center text-black">
            <p className="text-[9px] font-bold tracking-wide">SCAN & PAY</p>
            {paymentQr ? (
              <Image
                src={paymentQr}
                alt="Payment QR"
                width={96}
                height={96}
                unoptimized
                className="mt-1 mx-auto w-24 h-24 object-contain border border-black p-1 bg-white"
              />
            ) : (
              <div className="mt-1 mx-auto w-24 h-24 border border-dashed border-gray-500 text-[8px] text-gray-600 px-1 flex items-center justify-center">
                PAYMENT QR NOT ADDED
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}

export default function QuotationsPage() {
  const { notify } = useAlertToast()
  const [quotationToDraft, setQuotationToDraft] = useState(null)
  const [deletingQuotation, setDeletingQuotation] = useState(false)
  const [exportingQuotation, setExportingQuotation] = useState(false)
  const [preparedShare, setPreparedShare] = useState(null)
  const [quotations, setQuotations] = useState([])
  const [products, setProducts] = useState([])
  const [storeSettings, setStoreSettings] = useState(null)
  const [stats, setStats] = useState(null)
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [search, setSearch] = useState('')
  const [statusFilter, setStatusFilter] = useState('ALL')
  const [showGenerator, setShowGenerator] = useState(false)
  const [editingQuotationId, setEditingQuotationId] = useState(null)
  const [selectedQuotation, setSelectedQuotation] = useState(null)
  const [uploadingIndex, setUploadingIndex] = useState(null)
  const [uploadingPaymentQr, setUploadingPaymentQr] = useState(false)
  const [form, setForm] = useState(createInitialForm())

  const [convertingQuotation, setConvertingQuotation] = useState(null);
  const { data: session } = useSession();
  const canOrder = Boolean(session?.sections?.includes("orders"));
  const canConvert = (quotation) =>
    canOrder && !quotation.order && quotation.statusKey !== "REJECTED";

  const loadData = useCallback(async () => {
    const [qRes, pRes, sRes, statRes] = await Promise.all([
      getQuotations(),
      getProducts(),
      getStoreSettings(),
      getQuotationStats(),
    ])

    if (qRes.success) setQuotations(qRes.data)
    if (pRes.success) setProducts(pRes.data)
    if (sRes.success) setStoreSettings(sRes.data)
    if (statRes.success) setStats(statRes.data)

    setLoading(false)
  }, [])

  useEffect(() => {
    loadData()
  }, [loadData])

  const computed = useMemo(
    () => computeTotals(
      form.items,
      form.installationPercent,
      form.discountType,
      form.discountValue,
      form.freightCharge,
      form.loadingCharge,
      form.gstPercent
    ),
    [form.items, form.installationPercent, form.discountType, form.discountValue, form.freightCharge, form.loadingCharge, form.gstPercent]
  )

  const previewQuotation = useMemo(() => {
    const termsAndConditions = form.termsText
      .split('\n')
      .map(line => line.trim())
      .filter(Boolean)

    return {
      id: 'PREVIEW',
      customer: form.customer,
      phone: form.phone,
      email: form.email,
      dispatchAddress: form.dispatchAddress,
      date: form.date,
      deliveryMode: form.deliveryMode,
      roadPermit: form.roadPermit,
      contactPerson: form.contactPerson,
      items: computed.normalizedItems,
      subtotal: computed.subtotal,
      installationPercent: Number(form.installationPercent) || 0,
      discountType: computed.discountType,
      discountValue: computed.discountValue,
      discountAmount: computed.discountAmount,
      subtotalAfterDiscount: computed.subtotalAfterDiscount,
      installationCharge: computed.installationCharge,
      freightCharge: computed.freight,
      loadingCharge: computed.loading,
      totalBeforeTax: computed.totalBeforeTax,
      gstPercent: Number(form.gstPercent) || 0,
      gstAmount: computed.gstAmount,
      grandTotal: computed.grandTotal,
      bankDetails: form.bankDetails,
      termsAndConditions: termsAndConditions.length > 0 ? termsAndConditions : defaultTerms,
    }
  }, [form, computed])

  const filteredQuotations = useMemo(() => {
    return quotations.filter(quotation => {
      const inSearch =
        quotation.id.toLowerCase().includes(search.toLowerCase()) ||
        quotation.customer.toLowerCase().includes(search.toLowerCase()) ||
        quotation.phone.toLowerCase().includes(search.toLowerCase())

      const inStatus = statusFilter === 'ALL' || quotation.statusKey === statusFilter
      return inSearch && inStatus
    })
  }, [quotations, search, statusFilter])

  const isEditMode = editingQuotationId !== null

  const openNewQuotationModal = () => {
    setEditingQuotationId(null)
    setForm({ ...createInitialForm(), bankDetails: loadSavedBankDetails() })
    setShowGenerator(true)
  }

  const openEditQuotationModal = quotation => {
    setEditingQuotationId(quotation.dbId)
    setForm(buildFormFromQuotation(quotation))
    setSelectedQuotation(null)
    setShowGenerator(true)
  }

  const updateItem = (index, patch) => {
    setForm(prev => ({
      ...prev,
      items: prev.items.map((item, idx) => (idx === index ? { ...item, ...patch } : item)),
    }))
  }

  const updateBankDetails = patch => {
    setForm(prev => ({
      ...prev,
      bankDetails: {
        ...(prev.bankDetails || createBlankBankDetails()),
        ...patch,
      },
    }))
  }

  const addItem = () => {
    setForm(prev => ({ ...prev, items: [...prev.items, createBlankItem()] }))
  }

  const removeItem = index => {
    setForm(prev => ({
      ...prev,
      items: prev.items.length > 1 ? prev.items.filter((_, idx) => idx !== index) : prev.items,
    }))
  }

  const handleProductSelect = (index, productIdValue) => {
    const selection = String(productIdValue || '')

    if (selection === 'custom') {
      updateItem(index, {
        productId: '',
        productImage: '',
        imageSource: 'REFERENCE',
        isCustom: true,
      })
      return
    }

    if (!selection) {
      updateItem(index, {
        productId: '',
        name: '',
        sku: '',
        rate: 0,
        description: '',
        productImage: '',
        imageSource: 'REFERENCE',
        isCustom: false,
      })
      return
    }

    const productId = parseInt(selection, 10)
    const product = products.find(p => p.id === productId)

    if (!product) {
      updateItem(index, {
        productId: '',
        productImage: '',
        imageSource: 'REFERENCE',
        isCustom: true,
      })
      return
    }

    updateItem(index, {
      productId: product.id,
      name: product.name,
      sku: product.sku,
      description: getProductAutoDescription(product),
      rate: product.price,
      productImage: product.image || '',
      imageSource: product.image ? 'PRODUCT' : 'REFERENCE',
      isCustom: false,
    })
  }

  const handlePaymentQrUpload = async files => {
    const file = files?.[0]
    if (!file) return

    if (!file.type.startsWith('image/')) {
      notify('Please upload a valid image file', { variant: 'danger' })
      return
    }
    if (file.size > 5 * 1024 * 1024) {
      notify('File too large. Maximum size is 5MB', { variant: 'danger' })
      return
    }

    setUploadingPaymentQr(true)
    try {
      const formData = new FormData()
      formData.set('folder', 'payments')
      formData.append('files', file)

      const response = await fetch('/api/upload', {
        method: 'POST',
        body: formData,
      })
      const data = await response.json()

      if (!data.success || !data.urls?.[0]) {
        notify(data.error || 'QR upload failed', { variant: 'danger' })
        return
      }

      const paymentQrUrl = data.urls[0]
      const saveRes = await updateStoreSettings({ paymentQr: paymentQrUrl })
      if (!saveRes?.success) {
        notify(saveRes?.error || 'Failed to save payment QR', { variant: 'danger' })
        return
      }

      setStoreSettings(prev => ({ ...(prev || {}), paymentQr: paymentQrUrl }))
      notify('Payment QR saved for all quotations', { variant: 'success' })
    } catch (error) {
      console.error(error)
      notify('QR upload failed. Please try again.', { variant: 'danger' })
    } finally {
      setUploadingPaymentQr(false)
    }
  }

  const handleDeletePaymentQr = async () => {
    if (!confirm('Are you sure you want to remove the Payment QR code?')) return

    setUploadingPaymentQr(true)
    try {
      const saveRes = await updateStoreSettings({ paymentQr: null })
      if (!saveRes?.success) {
        notify(saveRes?.error || 'Failed to remove payment QR', { variant: 'danger' })
        return
      }

      setStoreSettings(prev => ({ ...(prev || {}), paymentQr: '' }))
      notify('Payment QR removed successfully', { variant: 'success' })
    } catch (error) {
      console.error(error)
      notify('Failed to remove QR. Please try again.', { variant: 'danger' })
    } finally {
      setUploadingPaymentQr(false)
    }
  }

  const handleReferenceImageUpload = async (index, files) => {
    const file = files?.[0]
    if (!file) return

    setUploadingIndex(index)

    try {
      const formData = new FormData()
      formData.set('folder', 'quotations')
      formData.append('file', file)

      const response = await fetch('/api/upload', {
        method: 'POST',
        body: formData,
      })
      const data = await response.json()

      if (data.success && data.urls?.[0]) {
        updateItem(index, { referenceImage: data.urls[0], imageSource: 'REFERENCE' })
      } else {
        alert(data.error || 'Image upload failed')
      }
    } catch (error) {
      console.error(error)
      alert('Image upload failed. Please try again.')
    } finally {
      setUploadingIndex(null)
    }
  }

  const handleCreateQuotation = async e => {
    e.preventDefault()

    if (!form.customer.trim() || !form.phone.trim()) {
      alert('Customer name and phone are required')
      return
    }

    const termsAndConditions = form.termsText
      .split('\n')
      .map(line => line.trim())
      .filter(Boolean)

    const payload = {
      customer: form.customer.trim(),
      phone: form.phone.trim(),
      email: form.email.trim(),
      dispatchAddress: form.dispatchAddress.trim(),
      date: form.date,
      validUntil: form.validUntil || undefined,
      projectName: form.projectName.trim(),
      deliveryMode: form.deliveryMode.trim(),
      roadPermit: form.roadPermit.trim(),
      contactPerson: form.contactPerson.trim(),
      installationPercent: Number(form.installationPercent) || 0,
      discountType: form.discountType === 'FLAT' ? 'FLAT' : 'PERCENT',
      discountValue: Number(form.discountValue) || 0,
      freightCharge: Number(form.freightCharge) || 0,
      loadingCharge: Number(form.loadingCharge) || 0,
      gstPercent: Number(form.gstPercent) || 0,
      bankDetails: {
        accountName: (form.bankDetails?.accountName || '').trim(),
        bankName: (form.bankDetails?.bankName || '').trim(),
        accountNumber: (form.bankDetails?.accountNumber || '').trim(),
        ifscCode: (form.bankDetails?.ifscCode || '').trim(),
        branchName: (form.bankDetails?.branchName || '').trim(),
        upiId: (form.bankDetails?.upiId || '').trim(),
      },
      notes: form.notes.trim(),
      termsAndConditions,
      items: computed.normalizedItems.map(item => ({
        productId: item.productId || undefined,
        name: item.name.trim(),
        sku: item.sku?.trim(),
        description: item.description?.trim(),
        quantity: Number(item.quantity) || 1,
        rate: Number(item.rate) || 0,
        referenceImage: getItemDisplayImage(item) || undefined,
      })),
    }

    setSaving(true)

    const result = isEditMode
      ? await updateQuotation({ id: editingQuotationId, ...payload })
      : await createQuotation(payload)

    if (result.success) {
      // Persist bank details so they auto-fill next time
      saveBankDetailsToStorage({
        accountName: (form.bankDetails?.accountName || '').trim(),
        bankName: (form.bankDetails?.bankName || '').trim(),
        accountNumber: (form.bankDetails?.accountNumber || '').trim(),
        ifscCode: (form.bankDetails?.ifscCode || '').trim(),
        branchName: (form.bankDetails?.branchName || '').trim(),
        upiId: (form.bankDetails?.upiId || '').trim(),
      })
      setForm(createInitialForm())
      setEditingQuotationId(null)
      setShowGenerator(false)
      await loadData()
      setSelectedQuotation(result.data)
    } else {
      alert(result.error || 'Failed to create quotation')
    }

    setSaving(false)
  }

  const handleStatusChange = async (quotationId, status) => {
    const result = await updateQuotationStatus({ id: quotationId, status })
    if (!result.success) {
      alert(result.error || 'Unable to update status')
      return
    }

    await loadData()
    if (selectedQuotation?.dbId === quotationId) {
      const fresh = await getQuotations()
      if (fresh.success) {
        const updated = fresh.data.find(item => item.dbId === quotationId)
        if (updated) setSelectedQuotation(updated)
      }
    }
    // Accepted: offer to turn it into an order straight away.
    const quotation = quotations.find((item) => item.dbId === quotationId);
    if (status === "APPROVED" && quotation && canOrder && !quotation.order) {
      openConvert(quotation);
    }
  };

  const openConvert = (quotation) => {
    setSelectedQuotation(null);
    setConvertingQuotation(quotation)
  }

  const handleMoveToDraft = (quotation) => {
    // open confirmation modal
    setQuotationToDraft(quotation)
  }

  const confirmMoveQuotationToDraft = async () => {
    if (!quotationToDraft) return
    setDeletingQuotation(true)
    try {
      const result = await moveQuotationToDraft(quotationToDraft.dbId)
      if (!result.success) {
        notify(result.error || 'Failed to move quotation to drafts', { variant: 'danger' })
      } else {
        notify('Quotation moved to drafts', { variant: 'success' })
        await loadData()
        if (selectedQuotation?.dbId === quotationToDraft.dbId) setSelectedQuotation(null)
      }
    } catch (err) {
      notify(err?.message || 'Failed to move quotation to drafts', { variant: 'danger' })
    } finally {
      setDeletingQuotation(false)
      setQuotationToDraft(null)
    }
  }

  const handlePrint = quotation => {
    const printWindow = window.open('', '_blank', 'width=900,height=1200')
    if (!printWindow) {
      notify('Printing is blocked in this app. Use Download PDF instead.', { variant: 'danger' })
      return
    }

    printWindow.document.write(buildPrintHtml(quotation, storeSettings))
    printWindow.document.close()
    printWindow.focus()

    setTimeout(() => {
      printWindow.print()
    }, 300)
  }

  const buildQuotationPdf = quotation => createQuotationPdf(buildPrintHtml(quotation, storeSettings), quotation.id)

  // Browsers save the PDF directly. App wrappers (WebView) cannot save blob:
  // files, so there the PDF goes to the server and is saved from a normal link.
  const savePdfToDevice = async pdf => {
    if (!isEmbeddedWebView()) {
      downloadQuotationPdf(pdf)
      return
    }
    const hostedUrl = await uploadQuotationPdf(pdf)
    const link = document.createElement('a')
    link.href = quotationDownloadLink(hostedUrl, pdf.filename)
    link.rel = 'noopener'
    document.body.appendChild(link)
    link.click()
    link.remove()
  }

  const handleDownload = async quotation => {
    if (exportingQuotation) return
    setExportingQuotation(true)
    try {
      notify('Preparing the PDF...', { variant: 'info', duration: 2500 })
      const pdf = await buildQuotationPdf(quotation)
      await savePdfToDevice(pdf)
      notify(isEmbeddedWebView() ? 'Download started. Check your Downloads or notifications.' : 'Quotation PDF downloaded', { variant: 'success' })
    } catch (err) {
      console.error('Quotation PDF download failed:', err)
      notify(err?.message || 'The quotation PDF could not be created. Please retry.', { variant: 'danger' })
    } finally {
      setExportingQuotation(false)
    }
  }

  // Opens the phone's own share sheet with just the PDF, so it goes out from the
  // WhatsApp installed on this phone (no Meta API, no text). Where the app/browser
  // cannot share files, the PDF is offered for download to attach by hand.
  const handleShareQuotationWhatsApp = async quotation => {
    if (exportingQuotation) return
    setExportingQuotation(true)
    try {
      notify('Preparing the PDF...', { variant: 'info', duration: 2500 })
      const pdf = await buildQuotationPdf(quotation)
      const file = new File([pdf.blob], pdf.filename, { type: 'application/pdf' })
      const canShareFile = typeof navigator !== 'undefined' && typeof navigator.share === 'function' && (!navigator.canShare || navigator.canShare({ files: [file] }))

      let note = ''
      if (canShareFile) {
        try {
          await navigator.share({ files: [file], title: `Quotation ${quotation.id}` })
          return
        } catch (err) {
          if (err?.name === 'AbortError') return
          // Usually the tap expired while the PDF was being built; a fresh tap on the sheet works.
          note = 'Tap "Share PDF" to choose WhatsApp.'
        }
      } else {
        note = 'This app cannot share files straight to WhatsApp. Download the PDF, then attach it in the WhatsApp chat (tap the paperclip).'
      }
      setSelectedQuotation(null)
      setPreparedShare({ pdf, file, id: quotation.id, phone: quotation.phone, message: '', note })
    } catch (err) {
      console.error('Quotation share failed:', err)
      notify(err?.message || 'The quotation PDF could not be created. Please retry.', { variant: 'danger' })
    } finally {
      setExportingQuotation(false)
    }
  }

  // Emails the PDF as an attachment through the store's SMTP settings (Settings → Email Setup).
  const handleShareQuotationEmail = async quotation => {
    if (exportingQuotation) return
    if (!quotation?.email) {
      notify('Customer email is missing. Edit the quotation and add one.', { variant: 'danger' })
      return
    }
    if (!window.confirm(`Email quotation ${quotation.id} as a PDF to ${quotation.email}?`)) return

    setExportingQuotation(true)
    try {
      notify('Preparing the PDF...', { variant: 'info', duration: 2500 })
      const pdf = await buildQuotationPdf(quotation)
      const result = await sendQuotationPdf(pdf, quotation.dbId, 'email')
      notify(`Quotation emailed to ${result.to}`, { variant: 'success' })
    } catch (err) {
      console.error('Quotation email failed:', err)
      notify(err?.message || 'The quotation email could not be sent.', { variant: 'danger' })
    } finally {
      setExportingQuotation(false)
    }
  }

  if (loading) {
    return (
      <div className="space-y-6 animate-pulse">
        <div className="h-8 w-72 bg-surface rounded-lg" />
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
          {[1, 2, 3, 4].map(i => (
            <div key={i} className="h-24 bg-surface rounded-2xl" />
          ))}
        </div>
        <div className="h-64 bg-surface rounded-2xl" />
      </div>
    )
  }

  return (
    <div className="space-y-6 animate-[fade-in_0.3s_ease]">
      <div className="ui-page-header flex items-center justify-between flex-wrap gap-4">
        <div>
          <h1 className="text-2xl font-bold text-foreground">Quotation Generator</h1>
          <p className="text-sm text-muted mt-1">Generate structured quotations with inventory-linked items and reference images</p>
        </div>
        <button
          onClick={openNewQuotationModal}
          className="ui-actions flex items-center gap-2 px-4 py-2.5 bg-accent hover:bg-accent-hover text-white rounded-xl text-sm font-semibold transition-all"
        >
          <Plus className="w-4 h-4" /> New Quotation
        </button>
      </div>

      <div className="ui-stat-grid grid grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="glass-card p-4 flex items-center gap-3">
          <div className="p-2.5 rounded-xl bg-accent-light"><FileText className="w-5 h-5 text-accent" /></div>
          <div>
            <p className="text-xs text-muted">Total Quotations</p>
            <p className="text-lg font-bold text-foreground">{stats?.total || 0}</p>
          </div>
        </div>
        <div className="glass-card p-4 flex items-center gap-3">
          <div className="p-2.5 rounded-xl bg-blue-500/10"><CalendarDays className="w-5 h-5 text-blue-700" /></div>
          <div>
            <p className="text-xs text-muted">Draft + Sent</p>
            <p className="text-lg font-bold text-blue-700">{(stats?.draft || 0) + (stats?.sent || 0)}</p>
          </div>
        </div>
        <div className="glass-card p-4 flex items-center gap-3">
          <div className="p-2.5 rounded-xl bg-emerald-500/10"><Package className="w-5 h-5 text-emerald-700" /></div>
          <div>
            <p className="text-xs text-muted">Approved</p>
            <p className="text-lg font-bold text-emerald-700">{stats?.approved || 0}</p>
          </div>
        </div>
        <div className="glass-card p-4 flex items-center gap-3">
          <div className="p-2.5 rounded-xl bg-purple-500/10"><IndianRupee className="w-5 h-5 text-purple-700" /></div>
          <div>
            <p className="text-xs text-muted">Quoted Value</p>
            <p className="text-lg font-bold text-purple-700">{formatCurrency(stats?.totalValue || 0)}</p>
          </div>
        </div>
      </div>

      <div className="glass-card p-4 space-y-3">
        <div className="ui-filters flex flex-col md:flex-row md:items-center gap-3">
          <div className="relative flex-1 max-w-md">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted" />
            <input
              value={search}
              onChange={e => setSearch(e.target.value)}
              placeholder="Search by quotation no, customer, or phone"
              className="w-full pl-10 pr-4 py-2.5 bg-surface rounded-xl border border-border text-sm"
            />
          </div>
          <div className="seg-row">
            {['ALL', 'DRAFT', 'SENT', 'APPROVED', 'REJECTED'].map(status => (
              <button
                key={status}
                onClick={() => setStatusFilter(status)}
                data-active={statusFilter === status}
                className="seg-pill"
              >
                {status === 'ALL' ? 'All' : status.charAt(0) + status.slice(1).toLowerCase()}
              </button>
            ))}
          </div>
        </div>

        {/* Mobile: app-style card list */}
        <div className="md:hidden space-y-2.5">
          {filteredQuotations.length === 0 && (
            <div className="glass-card py-12 text-center text-sm text-muted">No quotations found for current filters</div>
          )}
          {filteredQuotations.map((quotation, i) => (
            <div
              key={quotation.dbId}
              onClick={() => setSelectedQuotation(quotation)}
              className="m-card tap-press animate-list-in"
              style={{ animationDelay: `${Math.min(i * 35, 350)}ms` }}
            >
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <p className="font-mono text-accent font-semibold text-sm truncate">{quotation.id}</p>
                  <p className="text-sm font-medium text-foreground truncate mt-0.5">{quotation.customer}</p>
                </div>
                <p className="font-semibold text-foreground text-sm flex-shrink-0">{formatCurrency(quotation.grandTotal)}</p>
              </div>
              <div className="flex items-center justify-between gap-2 mt-2">
                <div className="flex items-center gap-2 min-w-0">
                  <select
                    value={quotation.statusKey}
                    onClick={e => e.stopPropagation()}
                    onChange={e => { e.stopPropagation(); handleStatusChange(quotation.dbId, e.target.value) }}
                    disabled={!!quotation.order}
                    className={`px-2 py-1 rounded-lg text-xs border ${statusColors[quotation.statusKey]}`}
                  >
                    {['DRAFT', 'SENT', 'APPROVED', 'REJECTED'].map(status => (
                      <option key={status} value={status}>{status.charAt(0) + status.slice(1).toLowerCase()}</option>
                    ))}
                  </select>
                  {quotation.order ? (
                    <Link
                      href={`/orders?order=${quotation.order.displayId}`}
                      onClick={(e) => e.stopPropagation()}
                      className="text-xs font-mono text-accent underline truncate"
                    >
                      {quotation.order.displayId}
                    </Link>
                  ) : canConvert(quotation) ? (
                    <button
                      onClick={(e) => {
                        e.stopPropagation();
                        openConvert(quotation);
                      }}
                      className="px-2 py-1 rounded-lg text-xs font-medium bg-accent text-white"
                    >
                      Create order
                    </button>
                  ) : (
                  <span className="text-xs text-muted truncate">{quotation.items.length} items</span>
                  )}
                </div>
                <span className="text-xs text-muted flex-shrink-0">{quotation.date}</span>
              </div>
              <div className="ui-actions flex items-center gap-1 mt-2.5 pt-2.5 border-t border-border">
                <button
                  onClick={e => { e.stopPropagation(); handleShareQuotationWhatsApp(quotation) }}
                  className="tap-press-sm p-2 rounded-lg hover:bg-emerald-500/10 text-muted hover:text-emerald-700 transition-colors"
                  title="Share on WhatsApp"
                >
                  <MessageSquare className="w-4 h-4" />
                </button>
                <button
                  onClick={e => { e.stopPropagation(); handleShareQuotationEmail(quotation) }}
                  className="tap-press-sm p-2 rounded-lg hover:bg-blue-500/10 text-muted hover:text-blue-700 transition-colors"
                  title="Share by Email"
                >
                  <Mail className="w-4 h-4" />
                </button>
                {!quotation.order && (
                  <button
                    onClick={(e) => { e.stopPropagation(); openEditQuotationModal(quotation) }}
                  className="tap-press-sm p-2 rounded-lg hover:bg-accent/10 text-muted hover:text-accent transition-colors"
                  title="Edit"
                >
                  <Pencil className="w-4 h-4" />
                </button>
                )}
                <button
                  onClick={(e) => { e.stopPropagation(); handlePrint(quotation) }}
                  className="tap-press-sm p-2 rounded-lg hover:bg-accent/10 text-muted hover:text-accent transition-colors"
                  title="Print"
                >
                  <Printer className="w-4 h-4" />
                </button>
                <button
                  onClick={e => { e.stopPropagation(); handleDownload(quotation) }}
                  className="tap-press-sm p-2 rounded-lg hover:bg-accent/10 text-muted hover:text-accent transition-colors"
                  title="Download PDF"
                >
                  <Download className="w-4 h-4" />
                </button>
                {!quotation.order && (
                  <button
                    onClick={(e) => { e.stopPropagation(); handleMoveToDraft(quotation) }}
                  className="tap-press-sm p-2 rounded-lg hover:bg-red-500/10 text-muted hover:text-red-600 transition-colors ml-auto"
                  title="Move to Draft"
                >
                  <Trash2 className="w-4 h-4" />
                </button>
                )}
              </div>
            </div>
          ))}
        </div>

        {/* Desktop: table */}
        <div className="ui-table-scroll hidden md:block overflow-x-auto">
          <table className="crm-table">
            <thead>
              <tr>
                <th>Quotation No.</th>
                <th>Customer</th>
                <th>Date</th>
                <th>Items</th>
                <th>Total</th>
                <th>Status</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>
              {filteredQuotations.map(quotation => (
                <tr key={quotation.dbId}>
                  <td>
                    <span className="font-mono text-accent font-medium">{quotation.id}</span>
                  </td>
                  <td>
                    <p className="font-medium text-foreground">{quotation.customer}</p>
                    <p className="text-xs text-muted">{quotation.phone}</p>
                  </td>
                  <td>{quotation.date}</td>
                  <td>{quotation.items.length}</td>
                  <td className="font-semibold text-foreground">{formatCurrency(quotation.grandTotal)}</td>
                  <td>
                    <select
                      value={quotation.statusKey}
                      onChange={e => handleStatusChange(quotation.dbId, e.target.value)}
                      disabled={!!quotation.order}
                      className={`px-2 py-1 rounded-lg text-xs border ${statusColors[quotation.statusKey]}`}
                    >
                      {['DRAFT', 'SENT', 'APPROVED', 'REJECTED'].map(status => (
                        <option key={status} value={status}>{status.charAt(0) + status.slice(1).toLowerCase()}</option>
                      ))}
                    </select>
                    {quotation.order ? (
                      <Link
                        href={`/orders?order=${quotation.order.displayId}`}
                        className="block mt-1 text-xs font-mono text-accent underline"
                      >
                        {quotation.order.displayId}
                      </Link>
                    ) : (
                      canConvert(quotation) && (
                        <button
                          onClick={() => openConvert(quotation)}
                          className="block mt-1 px-2 py-1 rounded-lg text-xs font-medium bg-accent text-white hover:bg-accent-hover whitespace-nowrap"
                        >
                          Create order
                        </button>
                      )
                    )}
                  </td>
                  <td>
                    <div className="ui-actions flex items-center gap-1">
                      <button
                        onClick={() => handleShareQuotationWhatsApp(quotation)}
                        className="p-1.5 rounded-lg hover:bg-emerald-500/10 text-muted hover:text-emerald-700 transition-colors"
                        title="Share on WhatsApp"
                      >
                        <MessageSquare className="w-4 h-4" />
                      </button>
                      <button
                        onClick={() => handleShareQuotationEmail(quotation)}
                        className="p-1.5 rounded-lg hover:bg-blue-500/10 text-muted hover:text-blue-700 transition-colors"
                        title="Share by Email"
                      >
                        <Mail className="w-4 h-4" />
                      </button>
                      {!quotation.order && (
                      <button
                        onClick={() => openEditQuotationModal(quotation)}
                        className="p-1.5 rounded-lg hover:bg-accent/10 text-muted hover:text-accent transition-colors"
                        title="Edit"
                      >
                        <Pencil className="w-4 h-4" />
                      </button>
                      )}
                      <button
                        onClick={() => setSelectedQuotation(quotation)}
                        className="p-1.5 rounded-lg hover:bg-accent/10 text-muted hover:text-accent transition-colors"
                        title="View"
                      >
                        <Eye className="w-4 h-4" />
                      </button>
                      <button
                        onClick={() => handlePrint(quotation)}
                        className="p-1.5 rounded-lg hover:bg-accent/10 text-muted hover:text-accent transition-colors"
                        title="Print"
                      >
                        <Printer className="w-4 h-4" />
                      </button>
                      <button
                        onClick={() => handleDownload(quotation)}
                        className="p-1.5 rounded-lg hover:bg-accent/10 text-muted hover:text-accent transition-colors"
                        title="Download PDF"
                      >
                        <Download className="w-4 h-4" />
                      </button>
                      {!quotation.order && (
                      <button
                        onClick={() => handleMoveToDraft(quotation)}
                        className="p-1.5 rounded-lg hover:bg-red-500/10 text-muted hover:text-red-600 transition-colors"
                        title="Move to Draft"
                      >
                        <Trash2 className="w-4 h-4" />
                      </button>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {filteredQuotations.length === 0 && (
            <div className="text-center py-10 text-sm text-muted">No quotations found for current filters</div>
          )}
        </div>
      </div>

      <Modal isOpen={!!preparedShare} onClose={() => setPreparedShare(null)} title="Share quotation PDF" size="sm">
        {preparedShare && (() => {
          const whatsappUrl = buildWhatsAppUrl(preparedShare.phone, preparedShare.message)
          const canShareFile = typeof navigator !== 'undefined' && navigator.canShare?.({ files: [preparedShare.file] })
          return (
            <div className="space-y-3">
              <p className="text-sm text-muted">The PDF for {preparedShare.id} is ready.</p>
              {preparedShare.note && <p className="text-sm text-foreground">{preparedShare.note}</p>}
              {canShareFile && (
                <button
                  onClick={async () => {
                    try {
                      await navigator.share({ files: [preparedShare.file], title: `Quotation ${preparedShare.id}` })
                      setPreparedShare(null)
                    } catch (err) {
                      if (err?.name !== 'AbortError') notify('File sharing is not available here. Download the PDF, then attach it in WhatsApp.', { variant: 'danger' })
                    }
                  }}
                  className="w-full px-4 py-3 rounded-xl bg-accent text-white font-semibold">
                  Share PDF file
                </button>
              )}
              <a
                href={whatsappUrl}
                target="_blank"
                rel="noopener noreferrer"
                className={`block text-center px-4 py-3 rounded-xl font-semibold ${canShareFile ? 'border border-border text-accent' : 'bg-accent text-white'}`}>
                Open customer's WhatsApp chat
              </a>
              <button
                onClick={async () => {
                  try { await savePdfToDevice(preparedShare.pdf) } catch (err) { notify(err?.message || 'Download failed. Please retry.', { variant: 'danger' }) }
                }}
                className="w-full px-4 py-3 rounded-xl border border-border text-foreground">
                Download PDF
              </button>
            </div>
          )
        })()}
      </Modal>

      <Modal isOpen={!!quotationToDraft} onClose={() => setQuotationToDraft(null)} title="Move Quotation to Draft" size="sm">
        {quotationToDraft && (
          <div className="space-y-4">
            <p className="text-sm text-muted">Move <strong className="text-foreground">{quotationToDraft.customer || quotationToDraft.id}</strong> to drafts? It will be permanently deleted after 30 days.</p>
            <div className="ui-actions flex justify-end gap-3">
              <button onClick={() => setQuotationToDraft(null)} className="px-4 py-2 rounded-lg text-sm text-muted hover:bg-surface-hover">Cancel</button>
              <button onClick={confirmMoveQuotationToDraft} disabled={deletingQuotation} className="px-4 py-2 rounded-lg bg-red-600 text-white text-sm disabled:opacity-50">{deletingQuotation ? 'Moving...' : 'Move to Draft'}</button>
            </div>
          </div>
        )}
      </Modal>

      <Modal
        isOpen={showGenerator}
        onClose={() => {
          setShowGenerator(false)
          setEditingQuotationId(null)
          setForm(createInitialForm())
        }}
        title={isEditMode ? 'Edit Quotation' : 'Create Quotation'}
        size="xl"
      >
        <form onSubmit={handleCreateQuotation} className="space-y-5">
          <div className="grid grid-cols-1 xl:grid-cols-2 gap-5">
            <div className="space-y-4">
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-medium text-muted mb-1.5">Customer Name *</label>
                  <input
                    value={form.customer}
                    onChange={e => setForm(prev => ({ ...prev, customer: e.target.value }))}
                    className="w-full px-3 py-2.5 rounded-xl text-sm"
                    required
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-muted mb-1.5">Phone *</label>
                  <input
                    value={form.phone}
                    onChange={e => setForm(prev => ({ ...prev, phone: e.target.value }))}
                    className="w-full px-3 py-2.5 rounded-xl text-sm"
                    required
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-muted mb-1.5">Email</label>
                  <input
                    type="email"
                    value={form.email}
                    onChange={e => setForm(prev => ({ ...prev, email: e.target.value }))}
                    className="w-full px-3 py-2.5 rounded-xl text-sm"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-muted mb-1.5">Contact Person</label>
                  <input
                    value={form.contactPerson}
                    onChange={e => setForm(prev => ({ ...prev, contactPerson: e.target.value }))}
                    className="w-full px-3 py-2.5 rounded-xl text-sm"
                  />
                </div>
              </div>

              <div>
                <label className="block text-xs font-medium text-muted mb-1.5">Site / Dispatch Address</label>
                <textarea
                  rows={2}
                  value={form.dispatchAddress}
                  onChange={e => setForm(prev => ({ ...prev, dispatchAddress: e.target.value }))}
                  className="w-full px-3 py-2.5 rounded-xl text-sm resize-none"
                />
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-medium text-muted mb-1.5">Date</label>
                  <input
                    type="date"
                    value={form.date}
                    onChange={e => setForm(prev => ({ ...prev, date: e.target.value }))}
                    className="w-full px-3 py-2.5 rounded-xl text-sm"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-muted mb-1.5">Valid Until</label>
                  <input
                    type="date"
                    value={form.validUntil}
                    onChange={e => setForm(prev => ({ ...prev, validUntil: e.target.value }))}
                    className="w-full px-3 py-2.5 rounded-xl text-sm"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-muted mb-1.5">Road Permit</label>
                  <input
                    value={form.roadPermit}
                    onChange={e => setForm(prev => ({ ...prev, roadPermit: e.target.value }))}
                    className="w-full px-3 py-2.5 rounded-xl text-sm"
                  />
                </div>
              </div>

              <div className="space-y-3 rounded-xl border border-border bg-surface p-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="text-sm font-semibold text-foreground">Bank Details</h3>
                  <p className="text-[11px] text-muted">These details are printed on the quotation and can be updated per quote.</p>
                </div>

                <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                  <div>
                    <label className="block text-xs font-medium text-muted mb-1.5">Account Name</label>
                    <input
                      value={form.bankDetails?.accountName || ''}
                      onChange={e => updateBankDetails({ accountName: e.target.value })}
                      className="w-full px-3 py-2.5 rounded-xl text-sm"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-muted mb-1.5">Bank Name</label>
                    <input
                      value={form.bankDetails?.bankName || ''}
                      onChange={e => updateBankDetails({ bankName: e.target.value })}
                      className="w-full px-3 py-2.5 rounded-xl text-sm"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-muted mb-1.5">Account Number</label>
                    <input
                      value={form.bankDetails?.accountNumber || ''}
                      onChange={e => updateBankDetails({ accountNumber: e.target.value })}
                      className="w-full px-3 py-2.5 rounded-xl text-sm"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-muted mb-1.5">IFSC Code</label>
                    <input
                      value={form.bankDetails?.ifscCode || ''}
                      onChange={e => updateBankDetails({ ifscCode: e.target.value.toUpperCase() })}
                      className="w-full px-3 py-2.5 rounded-xl text-sm"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-muted mb-1.5">Branch Name</label>
                    <input
                      value={form.bankDetails?.branchName || ''}
                      onChange={e => updateBankDetails({ branchName: e.target.value })}
                      className="w-full px-3 py-2.5 rounded-xl text-sm"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-muted mb-1.5">UPI ID</label>
                    <input
                      value={form.bankDetails?.upiId || ''}
                      onChange={e => updateBankDetails({ upiId: e.target.value })}
                      className="w-full px-3 py-2.5 rounded-xl text-sm"
                    />
                  </div>
                </div>
              </div>

              <div className="space-y-3 rounded-xl border border-border bg-surface p-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h3 className="text-sm font-semibold text-foreground flex items-center gap-1.5">
                      <QrCode className="w-4 h-4 text-accent" /> Payment QR
                    </h3>
                    <p className="text-[11px] text-muted">Set once for all quotations. You can replace it anytime.</p>
                  </div>
                  <label className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-border text-xs text-muted hover:text-accent hover:border-accent/40 cursor-pointer">
                    <Upload className="w-3.5 h-3.5" />
                    {uploadingPaymentQr ? 'Uploading...' : storeSettings?.paymentQr ? 'Change QR' : 'Upload QR'}
                    <input
                      type="file"
                      accept="image/*"
                      className="hidden"
                      disabled={uploadingPaymentQr}
                      onChange={e => {
                        handlePaymentQrUpload(e.target.files)
                        e.target.value = ''
                      }}
                    />
                  </label>
                  {storeSettings?.paymentQr && (
                    <button
                      type="button"
                      onClick={handleDeletePaymentQr}
                      disabled={uploadingPaymentQr}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-danger/20 text-xs text-danger hover:bg-danger/10 transition-colors"
                    >
                      Remove QR
                    </button>
                  )}
                </div>

                {storeSettings?.paymentQr ? (
                  <div className="flex items-center gap-3">
                    <Image
                      src={storeSettings.paymentQr}
                      alt="Payment QR"
                      width={96}
                      height={96}
                      unoptimized
                      className="w-24 h-24 rounded-lg border border-border bg-white p-1 object-contain"
                    />
                    <p className="text-[11px] text-muted">This QR appears in the quotation preview and print sheet.</p>
                  </div>
                ) : (
                  <div className="w-24 h-24 rounded-lg border border-dashed border-border flex items-center justify-center text-[10px] text-muted text-center px-2">
                    Payment QR not added
                  </div>
                )}
              </div>

              <div className="space-y-3">
                <div className="flex items-center justify-between">
                  <h3 className="text-sm font-semibold text-foreground">Quotation Items</h3>
                  <button
                    type="button"
                    onClick={addItem}
                    className="flex items-center gap-1.5 text-xs px-2.5 py-1.5 rounded-lg border border-border text-muted hover:text-accent hover:border-accent/40"
                  >
                    <Plus className="w-3.5 h-3.5" /> Add Item
                  </button>
                </div>

                {form.items.map((item, index) => {
                  const amount = (Number(item.quantity) || 0) * (Number(item.rate) || 0)
                  const selectedImage = getItemDisplayImage(item)

                  return (
                    <div key={index} className="bg-surface border border-border rounded-xl p-3 space-y-2">
                      <div className="ui-form-grid grid grid-cols-12 gap-2">
                        <div className="col-span-12 md:col-span-6">
                          <label className="block text-[11px] text-muted mb-1">Inventory Product (optional)</label>
                          <select
                            value={item.isCustom ? 'custom' : item.productId}
                            onChange={e => handleProductSelect(index, e.target.value)}
                            className="w-full px-3 py-2 rounded-lg text-xs"
                          >
                            <option value="">Select from inventory</option>
                            <option value="custom">Custom item (manual)</option>
                            {products.filter(product => product.isSellable !== false).map(product => (
                              <option key={product.id} value={product.id}>
                                {product.name} ({product.sku}) - Stock: {product.stock}
                              </option>
                            ))}
                          </select>
                        </div>
                        <div className="col-span-12 md:col-span-6">
                          <label className="block text-[11px] text-muted mb-1">Item Name *</label>
                          <input
                            value={item.name}
                            onChange={e => updateItem(index, { name: e.target.value })}
                            className="w-full px-3 py-2 rounded-lg text-xs"
                            required
                          />
                        </div>
                        <div className="col-span-12">
                          <label className="block text-[11px] text-muted mb-1">Description</label>
                          <textarea
                            rows={2}
                            value={item.description}
                            onChange={e => updateItem(index, { description: e.target.value })}
                            className="w-full px-3 py-2 rounded-lg text-xs resize-none"
                          />
                        </div>
                        <div className="col-span-4 md:col-span-2">
                          <label className="block text-[11px] text-muted mb-1">Qty</label>
                          <input
                            type="number"
                            min="1"
                            value={item.quantity}
                            onChange={e => updateItem(index, { quantity: parseInt(e.target.value || '1') })}
                            className="w-full px-2 py-2 rounded-lg text-xs"
                          />
                        </div>
                        <div className="col-span-4 md:col-span-3">
                          <label className="block text-[11px] text-muted mb-1">Rate</label>
                          <input
                            type="number"
                            min="0"
                            value={item.rate}
                            onChange={e => updateItem(index, { rate: parseInt(e.target.value || '0') })}
                            className="w-full px-2 py-2 rounded-lg text-xs"
                          />
                        </div>
                        <div className="col-span-4 md:col-span-3">
                          <label className="block text-[11px] text-muted mb-1">Amount</label>
                          <div className="w-full px-2 py-2 rounded-lg text-xs bg-surface-hover border border-border text-right font-medium">
                            {formatCurrency(amount)}
                          </div>
                        </div>
                        <div className="col-span-12 md:col-span-4">
                          <label className="block text-[11px] text-muted mb-1">Reference Image</label>
                          <div className="flex items-center gap-2">
                            <label className="inline-flex items-center gap-1.5 px-2.5 py-2 rounded-lg border border-border text-xs text-muted hover:text-accent hover:border-accent/40 cursor-pointer">
                              <Upload className="w-3.5 h-3.5" />
                              {uploadingIndex === index ? 'Uploading...' : 'Upload'}
                              <input
                                type="file"
                                accept="image/*"
                                className="hidden"
                                onChange={e => handleReferenceImageUpload(index, e.target.files)}
                                disabled={uploadingIndex === index}
                              />
                            </label>
                            {item.referenceImage && (
                              <Image
                                src={item.referenceImage}
                                alt="reference"
                                width={48}
                                height={40}
                                unoptimized
                                className="w-12 h-10 rounded border border-border object-cover"
                              />
                            )}
                          </div>

                          <label className="block text-[11px] text-muted mt-2 mb-1">Image Used In Quotation</label>
                          <select
                            value={item.imageSource || 'REFERENCE'}
                            onChange={e => updateItem(index, { imageSource: e.target.value })}
                            className="w-full px-2 py-2 rounded-lg text-xs"
                          >
                            <option value="PRODUCT" disabled={!item.productImage}>Product Image</option>
                            <option value="REFERENCE">Reference Upload</option>
                          </select>

                          <div className="mt-2">
                            {selectedImage ? (
                              <Image
                                src={selectedImage}
                                alt="selected item"
                                width={120}
                                height={80}
                                unoptimized
                                className="w-[120px] h-20 rounded border border-border object-cover"
                              />
                            ) : (
                              <p className="text-[11px] text-muted">No image selected</p>
                            )}
                          </div>
                        </div>
                      </div>

                      {form.items.length > 1 && (
                        <div className="flex justify-end">
                          <button
                            type="button"
                            onClick={() => removeItem(index)}
                            className="inline-flex items-center gap-1 text-xs text-red-600 hover:text-red-700"
                          >
                            <X className="w-3.5 h-3.5" /> Remove
                          </button>
                        </div>
                      )}
                    </div>
                  )
                })}
              </div>

              <div className="space-y-3 rounded-xl border border-border bg-surface p-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="text-sm font-semibold text-foreground">Charges & Tax</h3>
                  <p className="text-[11px] text-muted">Installation charge is calculated automatically from subtotal.</p>
                </div>

                <div className="grid grid-cols-1 xl:grid-cols-5 gap-3">
                  <div className="xl:col-span-2 min-w-0 rounded-xl border border-border/70 bg-background/40 p-3 space-y-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <label className="block text-xs font-medium text-muted">Installation %</label>
                      <div className="ui-actions flex flex-wrap items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => setForm(prev => ({ ...prev, installationPercent: 5 }))}
                          className="px-2 py-1 rounded-lg border border-border text-[11px] font-medium text-muted hover:text-accent hover:border-accent/40 whitespace-nowrap"
                        >
                          Set 5%
                        </button>
                        <button
                          type="button"
                          onClick={() => setForm(prev => ({ ...prev, installationPercent: 0 }))}
                          className="px-2 py-1 rounded-lg border border-border text-[11px] font-medium text-muted hover:text-red-600 hover:border-red-300 whitespace-nowrap"
                        >
                          Set 0%
                        </button>
                      </div>
                    </div>

                    <div className="relative max-w-[180px]">
                      <input
                        type="number"
                        min="0"
                        max="100"
                        value={form.installationPercent}
                        onChange={e => setForm(prev => ({ ...prev, installationPercent: parseFloat(e.target.value || '0') }))}
                        className="w-full px-3 pr-8 py-2.5 rounded-xl text-sm"
                      />
                      <span className="absolute right-3 top-1/2 -translate-y-1/2 text-xs text-muted">%</span>
                    </div>

                    <div className="pt-2 border-t border-border/60 space-y-2">
                      <label className="block text-xs font-medium text-muted">Discount</label>
                      <div className="grid grid-cols-2 gap-2">
                        <select
                          value={form.discountType}
                          onChange={e => setForm(prev => ({ ...prev, discountType: e.target.value }))}
                          className="w-full px-2 py-2 rounded-lg text-xs"
                        >
                          <option value="PERCENT">Percent (%)</option>
                          <option value="FLAT">Amount (Rs.)</option>
                        </select>
                        <div className="relative">
                          <input
                            type="number"
                            min="0"
                            max={form.discountType === 'PERCENT' ? '100' : undefined}
                            step="0.01"
                            value={form.discountValue}
                            onChange={e => setForm(prev => ({ ...prev, discountValue: parseFloat(e.target.value || '0') }))}
                            className="w-full px-2 pr-8 py-2 rounded-lg text-xs"
                          />
                          <span className="absolute right-2 top-1/2 -translate-y-1/2 text-[10px] text-muted">
                            {form.discountType === 'PERCENT' ? '%' : 'Rs'}
                          </span>
                        </div>
                      </div>
                      <p className="text-[11px] text-muted">
                        Discount applied: <span className="font-semibold text-foreground">{formatCurrency(computed.discountAmount)}</span>
                      </p>
                    </div>

                    <p className="text-[11px] text-muted">
                      Current charge: <span className="font-semibold text-foreground">{formatCurrency(computed.installationCharge)}</span>
                    </p>
                  </div>

                  <div className="xl:col-span-3 min-w-0 grid grid-cols-1 md:grid-cols-3 gap-3">
                    <div className="min-w-0">
                      <label className="block text-xs font-medium text-muted mb-1.5">Freight</label>
                      <input
                        type="number"
                        min="0"
                        value={form.freightCharge}
                        onChange={e => setForm(prev => ({ ...prev, freightCharge: parseInt(e.target.value || '0') }))}
                        className="w-full px-3 py-2.5 rounded-xl text-sm"
                      />
                    </div>

                    <div className="min-w-0">
                      <label className="block text-xs font-medium text-muted mb-1.5">Loading</label>
                      <input
                        type="number"
                        min="0"
                        value={form.loadingCharge}
                        onChange={e => setForm(prev => ({ ...prev, loadingCharge: parseInt(e.target.value || '0') }))}
                        className="w-full px-3 py-2.5 rounded-xl text-sm"
                      />
                    </div>

                    <div className="min-w-0">
                      <label className="block text-xs font-medium text-muted mb-1.5">GST %</label>
                      <div className="relative">
                        <input
                          type="number"
                          min="0"
                          max="100"
                          value={form.gstPercent}
                          onChange={e => setForm(prev => ({ ...prev, gstPercent: parseFloat(e.target.value || '0') }))}
                          className="w-full px-3 pr-8 py-2.5 rounded-xl text-sm"
                        />
                        <span className="absolute right-3 top-1/2 -translate-y-1/2 text-xs text-muted">%</span>
                      </div>
                    </div>
                  </div>
                </div>
              </div>

              <div>
                <label className="block text-xs font-medium text-muted mb-1.5">Terms & Conditions (one per line)</label>
                <textarea
                  rows={6}
                  value={form.termsText}
                  onChange={e => setForm(prev => ({ ...prev, termsText: e.target.value }))}
                  className="w-full px-3 py-2.5 rounded-xl text-xs"
                />
              </div>
            </div>

            <div className="space-y-3">
              <h3 className="text-sm font-semibold text-foreground">Live Preview (sample-matching format)</h3>
              <div className="border border-border rounded-xl p-2 bg-surface max-h-[72vh] overflow-auto">
                <div className="min-w-[440px]">
                  <QuotationSheetPreview quotation={previewQuotation} storeSettings={storeSettings} />
                </div>
              </div>
            </div>
          </div>

          <div className="flex flex-col gap-3 border-t border-border pt-4 sm:flex-row sm:items-center sm:justify-between">
            <div className="text-sm text-muted">
              Final Amount: <span className="font-semibold text-foreground whitespace-nowrap">{formatCurrency(previewQuotation.grandTotal)}</span>
            </div>
            <div className="ui-actions grid grid-cols-2 gap-2 sm:flex sm:items-center">
              <button
                type="button"
                onClick={() => {
                  setShowGenerator(false)
                  setEditingQuotationId(null)
                  setForm(createInitialForm())
                }}
                className="px-4 py-2.5 rounded-xl border border-border text-sm text-muted hover:text-foreground hover:bg-surface-hover transition-colors sm:border-transparent"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={saving}
                className="px-5 py-2.5 bg-accent hover:bg-accent-hover text-white rounded-xl text-sm font-semibold transition-all disabled:opacity-50"
              >
                {saving ? 'Saving...' : isEditMode ? 'Update Quotation' : 'Save Quotation'}
              </button>
            </div>
          </div>
        </form>
      </Modal>

      <Modal isOpen={!!selectedQuotation} onClose={() => setSelectedQuotation(null)} title="Quotation Preview" size="xl">
        {selectedQuotation && (
          <div className="space-y-4">
            <div className="flex items-center justify-between flex-wrap gap-2">
              <div>
                <p className="text-sm text-muted">Quotation</p>
                <p className="font-mono text-accent font-semibold">{selectedQuotation.id}</p>
              </div>
              <div className="ui-actions flex items-center gap-2">
                <span className={`px-2 py-1 rounded-full text-xs border ${statusColors[selectedQuotation.statusKey]}`}>
                  {selectedQuotation.status}
                </span>
                <button
                  onClick={() => handleShareQuotationWhatsApp(selectedQuotation)}
                  className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg border border-emerald-500/20 text-xs text-emerald-700 hover:bg-emerald-500/10"
                >
                  <MessageSquare className="w-3.5 h-3.5" /> WhatsApp
                </button>
                <button
                  onClick={() => handleShareQuotationEmail(selectedQuotation)}
                  className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg border border-blue-500/20 text-xs text-blue-700 hover:bg-blue-500/10"
                >
                  <Mail className="w-3.5 h-3.5" /> Email
                </button>
                {selectedQuotation.order ? (
                  <Link
                    href={`/orders?order=${selectedQuotation.order.displayId}`}
                    className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg border border-accent/40 text-xs text-accent font-mono"
                  >
                    Order {selectedQuotation.order.displayId}
                  </Link>
                ) : (
                  <>
                    {canConvert(selectedQuotation) && (
                      <button
                        onClick={() => openConvert(selectedQuotation)}
                        className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg bg-accent text-white text-xs font-medium hover:bg-accent-hover"
                      >
                        Create order
                      </button>
                    )}
                <button
                  onClick={() => openEditQuotationModal(selectedQuotation)}
                  className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg border border-border text-xs text-muted hover:text-accent hover:border-accent/40"
                >
                  <Pencil className="w-3.5 h-3.5" /> Edit
                </button>
                </>
                )}
                <button
                  onClick={() => handlePrint(selectedQuotation)}
                  className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg border border-border text-xs text-muted hover:text-accent hover:border-accent/40"
                >
                  <Printer className="w-3.5 h-3.5" /> Print
                </button>
                <button
                  onClick={() => handleDownload(selectedQuotation)}
                  className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg border border-border text-xs text-muted hover:text-accent hover:border-accent/40"
                >
                  <Download className="w-3.5 h-3.5" /> Download
                </button>
                {!selectedQuotation.order && (
                <button
                  onClick={() => handleMoveToDraft(selectedQuotation)}
                  className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg border border-red-500/20 text-xs text-red-700 hover:bg-red-500/10"
                >
                  <Trash2 className="w-3.5 h-3.5" /> Move to Draft
                </button>
                )}
              </div>
            </div>
            <div className="overflow-x-auto">
              <div className="min-w-[440px]">
                <QuotationSheetPreview quotation={selectedQuotation} storeSettings={storeSettings} />
              </div>
            </div>
          </div>
        )}
      </Modal>

      {convertingQuotation && (
        <ConvertToOrderDialog
          key={convertingQuotation.dbId}
          quotation={convertingQuotation}
          onClose={() => setConvertingQuotation(null)}
          onConverted={loadData}
        />
      )}
    </div>
  )
}
