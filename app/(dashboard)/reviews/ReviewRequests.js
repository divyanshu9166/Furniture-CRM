"use client";

import { useCallback, useEffect, useState } from "react";
import { Copy, RotateCw, Send } from "lucide-react";
import {
  getReviewRequests as getReviewRequestsAction,
  resendReviewRequest as resendReviewRequestAction,
  saveReviewRequestSettings as saveReviewRequestSettingsAction,
} from "@/app/actions/review-qr";
import { safeActions } from "@/lib/safe-actions";
import { useAlertToast } from "@/components/AlertToastProvider";

const {
  getReviewRequests,
  resendReviewRequest,
  saveReviewRequestSettings,
} = safeActions({
  getReviewRequests: getReviewRequestsAction,
  resendReviewRequest: resendReviewRequestAction,
  saveReviewRequestSettings: saveReviewRequestSettingsAction,
});

const DELAYS = [
  [3, "3 hours after delivery"],
  [24, "1 day after delivery"],
  [72, "3 days after delivery"],
  [168, "1 week after delivery"],
];

function statusOf(r) {
  if (r.status === "SENT") {
    if (r.clicked) return ["Went to Google", "bg-success-light text-success"];
    if (r.opened) return ["Opened", "bg-blue-500/10 text-blue-600"];
    return ["Sent", "bg-surface-hover text-foreground"];
  }
  if (r.status === "SENDING") return ["Sending", "bg-surface-hover text-muted"];
  if (r.status === "SKIPPED") return ["Not sent", "bg-surface-hover text-muted"];
  return ["Failed", "bg-red-500/10 text-red-600"];
}

export default function ReviewRequests({ canEdit }) {
  const { notify } = useAlertToast();
  const [data, setData] = useState(null);
  const [form, setForm] = useState(null);
  const [busy, setBusy] = useState(false);
  const [loadError, setLoadError] = useState("");

  const load = useCallback(async () => {
    const res = await getReviewRequests();
    if (!res.success) return setLoadError(res.error);
    setLoadError("");
    setData(res.data);
    setForm({ enabled: res.data.enabled, template: res.data.template, delayHours: res.data.delayHours });
  }, []);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    load();
  }, [load]);

  if (!data || !form) {
    return loadError ? <div className="glass-card p-5 text-sm text-danger">{loadError}</div> : null;
  }

  const save = async (e) => {
    e.preventDefault();
    setBusy(true);
    const res = await saveReviewRequestSettings(form);
    setBusy(false);
    if (!res.success) return notify(res.error, { variant: "danger" });
    notify(form.enabled ? "On. Deliveries from now on will get a review request." : "Saved", { variant: "success" });
    await load();
  };

  const resend = async (row) => {
    if (!window.confirm(`Send ${row.customerName} the review request on WhatsApp now?`)) return;
    setBusy(true);
    const res = await resendReviewRequest(row.id);
    setBusy(false);
    if (!res.success) notify(res.error, { variant: "danger" });
    else if (res.data.status === "SENT") notify("Sent", { variant: "success" });
    else notify(res.data.error || "Not sent", { variant: "warning" });
    await load();
  };

  const chosen = data.templates.find((t) => `${t.name}|${t.language}` === form.template);

  return (
    <div className="glass-card p-5 space-y-4">
      <div>
        <h2 className="text-sm font-semibold text-foreground flex items-center gap-2">
          <Send className="w-4 h-4 text-accent" /> Ask on WhatsApp after delivery
        </h2>
        <p className="text-xs text-muted mt-1">
          When an order is marked delivered, the customer gets a personal review link for what they bought. Sent between 10 am and 7 pm,
          at most once a month per customer.
        </p>
      </div>

      {data.templates.length === 0 && (
        <div className="p-3 rounded-xl text-sm bg-amber-500/10 text-amber-700 space-y-2">
          <p>
            First create this message in WhatsApp Marketing → Templates (category Marketing) and wait for Meta to approve it. {"{{1}}"}{" "}
            is the customer&apos;s name and {"{{2}}"} is the review link.
          </p>
          <div className="flex items-start gap-2">
            <code className="flex-1 whitespace-pre-wrap break-words text-xs">{data.suggestedTemplate}</code>
            <button
              type="button"
              aria-label="Copy template text"
              onClick={() =>
                navigator.clipboard
                  .writeText(data.suggestedTemplate)
                  .then(() => notify("Copied", { variant: "success" }))
                  .catch(() => notify("Could not copy", { variant: "danger" }))
              }
              className="p-2 rounded-lg hover:bg-amber-500/10"
            >
              <Copy className="w-4 h-4" />
            </button>
          </div>
        </div>
      )}
      {!data.linkReady && (
        <p className="p-3 rounded-xl text-sm bg-amber-500/10 text-amber-700">
          The review link needs a public https address (NEXT_PUBLIC_APP_URL). It will work once the CRM runs on its domain.
        </p>
      )}

      {data.lastError && (
        <p className="p-3 rounded-xl text-sm bg-red-500/10 text-red-600">
          Requests are waiting because of a problem with the setup: {data.lastError} They go out by themselves once it is fixed.
        </p>
      )}

      {canEdit && (
        <form onSubmit={save} className="grid grid-cols-1 md:grid-cols-[1.4fr_1fr_auto_auto] gap-3 items-end">
          <label className="block space-y-1">
            <span className="text-xs font-medium text-muted">Approved template</span>
            <select value={form.template} onChange={(e) => setForm({ ...form, template: e.target.value })} className="w-full">
              <option value="">Choose a template</option>
              {data.templates.map((t) => (
                <option key={`${t.name}|${t.language}`} value={`${t.name}|${t.language}`}>
                  {t.name} ({t.language})
                </option>
              ))}
            </select>
          </label>
          <label className="block space-y-1">
            <span className="text-xs font-medium text-muted">When</span>
            <select value={form.delayHours} onChange={(e) => setForm({ ...form, delayHours: Number(e.target.value) })} className="w-full">
              {DELAYS.map(([h, label]) => (
                <option key={h} value={h}>
                  {label}
                </option>
              ))}
            </select>
          </label>
          <label className="flex items-center gap-2 text-sm text-foreground py-2.5">
            <input type="checkbox" checked={form.enabled} onChange={(e) => setForm({ ...form, enabled: e.target.checked })} /> On
          </label>
          <button type="submit" disabled={busy} className="px-4 py-2.5 bg-accent hover:bg-accent-hover text-white rounded-xl text-sm font-semibold disabled:opacity-60">
            Save
          </button>
        </form>
      )}
      {chosen && <p className="text-xs text-muted whitespace-pre-wrap">{chosen.bodyText}</p>}

      {data.rows.length > 0 && (
        <>
          <p className="text-sm text-muted">
            {data.counts.sent} sent · {data.counts.opened} opened · {data.counts.clicked} went to Google
          </p>
          <div className="ui-table-scroll overflow-x-auto">
            <table className="crm-table">
              <thead>
                <tr>
                  <th>Customer</th>
                  <th>Bought</th>
                  <th>Status</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>
                {data.rows.map((r) => {
                  const [label, tone] = statusOf(r);
                  return (
                    <tr key={r.id}>
                      <td className="text-foreground">{r.customerName}</td>
                      <td>{r.itemName}</td>
                      <td>
                        <span className={`badge ${tone}`}>{label}</span>
                        {r.error && <p className="text-xs text-muted max-w-xs mt-1">{r.error}</p>}
                      </td>
                      <td className="text-right">
                        {canEdit && r.status === "FAILED" && (
                          <button type="button" disabled={busy} onClick={() => resend(r)} className="inline-flex items-center gap-1 text-xs text-accent hover:underline">
                            <RotateCw className="w-3.5 h-3.5" /> Send now
                          </button>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </>
      )}
    </div>
  );
}
