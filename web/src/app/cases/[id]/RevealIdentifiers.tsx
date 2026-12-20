"use client";

import { useState, useTransition } from "react";
import { revealIdentifiers, type Identifiers } from "../actions";

export default function RevealIdentifiers({ decoyId }: { decoyId: string }) {
  const [reason, setReason] = useState("");
  const [data, setData] = useState<Identifiers | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  return (
    <div className="card stack">
      <h2>Decoy identifiers</h2>
      {data ? (
        <div className="stack small">
          <div>Handle: <span className="mono">{data.handle ?? "—"}</span></div>
          <div>Phone: <span className="mono">{data.phone ?? "—"}</span></div>
          <div>Photo: <span className="mono">{data.photo_path ?? "—"}</span></div>
          <button onClick={() => setData(null)}>Hide</button>
        </div>
      ) : (
        <>
          <p className="small muted">Supervisors and the liaison only. Each view is logged with your reason.</p>
          <input placeholder="Reason for viewing" value={reason} onChange={(e) => setReason(e.target.value)} />
          <button disabled={pending || reason.trim().length < 5} onClick={() => start(async () => {
            const r = await revealIdentifiers(decoyId, reason);
            if (r.error) setError(r.error); else { setData(r.data!); setReason(""); setError(null); }
          })}>Show identifiers</button>
          {error && <p className="error">{error}</p>}
        </>
      )}
    </div>
  );
}
