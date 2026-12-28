"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { CheckCircle2, Loader2 } from "lucide-react";
import Modal from "@/components/Modal";
import { convertQuotationToOrder as convertAction } from "@/app/actions/orders";
import { getGodowns as getGodownsAction } from "@/app/actions/godowns";
import { safeActions } from "@/lib/safe-actions";

const { convertQuotationToOrder, getGodowns } = safeActions({
  convertQuotationToOrder: convertAction,
  getGodowns: getGodownsAction,
});

const money = (value) => `₹${Number(value || 0).toLocaleString("en-IN")}`;
const field =
  "w-full px-3 py-2.5 bg-surface border border-border rounded-xl text-sm focus:outline-none focus:border-accent/50";

/**
 * The customer accepted the quotation: turn it into a sales order.
 * Mounted only while open, so the form starts fresh for every quotation.
 */
export default function ConvertToOrderDialog({ quotation, onClose, onConverted }) {
  const [expectedDate, setExpectedDate] = useState("");
  const [godownId, setGodownId] = useState("");
  const [godowns, setGodowns] = useState([]);
  const [advance, setAdvance] = useState("");
  const [method, setMethod] = useState("UPI");
  const [reference, setReference] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [created, setCreated] = useState(null);

  useEffect(() => {
    getGodowns().then((res) => {
      if (res.success) setGodowns(res.data);
    });
  }, []);

  const submit = async (event) => {
    event.preventDefault();
    setError("");
    setSaving(true);
    const amount = Number(advance);
    const res = await convertQuotationToOrder({
      quotationId: quotation.dbId,
      expectedDate: expectedDate || undefined,
      godownId: godownId ? Number(godownId) : undefined,
      advance: advance
        ? { amount, method, reference: reference.trim() || undefined }
        : undefined,
    });
    setSaving(false);
    if (!res.success) return setError(res.error);
    setCreated(res.data);
    onConverted();
  };

  const charges = [
    ["Discount", -quotation.discountAmount],
    ["Installation", quotation.installationCharge],
    ["Freight", quotation.freightCharge],
    ["Loading / unloading", quotation.loadingCharge],
    [`GST ${quotation.gstPercent}%`, quotation.gstAmount],
  ].filter(([, value]) => value);

  return (
    <Modal isOpen onClose={saving ? () => {} : onClose} title="Create Sales Order">
      {created ? (
        <div className="text-center space-y-4 py-2">
          <CheckCircle2 className="w-10 h-10 mx-auto text-emerald-600" />
          <p className="text-sm text-foreground">
            Order <span className="font-mono font-semibold">{created.displayId}</span> is created
            from {quotation.id}.
          </p>
          <div className="flex gap-2">
            <button
              type="button"
              onClick={onClose}
              className="flex-1 py-2.5 rounded-xl border border-border text-sm text-muted hover:text-foreground"
            >
              Done
            </button>
            <Link
              href={`/orders?order=${created.displayId}`}
              className="flex-1 py-2.5 rounded-xl bg-accent text-white text-sm font-medium hover:bg-accent-hover"
            >
              Open order
            </Link>
          </div>
        </div>
      ) : (
        <form onSubmit={submit} className="space-y-4">
          <div className="rounded-xl border border-border p-3 text-sm space-y-1">
            <p className="font-medium text-foreground">
              {quotation.customer} <span className="text-muted">· {quotation.id}</span>
            </p>
            {quotation.items.map((item, index) => (
              <div key={index} className="flex justify-between gap-3 text-xs text-muted">
                <span className="min-w-0 truncate">
                  {item.name} × {item.quantity}
                </span>
                <span>{money(item.rate * item.quantity)}</span>
              </div>
            ))}
            {charges.map(([label, value]) => (
              <div key={label} className="flex justify-between gap-3 text-xs text-muted">
                <span>{label}</span>
                <span>{value < 0 ? `-${money(-value)}` : money(value)}</span>
              </div>
            ))}
            <div className="flex justify-between font-semibold text-foreground border-t border-border pt-2">
              <span>Order total</span>
              <span>{money(quotation.grandTotal)}</span>
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <label className="block text-xs font-medium text-muted">
              Expected delivery date
              <input
                type="date"
                value={expectedDate}
                onChange={(e) => setExpectedDate(e.target.value)}
                className={`${field} mt-1.5 text-foreground`}
              />
            </label>
            {godowns.length > 0 && (
              <label className="block text-xs font-medium text-muted">
                Dispatch from
                <select
                  value={godownId}
                  onChange={(e) => setGodownId(e.target.value)}
                  className={`${field} mt-1.5 text-foreground`}
                >
                  <option value="">Decide at delivery</option>
                  {godowns.map((godown) => (
                    <option key={godown.id} value={godown.id}>
                      {godown.name}
                    </option>
                  ))}
                </select>
              </label>
            )}
          </div>

          <div className="space-y-2">
            <p className="text-xs font-medium text-muted">Advance received (optional)</p>
            <div className="grid grid-cols-2 gap-2">
              <input
                type="number"
                min="1"
                step="1"
                max={quotation.grandTotal}
                placeholder="Amount in ₹"
                value={advance}
                onChange={(e) => setAdvance(e.target.value)}
                className={field}
              />
              <select value={method} onChange={(e) => setMethod(e.target.value)} className={field}>
                {["UPI", "Cash", "Bank Transfer", "Cheque", "Card"].map((option) => (
                  <option key={option}>{option}</option>
                ))}
              </select>
            </div>
            {advance && (
              <input
                type="text"
                placeholder="Reference / cheque number"
                maxLength={100}
                value={reference}
                onChange={(e) => setReference(e.target.value)}
                className={field}
              />
            )}
          </div>

          <p className="text-xs text-muted">
            Stock is not touched now. It goes out once, when the order is marked Delivered. After
            this the quotation is locked.
          </p>

          {error && (
            <p role="alert" className="text-sm text-red-600">
              {error}
            </p>
          )}

          <button
            type="submit"
            disabled={saving}
            className="w-full py-3 rounded-xl bg-accent text-white text-sm font-semibold hover:bg-accent-hover disabled:opacity-50 flex items-center justify-center gap-2"
          >
            {saving && <Loader2 className="w-4 h-4 animate-spin" />}
            Create order
          </button>
        </form>
      )}
    </Modal>
  );
}
