/* eslint-disable @next/next/no-img-element */
"use client";

import { useCallback, useEffect, useState } from "react";
import QRCode from "qrcode";
import {
  CheckCircle2,
  Download,
  ExternalLink,
  Plus,
  Printer,
  QrCode,
  Save,
  Star,
  Trash2,
  TriangleAlert,
} from "lucide-react";
import {
  createReviewQr as createReviewQrAction,
  deleteReviewQr as deleteReviewQrAction,
  getReviewQrSettings as getReviewQrSettingsAction,
  listReviewQrs as listReviewQrsAction,
  saveReviewQrSettings as saveReviewQrSettingsAction,
  updateReviewQr as updateReviewQrAction,
} from "@/app/actions/review-qr";
import { safeActions } from "@/lib/safe-actions";
import { getStoreSettings } from "@/app/actions/settings";
import { useAlertToast } from "@/components/AlertToastProvider";
import ReviewRequests from "./ReviewRequests";

const {
  createReviewQr,
  deleteReviewQr,
  getReviewQrSettings,
  listReviewQrs,
  saveReviewQrSettings,
  updateReviewQr,
} = safeActions({
  createReviewQr: createReviewQrAction,
  deleteReviewQr: deleteReviewQrAction,
  getReviewQrSettings: getReviewQrSettingsAction,
  listReviewQrs: listReviewQrsAction,
  saveReviewQrSettings: saveReviewQrSettingsAction,
  updateReviewQr: updateReviewQrAction,
});

function publicBaseUrl() {
  const configured = (process.env.NEXT_PUBLIC_APP_URL || "").trim().replace(/\/+$/, "");
  if (/^https?:\/\//.test(configured)) return configured;
  return typeof window === "undefined" ? "" : window.location.origin;
}

function isLocalUrl(url) {
  return /\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/.test(url);
}

function reviewUrlFor(code) {
  return `${publicBaseUrl()}/review/${code}`;
}

function splitList(text) {
  return text
    .split(/[\n,]/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}

function useQrDataUrl(url, width = 360) {
  const [dataUrl, setDataUrl] = useState("");
  useEffect(() => {
    let active = true;
    QRCode.toDataURL(url, { width, margin: 2, errorCorrectionLevel: "M", color: { dark: "#111827", light: "#ffffff" } })
      .then((d) => active && setDataUrl(d))
      .catch(() => active && setDataUrl(""));
    return () => {
      active = false;
    };
  }, [url, width]);
  return dataUrl;
}

export default function ReviewsPage() {
  const { notify } = useAlertToast();
  const [settings, setSettings] = useState(null);
  const [form, setForm] = useState(null);
  const [savingSettings, setSavingSettings] = useState(false);
  const [qrs, setQrs] = useState([]);
  const [staff, setStaff] = useState([]);
  const [storeName, setStoreName] = useState("");
  const [loadError, setLoadError] = useState("");
  const [newQr, setNewQr] = useState({ label: "", staffId: "" });
  const [creating, setCreating] = useState(false);

  const load = useCallback(async () => {
    const [s, q, store] = await Promise.all([
      getReviewQrSettings(),
      listReviewQrs(),
      getStoreSettings().catch(() => null),
    ]);
    if (!s.success) return setLoadError(s.error);
    if (!q.success) return setLoadError(q.error);
    setSettings(s.data);
    setForm({
      googleReviewUrl: s.data.googleReviewUrl,
      googlePlaceId: s.data.googlePlaceId,
      reviewContext: s.data.reviewContext,
      reviewProducts: s.data.reviewProducts.join(", "),
      reviewHighlights: s.data.reviewHighlights.join(", "),
    });
    setQrs(q.data.qrs);
    setStaff(q.data.staff);
    setStoreName(store?.data?.storeName || "");
  }, []);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    load().catch(() => setLoadError("Could not load reviews."));
  }, [load]);

  const saveSettings = async (e) => {
    e.preventDefault();
    setSavingSettings(true);
    const res = await saveReviewQrSettings({
      googleReviewUrl: form.googleReviewUrl,
      googlePlaceId: form.googlePlaceId,
      reviewContext: form.reviewContext,
      reviewProducts: splitList(form.reviewProducts),
      reviewHighlights: splitList(form.reviewHighlights),
    });
    setSavingSettings(false);
    if (!res.success) return notify(res.error, { variant: "danger" });
    notify("Review settings saved", { variant: "success" });
    await load();
  };

  const create = async (e) => {
    e.preventDefault();
    setCreating(true);
    const res = await createReviewQr({
      label: newQr.label,
      staffId: newQr.staffId ? Number(newQr.staffId) : null,
    });
    setCreating(false);
    if (!res.success) return notify(res.error, { variant: "danger" });
    setNewQr({ label: "", staffId: "" });
    notify("QR code created", { variant: "success" });
    await load();
  };

  const update = async (id, data) => {
    const res = await updateReviewQr({ id, ...data });
    if (!res.success) return notify(res.error, { variant: "danger" });
    await load();
  };

  const remove = async (qr) => {
    if (!window.confirm(`Delete "${qr.label}"? Printed copies of this QR will stop working.`)) return;
    const res = await deleteReviewQr(qr.id);
    if (!res.success) return notify(res.error, { variant: "danger" });
    notify("QR code deleted", { variant: "success" });
    await load();
  };

  if (loadError) {
    return (
      <div className="glass-card p-6">
        <p className="text-sm text-danger">{loadError}</p>
      </div>
    );
  }
  if (!settings || !form) {
    return <div className="glass-card p-6 text-sm text-muted">Loading reviews…</div>;
  }

  const canEdit = settings.canEdit;
  const totals = qrs.reduce(
    (acc, q) => ({ scans: acc.scans + q.scans, drafts: acc.drafts + q.drafts, clicks: acc.clicks + q.clicks }),
    { scans: 0, drafts: 0, clicks: 0 },
  );
  const base = publicBaseUrl();

  return (
    <div className="space-y-6 animate-[fade-in_0.5s_ease-out] min-w-0">
      <div className="ui-page-header">
        <h1 className="text-xl md:text-2xl font-bold text-foreground flex items-center gap-2">
          <Star className="w-6 h-6 text-accent" />
          Google Review QR
        </h1>
        <p className="text-sm text-muted mt-1">
          Customers pick what they liked, AI puts it into words, one tap copies it and opens your Google review box.
        </p>
      </div>

      {!settings.resolvedReviewUrl && (
        <div className="p-3 rounded-xl text-sm flex items-start gap-2 bg-amber-500/10 text-amber-700">
          <TriangleAlert className="w-4 h-4 mt-0.5 shrink-0" />
          Add your Google review link below. Until then customers can copy the review but the Google box will not open.
        </div>
      )}
      {isLocalUrl(base) && (
        <div className="p-3 rounded-xl text-sm flex items-start gap-2 bg-amber-500/10 text-amber-700">
          <TriangleAlert className="w-4 h-4 mt-0.5 shrink-0" />
          QR codes point to {base}, which phones cannot open. Open the CRM on its public domain (or set
          NEXT_PUBLIC_APP_URL) before printing.
        </div>
      )}

      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
        <Stat label="Scans" value={totals.scans} />
        <Stat label="Drafts written" value={totals.drafts} />
        <Stat label="Sent to Google" value={totals.clicks} accent />
      </div>

      <form onSubmit={saveSettings} className="glass-card p-5 space-y-4">
        <h2 className="text-sm font-semibold text-foreground">Google profile setup</h2>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <label className="block space-y-1">
            <span className="text-xs font-medium text-muted">Google review link (recommended)</span>
            <input
              type="url"
              placeholder="https://g.page/r/XXXXXXXX/review"
              value={form.googleReviewUrl}
              disabled={!canEdit}
              onChange={(e) => setForm({ ...form, googleReviewUrl: e.target.value })}
              className="w-full"
            />
            <span className="text-xs text-muted block">
              Google Business Profile → Read reviews / Ask for reviews → copy the link.
            </span>
          </label>
          <label className="block space-y-1">
            <span className="text-xs font-medium text-muted">or Place ID</span>
            <input
              type="text"
              placeholder="ChIJ..."
              value={form.googlePlaceId}
              disabled={!canEdit}
              onChange={(e) => setForm({ ...form, googlePlaceId: e.target.value })}
              className="w-full"
            />
            <span className="text-xs text-muted block">
              Used only when no review link is set. Find it with Google&apos;s Place ID Finder.
            </span>
          </label>
        </div>
        <label className="block space-y-1">
          <span className="text-xs font-medium text-muted">What your business does (helps the AI)</span>
          <textarea
            rows={2}
            maxLength={400}
            placeholder="Institutional furniture maker in Jaipur: classroom desks, hostel beds, hospital furniture, office workstations."
            value={form.reviewContext}
            disabled={!canEdit}
            onChange={(e) => setForm({ ...form, reviewContext: e.target.value })}
            className="w-full"
          />
        </label>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <label className="block space-y-1">
            <span className="text-xs font-medium text-muted">&quot;What did you buy?&quot; options (comma separated)</span>
            <textarea
              rows={2}
              value={form.reviewProducts}
              disabled={!canEdit}
              onChange={(e) => setForm({ ...form, reviewProducts: e.target.value })}
              className="w-full"
            />
          </label>
          <label className="block space-y-1">
            <span className="text-xs font-medium text-muted">&quot;What did you like?&quot; options (comma separated)</span>
            <textarea
              rows={2}
              value={form.reviewHighlights}
              disabled={!canEdit}
              onChange={(e) => setForm({ ...form, reviewHighlights: e.target.value })}
              className="w-full"
            />
          </label>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          {canEdit && (
            <button
              type="submit"
              disabled={savingSettings}
              className="flex items-center gap-2 px-4 py-2.5 bg-accent hover:bg-accent-hover text-white rounded-xl text-sm font-semibold disabled:opacity-60"
            >
              <Save className="w-4 h-4" />
              {savingSettings ? "Saving…" : "Save"}
            </button>
          )}
          {settings.resolvedReviewUrl && (
            <a
              href={settings.resolvedReviewUrl}
              target="_blank"
              rel="noreferrer"
              className="flex items-center gap-1.5 text-sm text-accent hover:underline"
            >
              <CheckCircle2 className="w-4 h-4" /> Test Google review link <ExternalLink className="w-3.5 h-3.5" />
            </a>
          )}
        </div>
      </form>

      <ReviewRequests canEdit={canEdit} />

      <div className="glass-card p-5 space-y-4">
        <div className="flex items-center justify-between gap-3 flex-wrap">
          <h2 className="text-sm font-semibold text-foreground flex items-center gap-2">
            <QrCode className="w-4 h-4 text-accent" /> QR codes
          </h2>
          <span className="text-xs text-muted">Make one per spot (counter, delivery slip, salesperson) to compare results.</span>
        </div>

        {canEdit && (
          <form onSubmit={create} className="flex flex-col md:flex-row gap-3">
            <input
              type="text"
              placeholder="Name, e.g. Showroom counter"
              value={newQr.label}
              maxLength={60}
              onChange={(e) => setNewQr({ ...newQr, label: e.target.value })}
              className="flex-1"
            />
            <select
              value={newQr.staffId}
              onChange={(e) => setNewQr({ ...newQr, staffId: e.target.value })}
              className="md:w-56"
            >
              <option value="">No salesperson</option>
              {staff.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </select>
            <button
              type="submit"
              disabled={creating || !newQr.label.trim()}
              className="flex items-center justify-center gap-2 px-4 py-2.5 bg-accent hover:bg-accent-hover text-white rounded-xl text-sm font-semibold disabled:opacity-60"
            >
              <Plus className="w-4 h-4" /> {creating ? "Creating…" : "Create QR"}
            </button>
          </form>
        )}

        {qrs.length === 0 ? (
          <p className="text-sm text-muted py-6 text-center">No QR codes yet. Create your first one above.</p>
        ) : (
          <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-3 gap-4">
            {qrs.map((qr) => (
              <QrCard
                key={qr.id}
                qr={qr}
                staff={staff}
                storeName={storeName}
                canEdit={canEdit}
                onUpdate={update}
                onDelete={remove}
              />
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

function Stat({ label, value, accent }) {
  return (
    <div className="glass-card p-4">
      <p className="text-xs text-muted mb-1">{label}</p>
      <p className={`text-2xl font-bold ${accent ? "text-success" : "text-foreground"}`}>{value}</p>
    </div>
  );
}

function QrCard({ qr, staff, storeName, canEdit, onUpdate, onDelete }) {
  const url = reviewUrlFor(qr.code);
  const dataUrl = useQrDataUrl(url, 600);
  const conversion = qr.scans ? Math.round((qr.clicks / qr.scans) * 100) : 0;

  const download = () => {
    if (!dataUrl) return;
    const a = document.createElement("a");
    a.download = `review-qr-${qr.label.replace(/[^a-z0-9]+/gi, "-").toLowerCase()}.png`;
    a.href = dataUrl;
    a.click();
  };

  const print = () => {
    if (!dataUrl) return;
    const win = window.open("", "_blank");
    if (!win) return;
    const name = escapeHtml(storeName || "us");
    win.document.write(`<!doctype html><html><head><title>Review us on Google</title>
<style>
  @page{size:A5;margin:12mm}
  body{margin:0;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;display:flex;justify-content:center;align-items:center;min-height:100vh;color:#111827}
  .card{width:340px;border:2px solid #e5e7eb;border-radius:24px;padding:28px 24px;text-align:center}
  .g{font-size:30px;font-weight:800;letter-spacing:-.5px}
  .g span:nth-child(1){color:#4285F4}.g span:nth-child(2){color:#EA4335}.g span:nth-child(3){color:#FBBC05}
  .g span:nth-child(4){color:#4285F4}.g span:nth-child(5){color:#34A853}.g span:nth-child(6){color:#EA4335}
  h1{font-size:22px;margin:6px 0 2px} p{margin:4px 0;color:#4b5563;font-size:14px}
  img{width:240px;height:240px;margin:14px auto 8px;display:block}
  ol{text-align:left;font-size:13px;color:#374151;padding-left:20px;margin:10px 0 0;line-height:1.7}
</style></head><body><div class="card">
  <div class="g"><span>G</span><span>o</span><span>o</span><span>g</span><span>l</span><span>e</span></div>
  <h1>Loved ${name}?</h1>
  <p>Scan and tell us what you liked. We help you write it!</p>
  <img src="${dataUrl}" alt="QR code" />
  <ol><li>Scan and pick what you liked</li><li>Tap “Copy &amp; post on Google”</li><li>Paste, choose stars, tap Post</li></ol>
</div><script>window.onload=function(){setTimeout(function(){window.print()},300)}</script></body></html>`);
    win.document.close();
  };

  return (
    <div className={`rounded-2xl border border-border p-4 space-y-3 ${qr.active ? "" : "opacity-60"}`}>
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <p className="font-semibold text-foreground truncate">{qr.label}</p>
          <p className="text-xs text-muted truncate">{qr.staffName ? `Salesperson: ${qr.staffName}` : "No salesperson"}</p>
        </div>
        <span className={`badge ${qr.active ? "bg-success-light text-success" : "bg-surface-hover text-muted"}`}>
          {qr.active ? "Active" : "Paused"}
        </span>
      </div>
      <div className="bg-white rounded-xl p-2 flex justify-center">
        {dataUrl ? <img src={dataUrl} alt={`QR for ${qr.label}`} className="w-40 h-40" /> : <div className="w-40 h-40" />}
      </div>
      <a href={url} target="_blank" rel="noreferrer" className="text-xs text-accent break-all hover:underline block">
        {url}
      </a>
      <div className="grid grid-cols-4 gap-2 text-center">
        <Mini label="Scans" value={qr.scans} />
        <Mini label="Drafts" value={qr.drafts} />
        <Mini label="Google" value={qr.clicks} />
        <Mini label="Conv." value={`${conversion}%`} />
      </div>
      {canEdit && (
        <select
          value={qr.staffId ?? ""}
          onChange={(e) => onUpdate(qr.id, { staffId: e.target.value ? Number(e.target.value) : null })}
          className="w-full text-sm"
        >
          <option value="">No salesperson</option>
          {staff.map((s) => (
            <option key={s.id} value={s.id}>
              {s.name}
            </option>
          ))}
        </select>
      )}
      <div className="flex flex-wrap gap-2">
        <button type="button" onClick={download} className="flex items-center gap-1.5 px-3 py-2 rounded-lg bg-surface-hover text-sm">
          <Download className="w-4 h-4" /> PNG
        </button>
        <button type="button" onClick={print} className="flex items-center gap-1.5 px-3 py-2 rounded-lg bg-surface-hover text-sm">
          <Printer className="w-4 h-4" /> Print standee
        </button>
        {canEdit && (
          <>
            <button
              type="button"
              onClick={() => onUpdate(qr.id, { active: !qr.active })}
              className="px-3 py-2 rounded-lg bg-surface-hover text-sm"
            >
              {qr.active ? "Pause" : "Activate"}
            </button>
            <button
              type="button"
              onClick={() => onDelete(qr)}
              className="flex items-center gap-1.5 px-3 py-2 rounded-lg text-sm text-danger hover:bg-red-500/10"
              aria-label={`Delete ${qr.label}`}
            >
              <Trash2 className="w-4 h-4" />
            </button>
          </>
        )}
      </div>
    </div>
  );
}

function Mini({ label, value }) {
  return (
    <div className="rounded-lg bg-surface-hover/60 py-1.5">
      <p className="text-sm font-semibold text-foreground">{value}</p>
      <p className="text-[10px] uppercase tracking-wide text-muted">{label}</p>
    </div>
  );
}
