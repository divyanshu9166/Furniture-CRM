export const WHATSAPP_INQUIRY_SOURCE = 'WhatsApp Inquiry'
/** Leads converted from Google Maps prospecting (cold, no opt-in). */
export const PROSPECT_LEAD_SOURCE = 'Prospecting'

export const LEAD_SOURCE_OPTIONS = [
  'WhatsApp',
  WHATSAPP_INQUIRY_SOURCE,
  'Instagram',
  'Facebook',
  'Website',
  'Showroom Visit',
  'IndiaMART',
  PROSPECT_LEAD_SOURCE,
] as const

export type LeadSource = (typeof LEAD_SOURCE_OPTIONS)[number]
