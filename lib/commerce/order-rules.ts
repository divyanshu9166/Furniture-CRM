/** Pure rules for sales orders. Safe to import from client components. */

export const ORDER_STAGES = ["CONFIRMED", "PROCESSING", "SHIPPED", "DELIVERED"] as const;
export type OrderStageValue = (typeof ORDER_STAGES)[number] | "CANCELLED";

/** Delivered and cancelled are final; anything before that can be moved or cancelled. */
export function allowedStatuses(current: string): OrderStageValue[] {
  if (current === "DELIVERED" || current === "CANCELLED") return [];
  return [...ORDER_STAGES, "CANCELLED" as const].filter((s) => s !== current);
}

/** Stock is ours to move only for store and web-shop sales; marketplaces keep their own. */
export function movesStock(source: string) {
  return source === "STORE" || source === "SHOPIFY";
}

interface Line {
  name: string;
  quantity: number;
  kind?: string | null;
}

/** "Classroom Desk +2 more" and the number of units, ignoring service charges. */
export function summariseLines(lines: Line[], fallback: { name?: string | null; quantity: number }) {
  const goods = lines.filter((l) => l.kind !== "CHARGE");
  if (!goods.length) return { product: fallback.name || "Order", quantity: fallback.quantity };
  return {
    product: goods.length > 1 ? `${goods[0].name} +${goods.length - 1} more` : goods[0].name,
    quantity: goods.reduce((sum, l) => sum + l.quantity, 0),
  };
}

interface Money {
  amount: number;
  type: string;
  status: string;
  isReversal: boolean;
}

/** Money actually held against a record: receipts minus refunds, ignoring reversed and bounced. */
export function netReceived(payments: Money[]) {
  return payments
    .filter((p) => !p.isReversal && p.status !== "Reversed" && p.status !== "Bounced")
    .reduce((sum, p) => sum + (p.type === "OUT" ? -p.amount : p.amount), 0);
}

export function paymentStatusFor(received: number, total: number) {
  return received >= total && total > 0 ? ("PAID" as const) : received > 0 ? ("PARTIAL" as const) : ("PENDING" as const);
}
