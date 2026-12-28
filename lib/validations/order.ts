import { z } from 'zod'

export const createOrderSchema = z.object({
  customer: z.string().min(1),
  phone: z.string().min(10),
  productId: z.number(),
  quantity: z.number().min(1).default(1),
  amount: z.number().min(0),
  source: z.enum(['STORE', 'AMAZON', 'FLIPKART', 'SHOPIFY']).default('STORE'),
  godownId: z.number().int().positive().optional(),
  payment: z.enum(['PAID', 'PARTIAL', 'PENDING']).default('PENDING'),
  notes: z.string().optional(),
})

export const updateOrderStatusSchema = z.object({
  id: z.number().int().positive(),
  status: z.enum(['CONFIRMED', 'PROCESSING', 'SHIPPED', 'DELIVERED', 'CANCELLED']),
  // Where the goods leave from on delivery; null = any location.
  godownId: z.number().int().positive().nullable().optional(),
});

const calendarDay = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Choose a valid date").optional();
const advanceFields = {
  amount: z.number().int("Enter whole rupees").positive().max(2147483647),
  method: z.enum(["Cash", "UPI", "Card", "Bank Transfer", "Cheque"]),
  reference: z.string().max(100).optional(),
};

export const convertQuotationSchema = z.object({
  quotationId: z.number().int().positive(),
  expectedDate: calendarDay,
  godownId: z.number().int().positive().optional(),
  advance: z.object(advanceFields).optional(),
});

export const billOrderSchema = z.object({
  orderId: z.number().int().positive(),
  placeOfSupply: z.string().max(80).optional(),
  dueDate: calendarDay,
});

export const orderAdvanceSchema = z.object({ orderId: z.number().int().positive(), ...advanceFields,
})

export type CreateOrderInput = z.infer<typeof createOrderSchema>
