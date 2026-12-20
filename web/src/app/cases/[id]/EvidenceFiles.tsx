"use client";

import { useState, useTransition } from "react";
import { verifyChain } from "../actions";

export interface EvidenceFile {
  id: string;
  seq: number;
  kind: string;
  original_name: string;
  size_bytes: number;
  file_sha256: string; // bytea comes back as "\x…" hex
  message_count: number;
  media_refs: number;
  uploaded_at: string;
}

const hex = (b: string) => b.replace(/^\\x/, "");

export default function EvidenceFiles({ caseId, files }: { caseId: string; files: EvidenceFile[] }) {
  const [result, setResult] = useState<string | null>(null);
  const [pending, start] = useTransition();
  return (
    <div className="card stack">
      <h2>Evidence files</h2>
      {files.length === 0 && <p className="muted small">None yet.</p>}
      {files.map((f) => (
        <div key={f.id} className="small">
          <div><strong>#{f.seq}</strong> {f.original_name} <span className="muted">({f.message_count} messages)</span></div>
          <div className="mono muted">SHA-256 {hex(f.file_sha256)}</div>
          <div className="muted">{new Date(f.uploaded_at).toLocaleString()}{f.media_refs > 0 && ` · ${f.media_refs} media references, not stored`}</div>
        </div>
      ))}
      {files.length > 0 && (
        <button disabled={pending} onClick={() => start(async () => {
          const r = await verifyChain(caseId);
          setResult(r.error ? `Error: ${r.error}` : r.brokenAt == null
            ? "Chain intact: no file or message has changed since upload."
            : `Chain broken at file #${r.brokenAt}. Report this to a supervisor now.`);
        })}>Verify evidence chain</button>
      )}
      {result && <p className={result.startsWith("Chain intact") ? "success" : "error"}>{result}</p>}
    </div>
  );
}
