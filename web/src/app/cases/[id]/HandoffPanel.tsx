"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { supabaseBrowser } from "@/lib/supabase/client";

export interface HandoffRow {
  id: string;
  agency_name: string;
  delivery_method: string;
  packet_sha256: string;
  packet_size: number;
  created_at: string;
}

const METHOD_LABEL: Record<string, string> = { email: "Email (secure link)", axon: "Axon upload", paper: "Paper", usb: "USB drive" };
const hex = (b: string) => b.replace(/^\\x/, "");

async function callFunction(payload: Record<string, unknown>) {
  const { data } = await supabaseBrowser().auth.getSession();
  const res = await fetch(`${process.env.NEXT_PUBLIC_SUPABASE_URL}/functions/v1/build-handoff`, {
    method: "POST",
    headers: { Authorization: `Bearer ${data.session?.access_token ?? ""}`, "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  return { ok: res.ok, status: res.status, body: await res.json().catch(() => ({})) };
}

export default function HandoffPanel(props: { caseId: string; canBuild: boolean; handoffs: HandoffRow[] }) {
  const router = useRouter();
  const [agency, setAgency] = useState("");
  const [method, setMethod] = useState("email");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [link, setLink] = useState<{ url: string; sha256: string } | null>(null);

  async function build() {
    setBusy(true); setError(null);
    try {
      const r = await callFunction({ case_id: props.caseId, agency_name: agency, delivery_method: method });
      if (!r.ok) { setError(r.body.error ?? `Failed (${r.status})`); return; }
      setLink({ url: r.body.url, sha256: r.body.sha256 });
      router.refresh();
    } catch {
      setError("Couldn't reach the packet service.");
    } finally {
      setBusy(false);
    }
  }

  async function download(id: string) {
    setError(null);
    const r = await callFunction({ action: "download", handoff_id: id });
    if (!r.ok) { setError(r.body.error ?? `Failed (${r.status})`); return; }
    window.location.assign(r.body.url);
  }

  if (!props.canBuild && props.handoffs.length === 0) return null;
  return (
    <div className="card stack">
      <h2>Handoff packet</h2>
      {props.canBuild && (
        <>
          <p className="small muted">
            Re-checks every stored export against its upload hash, then builds one zip: PDF summary, transcript,
            the original exports, a manifest and SHA256SUMS. Building it marks the case handed off.
          </p>
          <label>Agency<input value={agency} onChange={(e) => setAgency(e.target.value)} placeholder="e.g. County Sheriff ICAC unit" /></label>
          <label>Delivery
            <select value={method} onChange={(e) => setMethod(e.target.value)}>
              {Object.entries(METHOD_LABEL).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
            </select>
          </label>
          <button className="primary" disabled={busy || agency.trim().length < 2} onClick={build}>
            {busy ? "Checking and building…" : "Build packet and hand off"}
          </button>
        </>
      )}
      {link && (
        <p className="success small">
          Built. <a href={link.url}>Download the packet</a> (link works for 10 minutes).
          SHA-256 <span className="mono">{link.sha256}</span>
        </p>
      )}
      {props.handoffs.map((h) => (
        <div key={h.id} className="small">
          <div><strong>{h.agency_name}</strong> · {METHOD_LABEL[h.delivery_method] ?? h.delivery_method} · {new Date(h.created_at).toLocaleString()}</div>
          <div className="mono muted">SHA-256 {hex(h.packet_sha256)} · {(h.packet_size / 1024).toFixed(1)} KB</div>
          <button onClick={() => download(h.id)}>Download</button>
        </div>
      ))}
      {props.handoffs.length > 0 && (
        <p className="small muted">Send the SHA-256 to the agency separately (by phone or a different email) so they can confirm the file they got is this one.</p>
      )}
      {error && <p className="error">{error}</p>}
    </div>
  );
}
