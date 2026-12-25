"use client";

import { useState } from "react";
import { Copy, Loader2, Mail, MessageCircle, Sparkles, X } from "lucide-react";
import {
  updatePitch as updatePitchAction,
  writePitch as writePitchAction,
} from "@/app/actions/prospects";
import { safeActions } from "@/lib/safe-actions";
import { useAlertToast } from "@/components/AlertToastProvider";

const {
  updatePitch,
  writePitch,
} = safeActions({
  updatePitch: updatePitchAction,
  writePitch: writePitchAction,
});

const LANGUAGES = ["English", "Hinglish", "Hindi"];

/** Write, edit and hand over a message for one institution. Nothing is sent by the CRM itself. */
export default function PitchDialog({ prospect, onClose, onChanged }) {
  const { notify } = useAlertToast();
  const [pitch, setPitch] = useState(prospect.pitch);
  const [language, setLanguage] = useState(prospect.pitch?.language || "English");
  const [writing, setWriting] = useState(false);
  const [dirty, setDirty] = useState(false);

  const write = async () => {
    if (dirty && !window.confirm("Replace your edits with a new message?")) return;
    setWriting(true);
    const res = await writePitch(prospect.id, language);
    setWriting(false);
    if (!res.success) return notify(res.error, { variant: "danger" });
    setPitch(res.data.pitch);
    setDirty(false);
    onChanged();
  };

  const edit = (key) => (e) => {
    setPitch({ ...pitch, [key]: e.target.value });
    setDirty(true);
  };

  const save = async (contacted) => {
    const { subject, email, whatsapp } = pitch;
    const res = await updatePitch({ id: prospect.id, subject, email, whatsapp, contacted });
    if (!res.success) notify(res.error, { variant: "danger" });
    else {
      setDirty(false);
      onChanged();
    }
    return res.success;
  };

  const copy = async (text) => {
    try {
      await navigator.clipboard.writeText(text);
      notify("Copied", { variant: "success" });
    } catch {
      notify("Could not copy. Select the text and copy it.", { variant: "danger" });
    }
  };

  const mobile = prospect.phoneType === "MOBILE" ? prospect.phone : null;
  const button = "flex items-center gap-1.5 px-3 py-2 rounded-lg text-sm disabled:opacity-50";

  return (
    <div className="fixed inset-0 z-50 bg-black/40 flex items-center justify-center p-4" role="dialog" aria-modal="true" aria-label="Pitch">
      <div className="glass-card w-full max-w-2xl max-h-[90vh] overflow-y-auto p-5 space-y-4 bg-surface">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <h2 className="text-lg font-semibold text-foreground">Message for {prospect.name}</h2>
            {prospect.contactedAt && (
              <p className="text-xs text-muted">
                Last opened to send on {new Date(prospect.contactedAt).toLocaleDateString("en-IN", { day: "numeric", month: "short" })}
              </p>
            )}
          </div>
          <button type="button" onClick={onClose} aria-label="Close" className="text-muted hover:text-foreground">
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <select value={language} onChange={(e) => setLanguage(e.target.value)} aria-label="Language">
            {LANGUAGES.map((l) => (
              <option key={l}>{l}</option>
            ))}
          </select>
          <button type="button" onClick={write} disabled={writing} className={`${button} bg-accent text-white font-semibold`}>
            {writing ? <Loader2 className="w-4 h-4 animate-spin" /> : <Sparkles className="w-4 h-4" />}
            {writing ? "Writing…" : pitch ? "Write again" : "Write a message"}
          </button>
        </div>

        {pitch && (
          <>
            {pitch.evidence ? (
              <p className="text-sm p-3 rounded-xl bg-success-light text-foreground">
                <b>Based on their website:</b> “{pitch.evidence}”
              </p>
            ) : (
              <p className="text-sm p-3 rounded-xl bg-amber-500/10 text-amber-700">
                {pitch.source === "template"
                  ? "The AI is not available right now, so this is a standard message. Add something about them before sending."
                  : prospect.hasSiteText
                    ? "Nothing specific was found on their website, so this is a general message."
                    : prospect.website
                      ? "Their website could not be read, so this is a general message. Open it and add something specific."
                      : "Google Maps lists no website for them, so this is a general message."}
              </p>
            )}

            <div className="space-y-2">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-medium text-muted">WhatsApp</span>
                <div className="flex gap-1">
                  <button type="button" onClick={() => copy(pitch.whatsapp)} className={`${button} bg-surface-hover`}>
                    <Copy className="w-4 h-4" /> Copy
                  </button>
                  {mobile && (
                    <a
                      href={`https://wa.me/91${mobile}?text=${encodeURIComponent(pitch.whatsapp)}`}
                      target="_blank"
                      rel="noreferrer"
                      onClick={() => save(true)}
                      className={`${button} bg-success-light text-success font-semibold`}
                    >
                      <MessageCircle className="w-4 h-4" /> Open WhatsApp
                    </a>
                  )}
                </div>
              </div>
              <textarea rows={6} value={pitch.whatsapp} onChange={edit("whatsapp")} aria-label="WhatsApp message" className="w-full text-sm" />
            </div>

            <div className="space-y-2">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-medium text-muted">Email{prospect.emails[0] ? ` to ${prospect.emails[0]}` : ""}</span>
                <div className="flex gap-1">
                  <button type="button" onClick={() => copy(`${pitch.subject}\n\n${pitch.email}`)} className={`${button} bg-surface-hover`}>
                    <Copy className="w-4 h-4" /> Copy
                  </button>
                  {prospect.emails[0] && (
                    <a
                      href={`mailto:${prospect.emails[0]}?subject=${encodeURIComponent(pitch.subject)}&body=${encodeURIComponent(pitch.email.replace(/\n/g, "\r\n"))}`}
                      onClick={() => save(true)}
                      className={`${button} bg-accent-light text-accent font-semibold`}
                    >
                      <Mail className="w-4 h-4" /> Open email
                    </a>
                  )}
                </div>
              </div>
              <input value={pitch.subject} onChange={edit("subject")} aria-label="Email subject" className="w-full text-sm" />
              <textarea rows={10} value={pitch.email} onChange={edit("email")} aria-label="Email text" className="w-full text-sm" />
            </div>

            <div className="flex items-center justify-between gap-3">
              <p className="text-xs text-muted">Read it before sending. The CRM never sends this by itself.</p>
              <button
                type="button"
                disabled={!dirty}
                onClick={async () => (await save(false)) && notify("Saved", { variant: "success" })}
                className={`${button} bg-surface-hover shrink-0`}
              >
                Save edits
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
