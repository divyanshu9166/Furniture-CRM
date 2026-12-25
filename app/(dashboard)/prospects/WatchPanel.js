"use client";

import { useCallback, useEffect, useState } from "react";
import { CalendarSync, Pause, Play, Trash2 } from "lucide-react";
import {
  deleteProspectWatch as deleteProspectWatchAction,
  getProspectWatches as getProspectWatchesAction,
  setProspectWatchActive as setProspectWatchActiveAction,
} from "@/app/actions/prospects";
import { safeActions } from "@/lib/safe-actions";
import { useAlertToast } from "@/components/AlertToastProvider";

const {
  deleteProspectWatch,
  getProspectWatches,
  setProspectWatchActive,
} = safeActions({
  deleteProspectWatch: deleteProspectWatchAction,
  getProspectWatches: getProspectWatchesAction,
  setProspectWatchActive: setProspectWatchActiveAction,
});

const PLURAL = { SCHOOL: "Schools", COLLEGE: "Colleges", HOSPITAL: "Hospitals", CUSTOM: "Places" };

/** Searches that repeat every week. `version` changes when the page adds one. */
export default function WatchPanel({ version }) {
  const { notify } = useAlertToast();
  const [watches, setWatches] = useState([]);

  const load = useCallback(async () => {
    const res = await getProspectWatches();
    if (res.success) setWatches(res.data.watches);
  }, []);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    load();
  }, [load, version]);

  const run = async (action) => {
    const res = await action;
    if (!res.success) notify(res.error, { variant: "danger" });
    await load();
  };

  if (!watches.length) return null;

  return (
    <div className="glass-card overflow-hidden">
      <div className="px-4 py-3 border-b border-border">
        <p className="text-sm font-semibold text-foreground flex items-center gap-2">
          <CalendarSync className="w-4 h-4 text-accent" /> Weekly searches
        </p>
        <p className="text-xs text-muted mt-0.5">
          The first run saves everyone already on Google Maps. After that, only institutions seen for the first time are flagged.
        </p>
      </div>
      <ul className="divide-y divide-border">
        {watches.map((w) => (
          <li key={w.id} className="px-4 py-2.5 flex flex-wrap items-center justify-between gap-3 text-sm">
            <span className={w.active ? "text-foreground" : "text-muted"}>
              {w.keyword || PLURAL[w.category]} in {w.city}
            </span>
            <span className="flex items-center gap-3 text-xs text-muted">
              {!w.active
                ? "Paused"
                : w.ready
                  ? `Next check around ${new Date(w.nextRunAt).toLocaleDateString("en-IN", { day: "numeric", month: "short" })}`
                  : "First run tonight"}
              <button
                type="button"
                onClick={() => run(setProspectWatchActive(w.id, !w.active))}
                aria-label={`${w.active ? "Pause" : "Resume"} ${w.city}`}
                title={w.active ? "Pause" : "Resume"}
                className="p-1.5 rounded-lg hover:bg-surface-hover text-foreground"
              >
                {w.active ? <Pause className="w-4 h-4" /> : <Play className="w-4 h-4" />}
              </button>
              <button
                type="button"
                onClick={() => window.confirm("Stop this weekly search? Prospects already found stay.") && run(deleteProspectWatch(w.id))}
                aria-label={`Delete ${w.city}`}
                title="Delete"
                className="p-1.5 rounded-lg hover:bg-red-500/10 text-danger"
              >
                <Trash2 className="w-4 h-4" />
              </button>
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}
