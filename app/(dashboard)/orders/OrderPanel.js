"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { Check, FileText, Loader2, Receipt } from "lucide-react";
import Modal from "@/components/Modal";
import { useAlertToast } from "@/components/AlertToastProvider";
import {
  addOrderAdvance as addOrderAdvanceAction,
  createBillFromOrder as createBillFromOrderAction,
  getOrderDetail as getOrderDetailAction,
  updateOrderStatus as updateOrderStatusAction,
} from "@/app/actions/orders";
import { safeActions } from "@/lib/safe-actions";
import { ORDER_STAGES } from "@/lib/commerce/order-rules";
import { gstStates, supplyState } from "@/lib/billing/invoice-document";

const { addOrderAdvance, createBillFromOrder, getOrderDetail, updateOrderStatus } = safeActions({
  addOrderAdvance: addOrderAdvanceAction,
  createBillFromOrder: createBillFromOrderAction,
  getOrderDetail: getOrderDetailAction,
  updateOrderStatus: updateOrderStatusAction,
});

const money = (value) => `₹${Number(value || 0).toLocaleString("en-IN")}`;
const label = (status) => status.charAt(0) + status.slice(1).toLowerCase();
const field =
  "w-full px-3 py-2 bg-surface border border-border rounded-xl text-sm text-foreground focus:outline-none focus:border-accent/50";
const primary =
  "px-4 py-2 rounded-xl bg-accent text-white text-sm font-medium hover:bg-accent-hover disabled:opacity-50 flex items-center justify-center gap-2";
const secondary =
  "px-4 py-2 rounded-xl border border-border bg-surface text-sm text-muted hover:text-foreground disabled:opacity-50";

/** One sales order: what was ordered, where it stands, and the next step. */
export default function OrderPanel({ orderId, onClose, onChanged }) {
  const { notify } = useAlertToast();
  const [order, setOrder] = useState(null);
  const [loadError, setLoadError] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState(null); // "DELIVERED" | "CANCELLED" | "bill" | "advance"
  const [godownId, setGodownId] = useState("");
  const [state, setState] = useState("");
  const [dueDate, setDueDate] = useState("");
  const [advance, setAdvance] = useState({ amount: "", method: "UPI", reference: "" });

  const apply = useCallback((res) => {
    if (!res.success) return setLoadError(res.error);
    setOrder(res.data);
    setGodownId(String(res.data.godownId ?? res.data.godowns[0]?.id ?? ""));
    setState(supplyState(res.data.state)?.name ?? "");
  }, []);

  useEffect(() => {
    getOrderDetail(orderId).then(apply);
  }, [orderId, apply]);

  const run = async (action, payload, done) => {
    setBusy(true);
    setError("");
    const res = await action(payload);
    if (res.success) {
      setOpen(null);
      notify(done(res.data), { variant: "success" });
      apply(await getOrderDetail(orderId));
      onChanged();
    } else setError(res.error);
    setBusy(false);
  };

  const setStatus = (status, extra = {}) =>
    run(
      updateOrderStatus,
      { id: order.dbId, status, ...extra },
      () => `${order.id} marked ${label(status)}`,
    );

  const toggle = (name) => {
    setError("");
    setOpen((current) => (current === name ? null : name));
  };

  const content = () => {
    if (loadError) return <p className="text-sm text-red-600">{loadError}</p>;
    if (!order) {
      return (
        <div className="py-10 flex justify-center text-muted">
          <Loader2 className="w-5 h-5 animate-spin" />
        </div>
      );
    }

    const cancelled = order.status === "CANCELLED";
    const issuedBill = order.bill && !order.bill.heldAt ? order.bill : null;
    const subtotal = order.lines.reduce((sum, line) => sum + line.price * line.quantity, 0);
    const tax = order.gstPercent ? order.amount - subtotal + order.discount : 0;
    // Counter orders can be marked paid without a payment record.
    const paidAtCounter = order.payment === "PAID" && !order.payments.length && !order.bill;
    const balance = issuedBill
      ? issuedBill.balanceDue
      : paidAtCounter
        ? 0
        : Math.max(0, order.amount - order.received);
    const available = (line) =>
      godownId
        ? (line.stockByGodown.find((row) => row.godownId === Number(godownId))?.quantity ?? 0)
        : line.stock;
    const showStock = order.needsStockOnDelivery && !cancelled;
    const stage = ORDER_STAGES.indexOf(order.status);
    const steps = order.statuses.filter((s) => s !== "CANCELLED" && s !== "DELIVERED");

    return (
      <div className="space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div>
            <p className="text-sm font-semibold text-foreground">{order.customer}</p>
            <p className="text-xs text-muted">{order.phone}</p>
            {order.address && <p className="text-xs text-muted">{order.address}</p>}
          </div>
          <div className="text-right text-xs text-muted">
            <p>Ordered {order.date}</p>
            {order.deliveryDate ? (
              <p>Delivered {order.deliveryDate}</p>
            ) : (
              order.expectedDate && <p>Expected {order.expectedDate}</p>
            )}
            {order.quotation && (
              <p>
                From quotation{" "}
                <Link href="/quotations" className="font-mono text-accent underline">
                  {order.quotation.displayId}
                </Link>
              </p>
            )}
          </div>
        </div>

        {cancelled ? (
          <p className="rounded-xl bg-danger-light text-danger text-sm text-center py-2">
            This order is cancelled
          </p>
        ) : (
          <ol className="grid grid-cols-4 gap-1">
            {ORDER_STAGES.map((name, index) => (
              <li key={name} className="text-center">
                <div
                  className={`h-1.5 rounded-full ${index <= stage ? "bg-accent" : "bg-border"}`}
                />
                <span
                  className={`text-[11px] ${index === stage ? "font-semibold text-foreground" : "text-muted"}`}
                >
                  {label(name)}
                </span>
              </li>
            ))}
          </ol>
        )}

        <div className="rounded-xl border border-border p-3 text-sm">
          {order.lines.map((line) => (
            <div
              key={line.id}
              className="flex justify-between gap-3 py-1.5 border-b border-border/50 last:border-0"
            >
              <div className="min-w-0">
                <p className="text-foreground">{line.name}</p>
                <p className="text-xs text-muted">
                  {line.quantity} × {money(line.price)}
                  {showStock && line.stock !== null && (
                    <span
                      className={
                        available(line) < line.quantity ? "text-red-600 font-medium" : ""
                      }
                    >
                      {" "}
                      · {available(line)} in stock
                    </span>
                  )}
                </p>
              </div>
              <p className="text-foreground whitespace-nowrap">
                {money(line.price * line.quantity)}
              </p>
            </div>
          ))}
          <dl className="mt-2 pt-2 border-t border-border space-y-1 text-xs">
            {order.discount > 0 && (
              <div className="flex justify-between text-muted">
                <dt>Discount</dt>
                <dd>-{money(order.discount)}</dd>
              </div>
            )}
            {tax > 0 && (
              <div className="flex justify-between text-muted">
                <dt>GST {order.gstPercent}%</dt>
                <dd>{money(tax)}</dd>
              </div>
            )}
            <div className="flex justify-between text-sm font-semibold text-foreground">
              <dt>Order total</dt>
              <dd>{money(order.amount)}</dd>
            </div>
            {!cancelled && (
              <div className="flex justify-between text-muted">
                <dt>{issuedBill ? "Balance on bill" : "Balance to collect"}</dt>
                <dd className={balance > 0 ? "text-red-600 font-medium" : "text-success"}>
                  {money(balance)}
                </dd>
              </div>
            )}
          </dl>
        </div>

        {order.payments.length > 0 && (
          <div className="text-xs space-y-1">
            <p className="font-semibold text-muted uppercase tracking-wider text-[10px]">
              Advances
            </p>
            {order.payments.map((payment) => (
              <div key={payment.id} className="flex justify-between text-muted">
                <span>
                  {payment.date} · {payment.method} · {payment.displayId}
                  {payment.type === "OUT" ? " · refund" : ""}
                  {["Reversed", "Bounced"].includes(payment.status) ? ` · ${payment.status}` : ""}
                </span>
                <span className="text-foreground">{money(payment.amount)}</span>
              </div>
            ))}
          </div>
        )}

        {order.bill && (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-info-light px-3 py-2">
            <span className="text-xs text-info">
              <FileText className="inline w-3.5 h-3.5 mr-1" />
              {order.bill.heldAt
                ? `Draft bill ${order.bill.displayId} · ${money(order.bill.total)}. Check HSN and GST, then finalize.`
                : `Bill ${order.bill.displayId} · ${money(order.bill.total)}`}
            </span>
            {order.canBill && (
              <Link
                href={`/billing?bill=${order.bill.displayId}`}
                className="text-xs font-semibold text-info underline"
              >
                Open in Billing
              </Link>
            )}
          </div>
        )}

        {error && (
          <p role="alert" className="text-sm text-red-600">
            {error}
          </p>
        )}

        {!cancelled && (
          <div className="flex flex-wrap gap-2">
            {order.statuses.includes("DELIVERED") && (
              <button type="button" onClick={() => toggle("DELIVERED")} className={primary}>
                <Check className="w-4 h-4" /> Mark Delivered
              </button>
            )}
            {!order.bill && order.canBill && (
              <button type="button" onClick={() => toggle("bill")} className={secondary}>
                <Receipt className="inline w-4 h-4 mr-1" /> Create bill
              </button>
            )}
            {!issuedBill && !paidAtCounter && order.amount > order.received && (
              <button type="button" onClick={() => toggle("advance")} className={secondary}>
                Record advance
              </button>
            )}
            {steps.map((status) => (
              <button
                key={status}
                type="button"
                disabled={busy}
                onClick={() => setStatus(status)}
                className={secondary}
              >
                Mark {label(status)}
              </button>
            ))}
            {order.canCancel && order.statuses.includes("CANCELLED") && (
              <button
                type="button"
                onClick={() => toggle("CANCELLED")}
                className="px-4 py-2 rounded-xl border border-red-500/20 text-sm text-red-700 hover:bg-red-500/10"
              >
                Cancel order
              </button>
            )}
          </div>
        )}

        {open === "DELIVERED" && (
          <div className="rounded-xl border border-border p-3 space-y-3">
            <p className="text-sm text-foreground">
              {order.needsStockOnDelivery
                ? "The goods are taken out of stock now."
                : "Stock for this order is already taken out."}{" "}
              A delivered order cannot be changed back.
            </p>
            {order.needsStockOnDelivery && order.godowns.length > 0 && (
              <label className="block text-xs font-medium text-muted">
                Dispatched from
                <select
                  value={godownId}
                  onChange={(e) => setGodownId(e.target.value)}
                  className={`${field} mt-1`}
                >
                  {order.godowns.map((godown) => (
                    <option key={godown.id} value={godown.id}>
                      {godown.name}
                    </option>
                  ))}
                  <option value="">Any location</option>
                </select>
              </label>
            )}
            <button
              type="button"
              disabled={busy}
              onClick={() =>
                setStatus(
                  "DELIVERED",
                  order.needsStockOnDelivery
                    ? { godownId: godownId ? Number(godownId) : null }
                    : {},
                )
              }
              className={primary}
            >
              {busy && <Loader2 className="w-4 h-4 animate-spin" />} Confirm delivery
            </button>
          </div>
        )}

        {open === "CANCELLED" && (
          <div className="rounded-xl border border-red-500/20 p-3 space-y-3">
            <p className="text-sm text-foreground">
              Cancel {order.id}?{order.stockIssued ? " Its goods go back into stock." : ""}
              {order.quotation ? " The quotation can then be converted again." : ""}
            </p>
            <button
              type="button"
              disabled={busy}
              onClick={() => setStatus("CANCELLED")}
              className="px-4 py-2 rounded-xl bg-red-600 text-white text-sm disabled:opacity-50"
            >
              Yes, cancel the order
            </button>
          </div>
        )}

        {open === "bill" && (
          <form
            className="rounded-xl border border-border p-3 space-y-3"
            onSubmit={(e) => {
              e.preventDefault();
              run(
                createBillFromOrder,
                {
                  orderId: order.dbId,
                  placeOfSupply: state || undefined,
                  dueDate: dueDate || undefined,
                },
                (bill) => `Draft bill ${bill.displayId} created`,
              );
            }}
          >
            <p className="text-xs text-muted">
              A draft bill with these lines is created. You review and finalize it in Billing; the
              advance goes onto it then.
            </p>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <label className="block text-xs font-medium text-muted">
                Place of supply
                <select
                  value={state}
                  required={order.needsState}
                  onChange={(e) => setState(e.target.value)}
                  className={`${field} mt-1`}
                >
                  <option value="">Select state</option>
                  {gstStates.map((name) => (
                    <option key={name}>{name}</option>
                  ))}
                </select>
              </label>
              <label className="block text-xs font-medium text-muted">
                Payment due date
                <input
                  type="date"
                  value={dueDate}
                  onChange={(e) => setDueDate(e.target.value)}
                  className={`${field} mt-1`}
                />
              </label>
            </div>
            <button type="submit" disabled={busy} className={primary}>
              {busy && <Loader2 className="w-4 h-4 animate-spin" />} Create draft bill
            </button>
          </form>
        )}

        {open === "advance" && (
          <form
            className="rounded-xl border border-border p-3 space-y-3"
            onSubmit={(e) => {
              e.preventDefault();
              run(
                addOrderAdvance,
                {
                  orderId: order.dbId,
                  amount: Number(advance.amount),
                  method: advance.method,
                  reference: advance.reference.trim() || undefined,
                },
                (payment) => {
                  setAdvance({ amount: "", method: "UPI", reference: "" });
                  return `Advance ${payment.displayId} recorded`;
                },
              );
            }}
          >
            <div className="grid grid-cols-2 gap-2">
              <input
                type="number"
                required
                min="1"
                step="1"
                max={order.amount - order.received}
                placeholder="Amount in ₹"
                aria-label="Advance amount"
                value={advance.amount}
                onChange={(e) => setAdvance({ ...advance, amount: e.target.value })}
                className={field}
              />
              <select
                aria-label="Payment method"
                value={advance.method}
                onChange={(e) => setAdvance({ ...advance, method: e.target.value })}
                className={field}
              >
                {["UPI", "Cash", "Bank Transfer", "Cheque", "Card"].map((option) => (
                  <option key={option}>{option}</option>
                ))}
              </select>
            </div>
            <input
              type="text"
              maxLength={100}
              placeholder="Reference / cheque number (optional)"
              value={advance.reference}
              onChange={(e) => setAdvance({ ...advance, reference: e.target.value })}
              className={field}
            />
            <button type="submit" disabled={busy} className={primary}>
              {busy && <Loader2 className="w-4 h-4 animate-spin" />} Save advance
            </button>
          </form>
        )}
      </div>
    );
  };

  return (
    <Modal isOpen onClose={onClose} title={order ? `Order ${order.id}` : "Order"} size="lg">
      {content()}
    </Modal>
  );
}
