"use client";

import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "next/navigation";
import * as XLSX from "xlsx";
import {
  Ban,
  Bot,
  Building2,
  CalendarSync,
  CheckCircle2,
  Download,
  ExternalLink,
  Globe,
  Hospital,
  Loader2,
  Mail,
  MapPin,
  MessageCircle,
  Phone,
  Radar,
  School,
  Search,
  Sparkles,
  Star,
  ThumbsDown,
  ThumbsUp,
  UserPlus,
  X,
  GraduationCap,
} from "lucide-react";
import {
  addProspectWatches as addProspectWatchesAction,
  cancelProspectSearch as cancelProspectSearchAction,
  convertProspects as convertProspectsAction,
  exportProspects as exportProspectsAction,
  getProspectSearches as getProspectSearchesAction,
  getProspectStaff as getProspectStaffAction,
  getProspects as getProspectsAction,
  setProspectStatus as setProspectStatusAction,
  startProspectSearch as startProspectSearchAction,
} from "@/app/actions/prospects";
import { safeActions } from "@/lib/safe-actions";
import { initiateAICall as initiateAICallAction } from "@/app/actions/calls";
import { useAlertToast } from "@/components/AlertToastProvider";
import PitchDialog from "./PitchDialog";
import WatchPanel from "./WatchPanel";

const {
  addProspectWatches,
  cancelProspectSearch,
  convertProspects,
  exportProspects,
  getProspectSearches,
  getProspectStaff,
  getProspects,
  setProspectStatus,
  startProspectSearch,
  initiateAICall,
} = safeActions({
  initiateAICall: initiateAICallAction,
  addProspectWatches: addProspectWatchesAction,
  cancelProspectSearch: cancelProspectSearchAction,
  convertProspects: convertProspectsAction,
  exportProspects: exportProspectsAction,
  getProspectSearches: getProspectSearchesAction,
  getProspectStaff: getProspectStaffAction,
  getProspects: getProspectsAction,
  setProspectStatus: setProspectStatusAction,
  startProspectSearch: startProspectSearchAction,
});

const CATEGORIES = [
  { key: "SCHOOL", label: "Schools", icon: School, hint: "e.g. CBSE school, international school" },
  { key: "COLLEGE", label: "Colleges", icon: GraduationCap, hint: "e.g. engineering college, university" },
  { key: "HOSPITAL", label: "Hospitals", icon: Hospital, hint: "e.g. multispeciality hospital" },
  { key: "CUSTOM", label: "Custom", icon: Building2, hint: "e.g. coaching institute, hostel, nursing college" },
];
const CATEGORY_LABEL = { SCHOOL: "School", COLLEGE: "College", HOSPITAL: "Hospital", CUSTOM: "Other" };

const STATUS_BADGE = {
  QUEUED: "bg-surface-hover text-muted",
  RUNNING: "bg-blue-500/10 text-blue-600",
  DONE: "bg-success-light text-success",
  FAILED: "bg-red-500/10 text-red-600",
  BLOCKED: "bg-amber-500/10 text-amber-700",
  CANCELLED: "bg-surface-hover text-muted",
  NEW: "bg-blue-500/10 text-blue-600",
  SHORTLISTED: "bg-violet-500/10 text-violet-600",
  REJECTED: "bg-surface-hover text-muted",
  CONVERTED: "bg-success-light text-success",
};

const DEFAULT_FILTERS = {
  q: "",
  category: "ALL",
  status: "OPEN",
  city: "",
  hasEmail: false,
  hasMobile: false,
  minScore: 0,
  searchId: null,
  onlyNew: false,
  sort: "score",
};
const PAGE_SIZE = 50;

function timeAgo(iso) {
  if (!iso) return "";
  const s = Math.round((Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return new Date(iso).toLocaleDateString("en-IN", { day: "numeric", month: "short" });
}

function displayPhone(p) {
  if (!p) return "";
  if (/^[6-9]\d{9}$/.test(p)) return `+91 ${p.slice(0, 5)} ${p.slice(5)}`;
  // Landlines: STD code length varies (2-4 digits), so do not guess a grouping.
  return /^\d{10}$/.test(p) ? `+91 ${p}` : p;
}

/** +91 E.164 for a stored Indian 10-digit number; null for anything else (toll-free, short, foreign). */
function e164(p) {
  return /^\d{10}$/.test(p || "") ? `+91${p}` : null;
}

/** What to dial / export: E.164 when we know it, otherwise the digits as found. */
function dialable(p) {
  return e164(p) || p;
}

// useSearchParams needs a Suspense boundary at build time.
export default function ProspectsPage() {
  return (
    <Suspense fallback={null}>
      <FromLink />
    </Suspense>
  );
}

/** Remounts with the right filter when an alert (?new=1) is opened, even from this page. */
function FromLink() {
  const onlyNew = useSearchParams().get("new") === "1";
  return <Prospects key={String(onlyNew)} openedFromAlert={onlyNew} />;
}

function Prospects({ openedFromAlert }) {
  const { notify } = useAlertToast();
  const [watchVersion, setWatchVersion] = useState(0);
  const [pitchFor, setPitchFor] = useState(null);
  const [form, setForm] = useState({ category: "SCHOOL", keyword: "", cities: "", maxResults: 40 });
  const [starting, setStarting] = useState(false);
  const [searches, setSearches] = useState([]);
  const [workerOnline, setWorkerOnline] = useState(null);
  const [filters, setFilters] = useState({ ...DEFAULT_FILTERS, onlyNew: openedFromAlert });
  const [page, setPage] = useState(1);
  const [data, setData] = useState({ rows: [], total: 0, cities: [], counts: {} });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [selected, setSelected] = useState(new Set());
  const [convertOpen, setConvertOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [callingId, setCallingId] = useState(null);
  const filtersRef = useRef(filters);
  useEffect(() => {
    filtersRef.current = filters;
  }, [filters]);

  const loadSearches = useCallback(async () => {
    const res = await getProspectSearches();
    if (res.success) {
      setSearches(res.data.searches);
      setWorkerOnline(res.data.workerOnline);
    } else setError(res.error);
    return res.success ? res.data.searches : [];
  }, []);

  const latestLoad = useRef(0);
  const loadProspects = useCallback(async (f = filtersRef.current, p = 1) => {
    const id = ++latestLoad.current;
    setLoading(true);
    const res = await getProspects({ ...f, page: p, pageSize: PAGE_SIZE });
    // A slower, older answer must not replace the list for the current filters.
    if (id !== latestLoad.current) return;
    setLoading(false);
    if (!res.success) return setError(res.error);
    setError("");
    setData(res.data);
  }, []);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    loadSearches();
  }, [loadSearches]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    loadProspects(filters, page);
  }, [filters, page, loadProspects]);

  // Poll while a search is queued or running so new results appear live.
  const active = searches.some((s) => s.status === "QUEUED" || s.status === "RUNNING");
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(async () => {
      await loadSearches();
      await loadProspects(filtersRef.current, page);
    }, 6000);
    return () => clearInterval(timer);
  }, [active, page, loadSearches, loadProspects]);

  const setFilter = (patch) => {
    setSelected(new Set());
    setPage(1);
    setFilters((f) => ({ ...f, ...patch }));
  };

  const formCities = () =>
    form.cities
      .split(/[,\n]/)
      .map((c) => c.trim())
      .filter(Boolean);

  const repeatWeekly = async () => {
    const cities = formCities();
    if (!cities.length) return notify("Add at least one city", { variant: "danger" });
    setStarting(true);
    const res = await addProspectWatches({ category: form.category, keyword: form.keyword, cities });
    setStarting(false);
    if (!res.success) return notify(res.error, { variant: "danger" });
    notify("Saved. The first run is tonight; you will be alerted when someone new shows up after that.", { variant: "success" });
    setWatchVersion((v) => v + 1);
  };

  const start = async (e) => {
    e.preventDefault();
    const cities = formCities();
    if (!cities.length) return notify("Add at least one city", { variant: "danger" });
    setStarting(true);
    const res = await startProspectSearch({
      category: form.category,
      keyword: form.keyword,
      cities,
      maxResults: Number(form.maxResults),
    });
    setStarting(false);
    if (!res.success) {
      notify(res.error, { variant: "danger" });
      return loadSearches();
    }
    notify(
      res.data.workerOnline
        ? `Search started for ${res.data.created} ${res.data.created === 1 ? "city" : "cities"}. Results appear below as they are found.`
        : "Search queued, but the scraper service is not running. It will start as soon as the scraper is online.",
      { variant: res.data.workerOnline ? "success" : "warning" },
    );
    await loadSearches();
  };

  const cancel = async (id) => {
    const res = await cancelProspectSearch(id);
    if (!res.success) return notify(res.error, { variant: "danger" });
    await loadSearches();
  };

  const toggle = (id) =>
    setSelected((cur) => {
      const next = new Set(cur);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  const selectableIds = data.rows.filter((r) => r.status !== "CONVERTED").map((r) => r.id);
  const allSelected = selectableIds.length > 0 && selectableIds.every((id) => selected.has(id));
  const toggleAll = () => setSelected(allSelected ? new Set() : new Set(selectableIds));

  const bulkStatus = async (status) => {
    setBusy(true);
    const res = await setProspectStatus([...selected], status);
    setBusy(false);
    if (!res.success) return notify(res.error, { variant: "danger" });
    notify(`${res.data.updated} updated`, { variant: "success" });
    setSelected(new Set());
    loadProspects(filters, page);
  };

  const exportExcel = async () => {
    setBusy(true);
    const res = await exportProspects(filters);
    setBusy(false);
    if (!res.success) return notify(res.error, { variant: "danger" });
    const rows = res.data.rows.map((r) => ({
      Name: r.name,
      Category: CATEGORY_LABEL[r.category],
      Type: r.mapsCategory || "",
      Phone: r.phone ? dialable(r.phone) : "",
      "Phone type": r.phoneType,
      "Other phones": r.altPhones.map(dialable).join(", "),
      Emails: r.emails.join(", "),
      Website: r.website || "",
      Address: r.address || "",
      City: r.city || "",
      State: r.state || "",
      Pincode: r.pincode || "",
      Rating: r.rating ?? "",
      Reviews: r.reviewCount ?? "",
      Score: r.score,
      Status: r.status,
      "Maps link": r.mapsUrl || "",
    }));
    const ws = XLSX.utils.json_to_sheet(rows);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, "Prospects");
    XLSX.writeFile(wb, `prospects-${new Date().toISOString().slice(0, 10)}.xlsx`);
  };

  const aiCall = async (row) => {
    if (!e164(row.phone)) return;
    if (!window.confirm(`Start an AI call to ${row.name} (${displayPhone(row.phone)})?`)) return;
    setCallingId(row.id);
    const res = await initiateAICall(
      e164(row.phone),
      `Introduce our institutional furniture (desks, benches, beds, office furniture) to ${row.name} and ask who handles furniture purchases.`,
      row.name,
    );
    setCallingId(null);
    notify(res.success ? res.data.message : res.error, { variant: res.success ? "success" : "danger" });
  };

  const pages = Math.max(1, Math.ceil(data.total / PAGE_SIZE));
  const categoryHint = CATEGORIES.find((c) => c.key === form.category)?.hint;
  const viewingSearch = useMemo(
    () => (filters.searchId ? searches.find((s) => s.id === filters.searchId) : null),
    [filters.searchId, searches],
  );

  return (
    <div className="space-y-6 animate-[fade-in_0.5s_ease-out] min-w-0">
      <div className="ui-page-header flex items-start justify-between gap-4 flex-wrap">
        <div>
          <h1 className="text-xl md:text-2xl font-bold text-foreground flex items-center gap-2">
            <Radar className="w-6 h-6 text-accent" />
            Prospects
          </h1>
          <p className="text-sm text-muted mt-1">
            Find schools, colleges and hospitals on Google Maps, collect their phone and email, then add the good ones to Leads.
          </p>
        </div>
        {workerOnline !== null && (
          <span
            className={`badge ${workerOnline ? "bg-success-light text-success" : "bg-amber-500/10 text-amber-700"}`}
            title={workerOnline ? "The scraper service is connected" : "Start the scraper service (docker compose up -d scraper)"}
          >
            {workerOnline ? "Scraper online" : "Scraper offline"}
          </span>
        )}
      </div>

      <form onSubmit={start} className="glass-card p-5 space-y-4">
        <div className="flex flex-wrap gap-2">
          {CATEGORIES.map(({ key, label, icon: Icon }) => (
            <button
              key={key}
              type="button"
              onClick={() => setForm({ ...form, category: key })}
              className={`flex items-center gap-2 px-3.5 py-2 rounded-xl text-sm font-medium border transition-colors ${
                form.category === key ? "border-accent bg-accent-light text-accent" : "border-border text-muted hover:text-foreground"
              }`}
            >
              <Icon className="w-4 h-4" /> {label}
            </button>
          ))}
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-[1fr_1.4fr_auto_auto] gap-3 items-end">
          <label className="block space-y-1">
            <span className="text-xs font-medium text-muted">
              Search for {form.category === "CUSTOM" ? "(required)" : "(optional)"}
            </span>
            <input
              type="text"
              value={form.keyword}
              maxLength={80}
              placeholder={categoryHint}
              onChange={(e) => setForm({ ...form, keyword: e.target.value })}
              className="w-full"
            />
          </label>
          <label className="block space-y-1">
            <span className="text-xs font-medium text-muted">Cities (comma separated, max 10)</span>
            <input
              type="text"
              value={form.cities}
              placeholder="Jaipur, Ajmer, Kota"
              onChange={(e) => setForm({ ...form, cities: e.target.value })}
              className="w-full"
            />
          </label>
          <label className="block space-y-1">
            <span className="text-xs font-medium text-muted">Results per city</span>
            <select
              value={form.maxResults}
              onChange={(e) => setForm({ ...form, maxResults: Number(e.target.value) })}
              className="w-full xl:w-28"
            >
              {[20, 40, 60, 100].map((n) => (
                <option key={n} value={n}>
                  {n}
                </option>
              ))}
            </select>
          </label>
          <button
            type="submit"
            disabled={starting}
            className="flex items-center justify-center gap-2 px-5 py-2.5 bg-accent hover:bg-accent-hover text-white rounded-xl text-sm font-semibold disabled:opacity-60"
          >
            {starting ? <Loader2 className="w-4 h-4 animate-spin" /> : <Search className="w-4 h-4" />}
            Find prospects
          </button>
        </div>
        <button
          type="button"
          onClick={repeatWeekly}
          disabled={starting}
          className="flex items-center gap-2 text-sm font-medium text-accent hover:underline disabled:opacity-60"
        >
          <CalendarSync className="w-4 h-4" /> Repeat this search every week and tell me who is new
        </button>
        <p className="text-xs text-muted">
          Each result takes a few seconds: the scraper goes slowly so Google does not block it. 40 results ≈ 3-5 minutes per city.
        </p>
      </form>

      <WatchPanel version={watchVersion} />

      {searches.length > 0 && (
        <div className="glass-card overflow-hidden">
          <div className="px-4 py-3 border-b border-border text-sm font-semibold text-foreground">Recent searches</div>
          <div className="ui-table-scroll overflow-x-auto">
            <table className="crm-table">
              <thead>
                <tr>
                  <th>Search</th>
                  <th>Status</th>
                  <th>Found</th>
                  <th>New</th>
                  <th>Started</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>
                {searches.slice(0, 8).map((s) => (
                  <tr key={s.id}>
                    <td>
                      <p className="text-foreground font-medium">
                        {s.keyword || CATEGORIES.find((c) => c.key === s.category)?.label} in {s.city}
                      </p>
                      {s.error && <p className="text-xs text-muted max-w-md">{s.error}</p>}
                    </td>
                    <td>
                      <span className={`badge ${STATUS_BADGE[s.status]}`}>
                        {s.status === "RUNNING" && <Loader2 className="w-3 h-3 animate-spin inline mr-1" />}
                        {s.status.toLowerCase()}
                      </span>
                    </td>
                    <td>{s.foundCount}</td>
                    <td>{s.newCount}</td>
                    <td className="text-muted">{timeAgo(s.createdAt)}</td>
                    <td className="text-right whitespace-nowrap">
                      {(s.status === "QUEUED" || s.status === "RUNNING") && (
                        <button type="button" onClick={() => cancel(s.id)} className="text-xs text-danger hover:underline mr-3">
                          Cancel
                        </button>
                      )}
                      {/* Places an earlier search already found stay with that search, so this lists the new ones. */}
                      {s.newCount > 0 && (
                        <button
                          type="button"
                          onClick={() => setFilter({ ...DEFAULT_FILTERS, status: "ALL", searchId: s.id })}
                          className="text-xs text-accent hover:underline"
                        >
                          View {s.newCount} new
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      <div className="grid grid-cols-2 md:grid-cols-5 gap-4">
        <button
          type="button"
          onClick={() => setFilter({ ...DEFAULT_FILTERS, onlyNew: true })}
          className={`glass-card p-4 text-left ${filters.onlyNew ? "ring-2 ring-accent" : ""}`}
        >
          <p className="text-xs text-muted mb-1">First seen lately</p>
          <p className="text-2xl font-bold text-accent">{data.counts.ARRIVALS ?? 0}</p>
        </button>
        {[
          ["New", "NEW"],
          ["Shortlisted", "SHORTLISTED"],
          ["Added to leads", "CONVERTED"],
          ["Rejected", "REJECTED"],
        ].map(([label, key]) => (
          <button
            key={key}
            type="button"
            onClick={() => setFilter({ status: key, onlyNew: false })}
            className={`glass-card p-4 text-left ${filters.status === key && !filters.onlyNew ? "ring-2 ring-accent" : ""}`}
          >
            <p className="text-xs text-muted mb-1">{label}</p>
            <p className="text-2xl font-bold text-foreground">{data.counts[key] ?? 0}</p>
          </button>
        ))}
      </div>

      <div className="glass-card overflow-hidden">
        <div className="px-4 py-3 border-b border-border flex flex-wrap items-center gap-2">
          <input
            key={filters.q}
            type="text"
            placeholder="Search name, address, phone, website…"
            defaultValue={filters.q}
            onKeyDown={(e) => e.key === "Enter" && setFilter({ q: e.currentTarget.value })}
            onBlur={(e) => e.currentTarget.value !== filters.q && setFilter({ q: e.currentTarget.value })}
            className="flex-1 min-w-[200px]"
          />
          <select value={filters.category} onChange={(e) => setFilter({ category: e.target.value })}>
            <option value="ALL">All types</option>
            <option value="SCHOOL">Schools</option>
            <option value="COLLEGE">Colleges</option>
            <option value="HOSPITAL">Hospitals</option>
            <option value="CUSTOM">Custom</option>
          </select>
          <select value={filters.status} onChange={(e) => setFilter({ status: e.target.value })}>
            <option value="OPEN">New + shortlisted</option>
            <option value="ALL">All statuses</option>
            <option value="NEW">New</option>
            <option value="SHORTLISTED">Shortlisted</option>
            <option value="CONVERTED">Added to leads</option>
            <option value="REJECTED">Rejected</option>
          </select>
          <select value={filters.city} onChange={(e) => setFilter({ city: e.target.value })}>
            <option value="">All cities</option>
            {data.cities.map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </select>
          <select value={filters.minScore} onChange={(e) => setFilter({ minScore: Number(e.target.value) })}>
            <option value={0}>Any score</option>
            <option value={40}>Score 40+</option>
            <option value={60}>Score 60+</option>
            <option value={80}>Score 80+</option>
          </select>
          <select value={filters.sort} onChange={(e) => setFilter({ sort: e.target.value })}>
            <option value="score">Best first</option>
            <option value="reviews">Most reviews</option>
            <option value="newest">Newest</option>
            <option value="name">Name A-Z</option>
          </select>
          <label className="flex items-center gap-1.5 text-sm text-muted">
            <input type="checkbox" checked={filters.hasEmail} onChange={(e) => setFilter({ hasEmail: e.target.checked })} />
            Has email
          </label>
          <label className="flex items-center gap-1.5 text-sm text-muted">
            <input type="checkbox" checked={filters.hasMobile} onChange={(e) => setFilter({ hasMobile: e.target.checked })} />
            Has mobile
          </label>
        </div>

        {filters.onlyNew && (
          <div className="px-4 py-2 border-b border-border bg-accent-light text-sm flex items-center justify-between gap-3">
            <span>Not seen on Google Maps in earlier weeks. Some are newly opened, some were just listed late: check before calling.</span>
            <button type="button" onClick={() => setFilter({ onlyNew: false })} className="text-accent flex items-center gap-1 shrink-0">
              <X className="w-4 h-4" /> Clear
            </button>
          </div>
        )}

        {viewingSearch && (
          <div className="px-4 py-2 border-b border-border bg-accent-light text-sm flex items-center justify-between">
            <span>
              Showing places first found by “{viewingSearch.keyword || CATEGORY_LABEL[viewingSearch.category]} in {viewingSearch.city}”
            </span>
            <button type="button" onClick={() => setFilter({ searchId: null })} className="text-accent flex items-center gap-1">
              <X className="w-4 h-4" /> Clear
            </button>
          </div>
        )}

        {selected.size > 0 && (
          <div className="px-4 py-2.5 border-b border-border bg-surface/60 flex flex-wrap items-center gap-2">
            <span className="text-sm font-medium text-foreground mr-2">{selected.size} selected</span>
            <button
              type="button"
              disabled={busy}
              onClick={() => setConvertOpen(true)}
              className="flex items-center gap-1.5 px-3 py-1.5 bg-accent text-white rounded-lg text-sm font-semibold disabled:opacity-60"
            >
              <UserPlus className="w-4 h-4" /> Add to Leads
            </button>
            <button type="button" disabled={busy} onClick={() => bulkStatus("SHORTLISTED")} className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-surface-hover text-sm">
              <ThumbsUp className="w-4 h-4" /> Shortlist
            </button>
            <button type="button" disabled={busy} onClick={() => bulkStatus("REJECTED")} className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-surface-hover text-sm">
              <ThumbsDown className="w-4 h-4" /> Reject
            </button>
            <button type="button" disabled={busy} onClick={() => bulkStatus("NEW")} className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-surface-hover text-sm">
              <Ban className="w-4 h-4" /> Reset
            </button>
            <button type="button" onClick={() => setSelected(new Set())} className="ml-auto text-sm text-muted hover:text-foreground">
              Clear selection
            </button>
          </div>
        )}

        <div className="ui-table-scroll overflow-x-auto">
          <table className="crm-table">
            <thead>
              <tr>
                <th className="w-8">
                  <input type="checkbox" checked={allSelected} onChange={toggleAll} aria-label="Select all on this page" />
                </th>
                <th>Institution</th>
                <th>Contact</th>
                <th>Location</th>
                <th>Score</th>
                <th>Status</th>
                <th className="text-right">Reach out</th>
              </tr>
            </thead>
            <tbody>
              {data.rows.map((r) => (
                <tr key={r.id}>
                  <td>
                    <input
                      type="checkbox"
                      disabled={r.status === "CONVERTED"}
                      checked={selected.has(r.id)}
                      onChange={() => toggle(r.id)}
                      aria-label={`Select ${r.name}`}
                    />
                  </td>
                  <td className="max-w-[280px]">
                    <p className="font-medium text-foreground truncate" title={r.name}>
                      {r.name}
                    </p>
                    {r.newArrivalAt && <span className="badge bg-accent-light text-accent">first seen {timeAgo(r.newArrivalAt)}</span>}
                    <p className="text-xs text-muted truncate">
                      {r.mapsCategory || CATEGORY_LABEL[r.category]}
                      {r.rating != null && (
                        <span className="ml-2 inline-flex items-center gap-0.5">
                          <Star className="w-3 h-3 text-amber-500 fill-amber-500" /> {r.rating} ({r.reviewCount ?? 0})
                        </span>
                      )}
                    </p>
                    <div className="flex gap-3 mt-1 text-xs">
                      {r.website && (
                        <a href={r.website} target="_blank" rel="noreferrer" className="text-accent hover:underline inline-flex items-center gap-1">
                          <Globe className="w-3 h-3" /> Website
                        </a>
                      )}
                      {r.mapsUrl && (
                        <a href={r.mapsUrl} target="_blank" rel="noreferrer" className="text-accent hover:underline inline-flex items-center gap-1">
                          <MapPin className="w-3 h-3" /> Maps <ExternalLink className="w-3 h-3" />
                        </a>
                      )}
                    </div>
                  </td>
                  <td className="max-w-[260px]">
                    {r.phone ? (
                      <p className="text-foreground text-sm whitespace-nowrap">
                        {displayPhone(r.phone)}
                        <span className={`ml-2 text-[10px] uppercase ${r.phoneType === "MOBILE" ? "text-success" : "text-muted"}`}>
                          {r.phoneType === "MOBILE" ? "mobile" : r.phoneType === "LANDLINE" ? "landline" : ""}
                        </span>
                      </p>
                    ) : (
                      <p className="text-xs text-muted">No phone</p>
                    )}
                    {r.altPhones.length > 0 && (
                      <p className="text-xs text-muted truncate" title={r.altPhones.map(displayPhone).join(", ")}>
                        +{r.altPhones.length} more: {r.altPhones.slice(0, 2).map(displayPhone).join(", ")}
                      </p>
                    )}
                    {r.emails.length > 0 ? (
                      <p className="text-xs truncate" title={r.emails.join(", ")}>
                        <a href={`mailto:${r.emails[0]}`} className="text-accent hover:underline">
                          {r.emails[0]}
                        </a>
                        {r.emails.length > 1 && <span className="text-muted"> +{r.emails.length - 1}</span>}
                      </p>
                    ) : (
                      <p className="text-xs text-muted">No email found</p>
                    )}
                  </td>
                  <td className="max-w-[200px]">
                    <p className="text-sm text-foreground">{r.city || "—"}</p>
                    <p className="text-xs text-muted truncate" title={r.address || ""}>
                      {r.address}
                    </p>
                  </td>
                  <td>
                    <div className="w-16">
                      <p className="text-sm font-semibold text-foreground">{r.score}</p>
                      <div className="h-1.5 rounded bg-surface-hover overflow-hidden">
                        <div
                          className={`h-full ${r.score >= 70 ? "bg-success" : r.score >= 40 ? "bg-amber-500" : "bg-red-400"}`}
                          style={{ width: `${r.score}%` }}
                        />
                      </div>
                    </div>
                  </td>
                  <td>
                    <span className={`badge ${STATUS_BADGE[r.status]}`}>
                      {r.status === "CONVERTED" ? `Lead #${r.leadId ?? ""}` : r.status.toLowerCase()}
                    </span>
                  </td>
                  <td>
                    <div className="flex justify-end gap-1">
                      <button
                        type="button"
                        onClick={() => setPitchFor(r)}
                        title={r.contactedAt ? "Message (already opened to send)" : "Write a message for them"}
                        aria-label={`Write a message for ${r.name}`}
                        className={`p-2 rounded-lg hover:bg-surface-hover ${r.contactedAt ? "text-success" : "text-accent"}`}
                      >
                        <Sparkles className="w-4 h-4" />
                      </button>
                      {r.phone && r.phoneType === "MOBILE" && (
                        <a
                          href={`https://wa.me/91${r.phone}`}
                          target="_blank"
                          rel="noreferrer"
                          title="Open WhatsApp chat"
                          className="p-2 rounded-lg hover:bg-surface-hover text-success"
                        >
                          <MessageCircle className="w-4 h-4" />
                        </a>
                      )}
                      {r.phone && (
                        <a href={`tel:${dialable(r.phone)}`} title="Call" className="p-2 rounded-lg hover:bg-surface-hover text-foreground">
                          <Phone className="w-4 h-4" />
                        </a>
                      )}
                      {e164(r.phone) && (
                        <button
                          type="button"
                          onClick={() => aiCall(r)}
                          disabled={callingId === r.id}
                          title="AI call"
                          className="p-2 rounded-lg hover:bg-surface-hover text-accent disabled:opacity-50"
                        >
                          {callingId === r.id ? <Loader2 className="w-4 h-4 animate-spin" /> : <Bot className="w-4 h-4" />}
                        </button>
                      )}
                      {r.emails[0] && (
                        <a href={`mailto:${r.emails[0]}`} title="Email" className="p-2 rounded-lg hover:bg-surface-hover text-foreground">
                          <Mail className="w-4 h-4" />
                        </a>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
              {!loading && data.rows.length === 0 && (
                <tr>
                  <td colSpan={7} className="text-center text-muted py-10">
                    {error || "No prospects match. Start a search above or change the filters."}
                  </td>
                </tr>
              )}
              {loading && data.rows.length === 0 && (
                <tr>
                  <td colSpan={7} className="text-center text-muted py-10">
                    Loading…
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>

        <div className="px-4 py-3 border-t border-border flex flex-wrap items-center justify-between gap-3 text-sm">
          <span className="text-muted">
            {data.total} prospects{data.total > PAGE_SIZE ? ` · page ${page} of ${pages}` : ""}
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={busy || data.total === 0}
              onClick={exportExcel}
              className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-surface-hover disabled:opacity-50"
            >
              <Download className="w-4 h-4" /> Export Excel
            </button>
            <button type="button" disabled={page <= 1} onClick={() => setPage(page - 1)} className="px-3 py-1.5 rounded-lg bg-surface-hover disabled:opacity-40">
              Prev
            </button>
            <button type="button" disabled={page >= pages} onClick={() => setPage(page + 1)} className="px-3 py-1.5 rounded-lg bg-surface-hover disabled:opacity-40">
              Next
            </button>
          </div>
        </div>
      </div>

      {pitchFor && (
        <PitchDialog key={pitchFor.id} prospect={pitchFor} onClose={() => setPitchFor(null)} onChanged={() => loadProspects(filters, page)} />
      )}

      {convertOpen && (
        <ConvertDialog
          ids={[...selected]}
          onClose={() => setConvertOpen(false)}
          onDone={(result) => {
            setConvertOpen(false);
            setSelected(new Set());
            const parts = [`${result.converted} added to Leads`];
            if (result.whatsappAdded) parts.push(`${result.whatsappAdded} added to WhatsApp contacts`);
            if (result.skipped) parts.push(`${result.skipped} already added`);
            notify(parts.join(" · "), { variant: result.errors.length ? "warning" : "success" });
            if (result.errors.length) console.warn("Prospect conversion issues:", result.errors);
            loadProspects(filters, page);
          }}
        />
      )}
    </div>
  );
}

function ConvertDialog({ ids, onClose, onDone }) {
  const { notify } = useAlertToast();
  const [staff, setStaff] = useState([]);
  const [assignedToId, setAssignedToId] = useState("");
  const [addToWhatsApp, setAddToWhatsApp] = useState(true);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    getProspectStaff().then((res) => res.success && setStaff(res.data.staff));
  }, []);

  const submit = async () => {
    setSaving(true);
    const res = await convertProspects({
      ids,
      assignedToId: assignedToId ? Number(assignedToId) : null,
      addToWhatsApp,
    });
    setSaving(false);
    if (!res.success) return notify(res.error, { variant: "danger" });
    onDone(res.data);
  };

  return (
    <div className="fixed inset-0 z-50 bg-black/40 flex items-center justify-center p-4" role="dialog" aria-modal="true">
      <div className="glass-card w-full max-w-md p-5 space-y-4 bg-surface">
        <div className="flex items-center justify-between">
          <h2 className="text-lg font-semibold text-foreground flex items-center gap-2">
            <UserPlus className="w-5 h-5 text-accent" /> Add {ids.length} to Leads
          </h2>
          <button type="button" onClick={onClose} aria-label="Close" className="text-muted hover:text-foreground">
            <X className="w-5 h-5" />
          </button>
        </div>
        <p className="text-sm text-muted">
          Each prospect becomes a contact and a new lead (source “Prospecting”). Existing contacts with the same phone or email are reused.
        </p>
        <label className="block space-y-1">
          <span className="text-xs font-medium text-muted">Assign to</span>
          <select value={assignedToId} onChange={(e) => setAssignedToId(e.target.value)} className="w-full">
            <option value="">Nobody yet</option>
            {staff.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </select>
        </label>
        <label className="flex items-start gap-2 text-sm text-foreground">
          <input type="checkbox" className="mt-1" checked={addToWhatsApp} onChange={(e) => setAddToWhatsApp(e.target.checked)} />
          <span>
            Also add mobile numbers to WhatsApp contacts, tagged “Prospect - School / College / Hospital”, so you can pick them in a
            broadcast. Nothing is sent automatically.
          </span>
        </label>
        <div className="flex justify-end gap-2">
          <button type="button" onClick={onClose} className="px-4 py-2 rounded-xl bg-surface-hover text-sm">
            Cancel
          </button>
          <button
            type="button"
            onClick={submit}
            disabled={saving}
            className="flex items-center gap-2 px-4 py-2 bg-accent hover:bg-accent-hover text-white rounded-xl text-sm font-semibold disabled:opacity-60"
          >
            {saving ? <Loader2 className="w-4 h-4 animate-spin" /> : <CheckCircle2 className="w-4 h-4" />}
            Add to Leads
          </button>
        </div>
      </div>
    </div>
  );
}
