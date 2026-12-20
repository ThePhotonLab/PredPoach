"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { supabaseBrowser } from "@/lib/supabase/client";

// Two passes against the ingest-evidence function: a preview (nothing stored)
// to pick the decoy and check the dates, then the real upload.

interface Preview {
  sha256: string;
  participants: string[];
  messages: number;
  media_refs: number;
  first: Array<{ sender_name: string; sent_at: string | null; sent_at_raw: string; body: string }>;
}

const ZONES = [
  "America/New_York", "America/Chicago", "America/Denver", "America/Phoenix",
  "America/Los_Angeles", "America/Anchorage", "Pacific/Honolulu", "UTC",
];

export default function UploadEvidence({ caseId }: { caseId: string }) {
  const router = useRouter();
  const [file, setFile] = useState<File | null>(null);
  const [kind, setKind] = useState("telegram_json");
  const [dateOrder, setDateOrder] = useState("MDY");
  const [timeZone, setTimeZone] = useState(() => Intl.DateTimeFormat().resolvedOptions().timeZone);
  const [decoy, setDecoy] = useState("");
  const [preview, setPreview] = useState<Preview | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);

  async function send(isPreview: boolean) {
    if (!file) return;
    setBusy(true); setError(null); setDone(null);
    try {
      const { data } = await supabaseBrowser().auth.getSession();
      const form = new FormData();
      form.set("file", file);
      form.set("case_id", caseId);
      form.set("kind", kind);
      form.set("decoy_sender", isPreview ? (decoy || "__preview__") : decoy);
      form.set("date_order", dateOrder);
      form.set("time_zone", timeZone);
      if (isPreview) form.set("preview", "true");
      const res = await fetch(`${process.env.NEXT_PUBLIC_SUPABASE_URL}/functions/v1/ingest-evidence`, {
        method: "POST",
        headers: { Authorization: `Bearer ${data.session?.access_token ?? ""}` },
        body: form,
      });
      const body = await res.json();
      if (isPreview) {
        // An unknown decoy name is expected on the first preview; the
        // function still tells us who is in the chat.
        if (body.participants) { setPreview(body); if (!decoy) setDecoy(body.participants[0] ?? ""); }
        else setError(body.error ?? `Preview failed (${res.status})`);
      } else if (res.ok) {
        setDone(`Stored. ${body.messages} messages, SHA-256 ${body.sha256.slice(0, 16)}…`);
        setFile(null); setPreview(null);
        router.refresh();
      } else {
        setError(body.error ?? `Upload failed (${res.status})`);
      }
    } catch {
      setError("Couldn't reach the upload service.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="card stack">
      <h2>Add evidence</h2>
      <p className="small muted">
        Telegram Desktop: Export chat history, format JSON, one chat. WhatsApp: Export chat, <strong>Without media</strong>.
        Photos and videos are refused and never stored.
      </p>
      <div className="row">
        <label>Export type
          <select value={kind} onChange={(e) => { setKind(e.target.value); setPreview(null); }}>
            <option value="telegram_json">Telegram (.json)</option>
            <option value="whatsapp_txt">WhatsApp (.txt)</option>
          </select>
        </label>
        <label>File
          <input type="file" accept={kind === "telegram_json" ? ".json,application/json" : ".txt,text/plain"}
            onChange={(e) => { setFile(e.target.files?.[0] ?? null); setPreview(null); setDecoy(""); }} />
        </label>
      </div>
      {kind === "whatsapp_txt" && (
        <div className="row">
          <label>Phone&apos;s date format
            <select value={dateOrder} onChange={(e) => { setDateOrder(e.target.value); setPreview(null); }}>
              <option value="MDY">Month/Day/Year</option>
              <option value="DMY">Day/Month/Year</option>
            </select>
          </label>
          <label>Phone&apos;s time zone
            <select value={timeZone} onChange={(e) => { setTimeZone(e.target.value); setPreview(null); }}>
              {[...new Set([timeZone, ...ZONES])].map((z) => <option key={z} value={z}>{z}</option>)}
            </select>
          </label>
        </div>
      )}
      <div className="row">
        <button disabled={!file || busy} onClick={() => send(true)}>Preview</button>
      </div>
      {preview && (
        <div className="stack">
          <div className="small">
            {preview.messages} messages · {preview.media_refs} media references (not stored) ·
            SHA-256 <span className="mono">{preview.sha256.slice(0, 16)}…</span>
          </div>
          <label>Which participant is the decoy?
            <select value={decoy} onChange={(e) => setDecoy(e.target.value)}>
              {preview.participants.map((p) => <option key={p} value={p}>{p}</option>)}
            </select>
          </label>
          <div className="small muted">First messages, so you can check the dates look right:</div>
          <ul className="small">
            {preview.first.map((m, i) => (
              <li key={i}>
                <span className="muted">{m.sent_at ? new Date(m.sent_at).toLocaleString() : `unparsed: ${m.sent_at_raw}`}</span>
                {" "}{m.sender_name}: {m.body.slice(0, 80)}
              </li>
            ))}
          </ul>
          <button className="primary" disabled={busy || !decoy} onClick={() => send(false)}>Store as evidence</button>
        </div>
      )}
      {error && <p className="error">{error}</p>}
      {done && <p className="success">{done}</p>}
    </div>
  );
}
