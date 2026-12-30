"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { CalendarClock, Check, ExternalLink, Gavel, Loader2, RefreshCw, Settings2, Sparkles, Star, X } from "lucide-react";
import {
  getTenders as getTendersAction,
  saveTenderRadar as saveTenderRadarAction,
  setTenderStatus as setTenderStatusAction,
  startTenderSync as startTenderSyncAction,
  summarizeTender as summarizeTenderAction,
} from "@/app/actions/tenders";
import { safeActions } from "@/lib/safe-actions";
import { KEY_FACTS, SUMMARY_FACTS } from "@/lib/tenders/summary-facts";
import { useAlertToast } from "@/components/AlertToastProvider";

const {
  getTenders,
  saveTenderRadar,
  setTenderStatus,
  startTenderSync,
  summarizeTender,
} = safeActions({
  getTenders: getTendersAction,
  saveTenderRadar: saveTenderRadarAction,
  setTenderStatus: setTenderStatusAction,
  startTenderSync: startTenderSyncAction,
  summarizeTender: summarizeTenderAction,
});

const TABS = [
  ["OPEN", "Open"],
  ["INTERESTED", "Interested"],
  ["APPLIED", "Applied"],
  ["IGNORED", "Not for us"],
];
const DAY = 86_400_000;

function closing(iso, now) {
  const left = new Date(iso).getTime() - now;
  const date = new Date(iso).toLocaleString("en-IN", {
    day: "numeric",
    month: "short",
    hour: "numeric",
    minute: "2-digit",
    timeZone: "Asia/Kolkata",
  });
  if (left <= 0) return { text: `Closed ${date}`, tone: "text-muted" };
  const days = Math.floor(left / DAY);
  const when = days === 0 ? "Closes within 24 hours" : `${days} ${days === 1 ? "day" : "days"} left`;
  return { text: `${when} (${date})`, tone: days < 3 ? "text-danger" : days < 7 ? "text-warning" : "text-foreground" };
}

/** "Chair (V5),Chair (V5),Sofa" → "Chair × 2, Sofa" */
function itemList(title) {
  const counts = new Map();
  for (const raw of title.split(",")) {
    const item = raw.replace(/\s*\(V\d+\)/g, "").trim();
    if (item) counts.set(item, (counts.get(item) || 0) + 1);
  }
  const text = [...counts].map(([item, n]) => (n > 1 ? `${item} × ${n}` : item)).join(", ");
  return text.length > 260 ? `${text.slice(0, 260)}…` : text;
}

/** The three facts that decide most bids, for scanning the list. */
function keyLine(summary) {
  return SUMMARY_FACTS.filter(([key]) => KEY_FACTS.includes(key) && summary[key])
    .map(([key, label]) => `${label.split(" (")[0].replace(" needed", "")}: ${summary[key]}`)
    .join(" · ");
}

function SummaryList({ title, items }) {
  if (!items.length) return null;
  return (
    <div>
      <p className="text-xs font-medium text-muted">{title}</p>
      <ul className="list-disc pl-4 text-foreground">
        {items.map((item, i) => (
          <li key={i} className="break-words">{item}</li>
        ))}
      </ul>
    </div>
  );
}

function BidSummary({ summary, busy, onReadAgain }) {
  return (
    <div className="rounded-xl border border-border bg-surface-hover p-3 space-y-3 text-sm">
      {summary.overview && <p className="text-foreground break-words">{summary.overview}</p>}
      <dl className="grid sm:grid-cols-2 gap-x-4 gap-y-2">
        {SUMMARY_FACTS.filter(([key]) => summary[key] || KEY_FACTS.includes(key)).map(([key, label]) => (
          <div key={key} className="min-w-0">
            <dt className="text-xs text-muted">{label}</dt>
            <dd className="text-foreground break-words">{summary[key] || "Not mentioned"}</dd>
          </div>
        ))}
      </dl>
      <SummaryList title="Watch out for" items={summary.conditions} />
      <SummaryList title="Documents to upload" items={summary.documents} />
      <p className="text-xs text-muted">
        Read by AI from the bid PDF, not from the buyer&apos;s extra attachments. Check the PDF before you apply.{" "}
        <button type="button" onClick={onReadAgain} disabled={busy} className="text-accent hover:underline disabled:opacity-60">
          {busy ? "Reading…" : "Read again"}
        </button>
      </p>
    </div>
  );
}

export default function TendersPage() {
  const { notify } = useAlertToast();
  const [filters, setFilters] = useState({ status: "OPEN", sort: "best", q: "", page: 1 });
  const [data, setData] = useState(null);
  const [now, setNow] = useState(0);
  const [error, setError] = useState("");
  const [showSettings, setShowSettings] = useState(false);
  const [keywords, setKeywords] = useState("");
  const [busy, setBusy] = useState(false);
  const [openSummaries, setOpenSummaries] = useState({});
  const [readingBids, setReadingBids] = useState({});

  const latestLoad = useRef(0);
  const load = useCallback(async () => {
    const id = ++latestLoad.current;
    const res = await getTenders(filters);
    if (id !== latestLoad.current) return;
    if (!res.success) return setError(res.error);
    setError("");
    const lastPage = Math.max(1, Math.ceil(res.data.total / res.data.pageSize));
    // The last bid of the last page was moved away: step back instead of showing nothing.
    if (filters.page > lastPage) return setFilters((f) => ({ ...f, page: lastPage }));
    setNow(Date.now());
    setData(res.data);
  }, [filters]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    load();
  }, [load]);

  const running = Boolean(data?.radar.running);
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(load, 5000);
    return () => clearInterval(timer);
  }, [running, load]);

  const patch = (p) => setFilters((f) => ({ ...f, page: 1, ...p }));

  const sync = async () => {
    setBusy(true);
    const res = await startTenderSync();
    setBusy(false);
    if (!res.success) return notify(res.error, { variant: "danger" });
    // The server marks the run a moment after replying; show it straight away.
    setData((d) => (d ? { ...d, radar: { ...d.radar, running: true, lastError: null } } : d));
  };

  const saveRadar = async (input, message) => {
    setBusy(true);
    const res = await saveTenderRadar(input);
    setBusy(false);
    if (!res.success) return notify(res.error, { variant: "danger" });
    notify(message, { variant: "success" });
    await load();
  };

  const mark = async (row, status) => {
    const res = await setTenderStatus(row.id, status);
    if (!res.success) return notify(res.error, { variant: "danger" });
    await load();
  };

  const readSummary = async (row, again = false) => {
    setReadingBids((s) => ({ ...s, [row.id]: true }));
    const res = await summarizeTender(row.id, again);
    setReadingBids((s) => ({ ...s, [row.id]: false }));
    if (!res.success) return notify(res.error, { variant: "danger" });
    setData((d) => d && { ...d, rows: d.rows.map((r) => (r.id === row.id ? { ...r, summary: res.data } : r)) });
    setOpenSummaries((s) => ({ ...s, [row.id]: true }));
  };

  if (!data) {
    return (
      <div className="glass-card p-6 text-sm text-muted flex items-center gap-3">
        {error || "Loading tenders…"}
        {error && (
          <button type="button" onClick={load} className="text-accent hover:underline">
            Try again
          </button>
        )}
      </div>
    );
  }

  const { radar, rows, total, pageSize, counts } = data;
  const pages = Math.max(1, Math.ceil(total / pageSize));
  const never = !radar.lastSuccessAt && !radar.running && filters.status === "OPEN" && !filters.q;

  return (
    <div className="space-y-6 animate-[fade-in_0.5s_ease-out] min-w-0">
      <div className="ui-page-header flex items-start justify-between gap-4 flex-wrap">
        <div>
          <h1 className="text-xl md:text-2xl font-bold text-foreground flex items-center gap-2">
            <Gavel className="w-6 h-6 text-accent" /> Tender Radar
          </h1>
          <p className="text-sm text-muted mt-1">
            Open furniture bids from GeM, the government marketplace where schools, hospitals and offices buy.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => {
              setKeywords(radar.keywords.join(", "));
              setShowSettings((v) => !v);
            }}
            className="flex items-center gap-2 px-3 py-2.5 rounded-xl bg-surface-hover text-sm"
          >
            <Settings2 className="w-4 h-4" /> Search words
          </button>
          <button
            type="button"
            onClick={sync}
            disabled={busy || radar.running}
            className="flex items-center gap-2 px-4 py-2.5 bg-accent hover:bg-accent-hover text-white rounded-xl text-sm font-semibold disabled:opacity-60"
          >
            <RefreshCw className={`w-4 h-4 ${radar.running ? "animate-spin" : ""}`} />
            {radar.running ? "Checking GeM…" : "Check GeM now"}
          </button>
        </div>
      </div>

      <div className="glass-card p-4 flex flex-wrap items-center justify-between gap-3">
        <label className="flex items-center gap-2 text-sm text-foreground">
          <input
            type="checkbox"
            checked={radar.enabled}
            disabled={busy}
            onChange={(e) =>
              saveRadar({ enabled: e.target.checked }, e.target.checked ? "GeM will be checked twice a day" : "Automatic checks are off")
            }
          />
          Check twice a day and alert managers about new furniture bids
        </label>
        <span className="text-xs text-muted">
          {radar.running
            ? "This can take a few minutes: GeM is slow."
            : radar.lastSuccessAt
              ? `Last full check: ${new Date(radar.lastSuccessAt).toLocaleString("en-IN", { dateStyle: "medium", timeStyle: "short" })}`
              : "Not fully checked yet"}
        </span>
        {radar.lastError && (
          <p className={`w-full text-sm ${radar.lastError.startsWith("Only the newest") ? "text-muted" : "text-danger"}`}>{radar.lastError}</p>
        )}
        {error && <p className="w-full text-sm text-danger">{error}</p>}
      </div>

      {showSettings && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            saveRadar({ keywords: keywords.split(",") }, "Saved. Press Check GeM now to use the new words.").then(() => setShowSettings(false));
          }}
          className="glass-card p-4 space-y-3"
        >
          <label className="block space-y-1">
            <span className="text-xs font-medium text-muted">Single words to look for on GeM (up to 8, comma separated)</span>
            <input value={keywords} onChange={(e) => setKeywords(e.target.value)} className="w-full" />
          </label>
          <p className="text-xs text-muted">Bids that only mention furniture in passing, such as tent hire or repair contracts, are left out.</p>
          <button type="submit" disabled={busy} className="px-4 py-2 bg-accent text-white rounded-xl text-sm font-semibold disabled:opacity-60">
            Save
          </button>
        </form>
      )}

      <div className="flex flex-wrap items-center gap-2">
        {TABS.map(([key, label]) => (
          <button
            key={key}
            type="button"
            onClick={() => patch({ status: key })}
            className={`px-3.5 py-2 rounded-xl text-sm font-medium border ${
              filters.status === key ? "border-accent bg-accent-light text-accent" : "border-border text-muted hover:text-foreground"
            }`}
          >
            {label}
            {key !== "OPEN" && counts[key] > 0 ? ` (${counts[key]})` : ""}
          </button>
        ))}
        <input
          key={filters.q}
          type="text"
          defaultValue={filters.q}
          placeholder="Search item, department, bid number"
          onKeyDown={(e) => e.key === "Enter" && patch({ q: e.currentTarget.value })}
          onBlur={(e) => e.currentTarget.value !== filters.q && patch({ q: e.currentTarget.value })}
          className="flex-1 min-w-[200px]"
        />
        <select value={filters.sort} onChange={(e) => patch({ sort: e.target.value })} aria-label="Sort">
          <option value="best">Best match</option>
          <option value="closing">Closing soon</option>
          <option value="newest">Newest</option>
        </select>
      </div>

      <div className="space-y-3">
        {rows.map((r) => {
          const c = closing(r.endDate, now);
          const buyer = [r.department, r.ministry].filter(Boolean).join(", ");
          return (
            <article key={r.id} className="glass-card p-4 space-y-2">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-medium text-foreground break-words">
                    {itemList(r.title)}
                  </p>
                  <p className="text-xs text-muted mt-1">
                    {buyer || "Buyer not shown in the list"}
                    {r.quantity ? ` · Quantity ${r.quantity.toLocaleString("en-IN")}` : ""}
                    {r.highValue ? " · High value bid" : ""}
                  </p>
                </div>
                {r.status === "NEW" && <span className="badge bg-blue-500/10 text-blue-600">new</span>}
                {r.status === "INTERESTED" && filters.status === "OPEN" && (
                  <span className="badge bg-success-light text-success">interested</span>
                )}
              </div>
              {r.summary && openSummaries[r.id] ? (
                <BidSummary summary={r.summary} busy={readingBids[r.id]} onReadAgain={() => readSummary(r, true)} />
              ) : (
                r.summary && <p className="text-xs text-foreground break-words">{keyLine(r.summary)}</p>
              )}
              <div className="flex flex-wrap items-center justify-between gap-3">
                <span className={`text-xs flex items-center gap-1.5 ${c.tone}`}>
                  <CalendarClock className="w-3.5 h-3.5" /> {c.text}
                </span>
                <div className="flex flex-wrap items-center gap-2 text-sm">
                  <a href={r.url} target="_blank" rel="noreferrer" className="flex items-center gap-1 text-accent hover:underline mr-1">
                    {r.bidNumber} <ExternalLink className="w-3.5 h-3.5" />
                  </a>
                  {r.summary ? (
                    <button type="button" onClick={() => setOpenSummaries((s) => ({ ...s, [r.id]: !s[r.id] }))} aria-expanded={Boolean(openSummaries[r.id])} className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-accent-light text-accent">
                      <Sparkles className="w-4 h-4" /> {openSummaries[r.id] ? "Hide summary" : "Show summary"}
                    </button>
                  ) : (
                    r.hasDocument && (
                      <button type="button" onClick={() => readSummary(r)} disabled={readingBids[r.id]} className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-accent-light text-accent disabled:opacity-60">
                        {readingBids[r.id] ? <Loader2 className="w-4 h-4 animate-spin" /> : <Sparkles className="w-4 h-4" />}
                        {readingBids[r.id] ? "Reading the PDF…" : "AI summary"}
                      </button>
                    )
                  )}
                  {r.status !== "INTERESTED" && r.status !== "APPLIED" && (
                    <button type="button" onClick={() => mark(r, "INTERESTED")} className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-surface-hover">
                      <Star className="w-4 h-4" /> Interested
                    </button>
                  )}
                  {r.status === "INTERESTED" && (
                    <button type="button" onClick={() => mark(r, "APPLIED")} className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-surface-hover">
                      <Check className="w-4 h-4" /> We applied
                    </button>
                  )}
                  {r.status === "NEW" ? (
                    <button type="button" onClick={() => mark(r, "IGNORED")} className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-surface-hover">
                      <X className="w-4 h-4" /> Not for us
                    </button>
                  ) : (
                    <button type="button" onClick={() => mark(r, "NEW")} className="px-3 py-1.5 rounded-lg text-muted hover:text-foreground">
                      Undo
                    </button>
                  )}
                </div>
              </div>
            </article>
          );
        })}
        {rows.length === 0 && (
          <div className="glass-card p-8 text-center text-sm text-muted">
            {radar.running ? (
              <span className="inline-flex items-center gap-2">
                <Loader2 className="w-4 h-4 animate-spin" /> Reading open bids from GeM…
              </span>
            ) : never ? (
              "Press Check GeM now to load the furniture bids that are open today."
            ) : (
              "No bids here."
            )}
          </div>
        )}
      </div>

      {total > pageSize && (
        <div className="flex items-center justify-between text-sm">
          <span className="text-muted">
            {total} bids · page {filters.page} of {pages}
          </span>
          <div className="flex gap-2">
            <button type="button" disabled={filters.page <= 1} onClick={() => patch({ page: filters.page - 1 })} className="px-3 py-1.5 rounded-lg bg-surface-hover disabled:opacity-40">
              Prev
            </button>
            <button type="button" disabled={filters.page >= pages} onClick={() => patch({ page: filters.page + 1 })} className="px-3 py-1.5 rounded-lg bg-surface-hover disabled:opacity-40">
              Next
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
