/* eslint-disable @next/next/no-img-element */
"use client";

import { use, useEffect, useRef, useState } from "react";

const LANGUAGES = ["English", "Hinglish", "Hindi"];

async function copyText(text, textarea) {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through to the legacy path.
  }
  try {
    const el = textarea || document.createElement("textarea");
    if (!textarea) {
      el.value = text;
      el.setAttribute("readonly", "");
      el.style.position = "fixed";
      el.style.opacity = "0";
      document.body.appendChild(el);
    }
    el.focus();
    el.select();
    el.setSelectionRange(0, text.length);
    const ok = document.execCommand("copy");
    if (!textarea) document.body.removeChild(el);
    return ok;
  } catch {
    return false;
  }
}

export default function ReviewPage({ params }) {
  const { code } = use(params);
  const [info, setInfo] = useState(null);
  const [loadError, setLoadError] = useState("");
  const [draft, setDraft] = useState("");
  const [product, setProduct] = useState(null);
  const [highlights, setHighlights] = useState([]);
  const [note, setNote] = useState("");
  const [language, setLanguage] = useState("English");
  const [writing, setWriting] = useState(false);
  const [notice, setNotice] = useState(null);
  const textareaRef = useRef(null);

  useEffect(() => {
    let active = true;
    fetch(`/api/review-qr/${encodeURIComponent(code)}`, { cache: "no-store" })
      .then(async (res) => {
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          throw new Error(
            res.status === 429
              ? "Too many tries. Please wait a few minutes and scan again."
              : data.error || "Could not load this page.",
          );
        }
        return data;
      })
      .then((data) => {
        if (!active) return;
        setInfo(data);
        if (data.personal) setProduct(data.products[0]);
      })
      .catch((err) => active && setLoadError(err.message));
    return () => {
      active = false;
    };
  }, [code]);

  const toggleHighlight = (h) =>
    setHighlights((cur) =>
      cur.includes(h) ? cur.filter((x) => x !== h) : cur.length >= 4 ? cur : [...cur, h],
    );

  const canWrite = highlights.length > 0 || note.trim().length >= 3;

  const rewrite = async () => {
    if (writing || !canWrite) return;
    setWriting(true);
    setNotice(null);
    try {
      const res = await fetch(`/api/review-qr/${encodeURIComponent(code)}/draft`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ product, highlights, note, language }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(
          res.status === 429
            ? "You have made many drafts. Please edit this one or try again in a few minutes."
            : data.error || "Could not write a new draft.",
        );
      }
      setDraft(data.draft);
      setTimeout(() => textareaRef.current?.scrollIntoView({ behavior: "smooth", block: "center" }), 50);
    } catch (err) {
      setNotice({ type: "error", text: err.message });
    } finally {
      setWriting(false);
    }
  };

  const copyAndOpen = async () => {
    const text = draft.trim();
    if (!text) {
      setNotice({ type: "error", text: "Please write a few words first." });
      return;
    }
    const ok = await copyText(text, textareaRef.current);
    if (!ok) {
      textareaRef.current?.focus();
      textareaRef.current?.select();
      setNotice({
        type: "error",
        text: "Could not copy automatically. Long-press the text, choose Copy, then tap the button again.",
      });
      return;
    }
    try {
      navigator.sendBeacon?.(`/api/review-qr/${encodeURIComponent(code)}/click`);
    } catch {
      // Counting is best effort.
    }
    if (!info?.reviewUrl) {
      setNotice({ type: "ok", text: "Review copied. The Google link is not set up yet, please ask the store." });
      return;
    }
    setNotice({ type: "ok", text: "Copied! On Google: paste the review, choose your stars and tap Post." });
    setTimeout(() => {
      window.location.href = info.reviewUrl;
    }, 900);
  };

  if (loadError) {
    return (
      <div style={S.page}>
        <div style={{ ...S.card, textAlign: "center" }}>
          <p style={{ fontSize: 40, margin: 0 }}>🙏</p>
          <h1 style={S.title}>Sorry</h1>
          <p style={S.muted}>{loadError}</p>
        </div>
      </div>
    );
  }

  if (!info) {
    return (
      <div style={S.page}>
        <div style={{ ...S.card, textAlign: "center" }}>
          <div style={S.spinner} aria-hidden />
          <p style={S.muted}>Loading…</p>
          <style>{`@keyframes spin{to{transform:rotate(360deg)}}`}</style>
        </div>
      </div>
    );
  }

  return (
    <div style={S.page}>
      <style>{`@keyframes spin{to{transform:rotate(360deg)}}`}</style>
      <div style={{ width: "100%", maxWidth: 440 }}>
        <header style={{ textAlign: "center", marginBottom: 18 }}>
          {info.logo ? (
            <img src={info.logo} alt={info.storeName} style={S.logo} />
          ) : (
            <div style={S.logoFallback}>🪑</div>
          )}
          <h1 style={S.title}>{info.storeName}</h1>
          <p style={S.muted}>
            {info.personal ? `How was your ${info.products[0]}?` : "Thank you for choosing us! How was it?"}
          </p>
        </header>

        <section style={S.card}>
          {!info.personal && (
            <>
              <p style={S.label}>What did you buy?</p>
              <div style={{ ...S.chips, marginBottom: 16 }}>
                {info.products.map((p) => (
                  <Chip key={p} on={product === p} onClick={() => setProduct((cur) => (cur === p ? null : p))}>
                    {p}
                  </Chip>
                ))}
              </div>
            </>
          )}

          <p style={S.label}>What did you like? (up to 4)</p>
          <div style={S.chips}>
            {info.highlights.map((h) => (
              <Chip key={h} on={highlights.includes(h)} onClick={() => toggleHighlight(h)}>
                {h}
              </Chip>
            ))}
          </div>

          <label style={{ display: "block", marginTop: 16 }}>
            <span style={{ ...S.label, display: "block" }}>Anything else, good or bad? (optional)</span>
            <textarea
              value={note}
              onChange={(e) => setNote(e.target.value.slice(0, 300))}
              rows={2}
              placeholder="In your own words"
              style={S.textarea}
            />
          </label>

          <p style={{ ...S.label, marginTop: 14 }}>Language</p>
          <div style={S.chips}>
            {LANGUAGES.map((l) => (
              <Chip key={l} on={language === l} onClick={() => setLanguage(l)}>
                {l}
              </Chip>
            ))}
          </div>

          <button
            type="button"
            onClick={rewrite}
            disabled={writing || !canWrite}
            style={{ ...(draft ? S.secondary : S.primary), opacity: canWrite && !writing ? 1 : 0.5 }}
          >
            {writing ? "Writing…" : draft ? "Write it again" : "Write my review"}
          </button>
          {!canWrite && <p style={{ ...S.hint, textAlign: "center" }}>Pick at least one thing you liked, or write a few words.</p>}
          {notice && !draft && (
            <div role="status" style={S.error}>
              {notice.text}
            </div>
          )}
        </section>

        {draft && (
          <section style={{ ...S.card, marginTop: 14 }}>
            <p style={S.label}>Your review</p>
            <textarea
              ref={textareaRef}
              value={draft}
              onChange={(e) => setDraft(e.target.value.slice(0, 1000))}
              rows={5}
              style={{ ...S.textarea, opacity: writing ? 0.5 : 1 }}
              aria-label="Review text"
            />
            <p style={S.hint}>Change anything that is not right.</p>

            <button type="button" onClick={copyAndOpen} style={S.primary} disabled={writing}>
              <GoogleG /> Copy &amp; post on Google
            </button>

            {notice && (
              <div role="status" style={notice.type === "ok" ? S.ok : S.error}>
                {notice.text}
              </div>
            )}

            <ol style={S.steps}>
              <li>Tap the button above. Your review is copied.</li>
              <li>
                In Google, long-press the box and tap <b>Paste</b>.
              </li>
              <li>
                Choose your stars and tap <b>Post</b>.
              </li>
            </ol>
          </section>
        )}

        <p style={{ ...S.hint, textAlign: "center", marginTop: 16 }}>
          Your review is posted from your own Google account.
        </p>
      </div>
    </div>
  );
}

function Chip({ on, onClick, children }) {
  return (
    <button type="button" aria-pressed={on} onClick={onClick} style={on ? S.chipOn : S.chip}>
      {children}
    </button>
  );
}

function GoogleG() {
  return (
    <svg width="20" height="20" viewBox="0 0 48 48" aria-hidden style={{ background: "#fff", borderRadius: 4, padding: 2 }}>
      <path fill="#EA4335" d="M24 9.5c3.5 0 6.6 1.2 9.1 3.6l6.8-6.8C35.8 2.4 30.3 0 24 0 14.6 0 6.6 5.4 2.6 13.3l7.9 6.1C12.4 13.7 17.7 9.5 24 9.5z" />
      <path fill="#4285F4" d="M46.1 24.5c0-1.6-.1-3.1-.4-4.5H24v9h12.4c-.5 2.9-2.2 5.3-4.6 6.9l7.4 5.7c4.3-4 6.9-9.9 6.9-17.1z" />
      <path fill="#FBBC05" d="M10.5 28.6c-.5-1.4-.8-2.9-.8-4.6s.3-3.2.8-4.6l-7.9-6.1C1 16.6 0 20.2 0 24s1 7.4 2.6 10.7l7.9-6.1z" />
      <path fill="#34A853" d="M24 48c6.5 0 11.9-2.1 15.9-5.8l-7.4-5.7c-2.1 1.4-4.8 2.3-8.5 2.3-6.3 0-11.6-4.2-13.5-10l-7.9 6.1C6.6 42.6 14.6 48 24 48z" />
    </svg>
  );
}

const S = {
  page: {
    minHeight: "100dvh",
    background: "linear-gradient(180deg,#f8fafc 0%,#eef2ff 100%)",
    display: "flex",
    justifyContent: "center",
    alignItems: "flex-start",
    padding: "28px 16px 40px",
    color: "#0f172a",
  },
  card: {
    background: "#fff",
    borderRadius: 18,
    padding: 18,
    boxShadow: "0 1px 2px rgba(15,23,42,.06), 0 8px 24px rgba(15,23,42,.06)",
    border: "1px solid #e2e8f0",
  },
  logo: { width: 64, height: 64, objectFit: "contain", borderRadius: 14, background: "#fff", border: "1px solid #e2e8f0" },
  logoFallback: {
    width: 64, height: 64, borderRadius: 14, margin: "0 auto", display: "flex", alignItems: "center",
    justifyContent: "center", fontSize: 30, background: "#fff", border: "1px solid #e2e8f0",
  },
  title: { fontSize: 22, fontWeight: 700, margin: "10px 0 4px" },
  muted: { fontSize: 14, color: "#64748b", margin: 0, lineHeight: 1.5 },
  label: { fontSize: 13, fontWeight: 600, color: "#334155", margin: "0 0 8px" },
  textarea: {
    width: "100%", boxSizing: "border-box", fontSize: 16, lineHeight: 1.55, padding: 12, borderRadius: 12,
    border: "1px solid #cbd5e1", resize: "vertical", fontFamily: "inherit", color: "#0f172a", background: "#f8fafc",
    transition: "opacity .2s",
  },
  hint: { fontSize: 12, color: "#94a3b8", margin: "6px 0 0" },
  primary: {
    marginTop: 14, width: "100%", display: "flex", alignItems: "center", justifyContent: "center", gap: 10,
    padding: "15px 16px", fontSize: 17, fontWeight: 700, color: "#fff", background: "#1a73e8", border: 0,
    borderRadius: 14, cursor: "pointer", boxShadow: "0 6px 16px rgba(26,115,232,.35)",
  },
  secondary: {
    marginTop: 16, width: "100%", padding: "12px 16px", fontSize: 15, fontWeight: 600, color: "#1a73e8",
    background: "#e8f0fe", border: 0, borderRadius: 12, cursor: "pointer",
  },
  chips: { display: "flex", flexWrap: "wrap", gap: 8 },
  chip: {
    padding: "8px 12px", borderRadius: 999, border: "1px solid #cbd5e1", background: "#fff", fontSize: 14,
    color: "#334155", cursor: "pointer",
  },
  chipOn: {
    padding: "8px 12px", borderRadius: 999, border: "1px solid #1a73e8", background: "#e8f0fe", fontSize: 14,
    color: "#1a73e8", fontWeight: 600, cursor: "pointer",
  },
  steps: { margin: "14px 0 0", paddingLeft: 20, listStyle: "decimal", fontSize: 13, color: "#475569", lineHeight: 1.7 },
  ok: { marginTop: 12, padding: "10px 12px", borderRadius: 10, background: "#ecfdf5", color: "#047857", fontSize: 14 },
  error: { marginTop: 12, padding: "10px 12px", borderRadius: 10, background: "#fef2f2", color: "#b91c1c", fontSize: 14 },
  spinner: {
    width: 32, height: 32, margin: "8px auto 12px", borderRadius: "50%", border: "3px solid #e2e8f0",
    borderTopColor: "#1a73e8", animation: "spin 0.8s linear infinite",
  },
};
