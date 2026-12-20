"use client";

import { useState, useTransition } from "react";
import { FACT_LABEL, TAG_KINDS } from "@/lib/labels";
import { retractTag, tagMessage } from "../actions";

export interface ChatMessage {
  id: number;
  file_id: string;
  idx: number;
  sent_at: string | null;
  sent_at_raw: string;
  sender_side: "decoy" | "other" | "system";
  sender_name: string;
  body: string;
  has_media: boolean;
}

export interface ChatTag { id: number; messageId: number; kind: string; note: string; mine: boolean }

export default function ChatLog(props: {
  caseId: string; messages: ChatMessage[]; tags: ChatTag[]; canTag: boolean; isSupervisor: boolean;
}) {
  const [openFor, setOpenFor] = useState<number | null>(null);
  if (props.messages.length === 0) return <p className="muted small">No evidence uploaded yet.</p>;
  return (
    <div className="chat">
      {props.messages.map((m) => {
        const tags = props.tags.filter((t) => t.messageId === m.id);
        return (
          <div key={m.id} id={`msg-${m.id}`} className={`msg ${m.sender_side}`}>
            <div className="meta">
              <span>{m.sender_side === "system" ? "System" : m.sender_name}</span>
              <span title={`As exported: ${m.sent_at_raw}`}>
                {m.sent_at ? new Date(m.sent_at).toLocaleString() : m.sent_at_raw}
              </span>
            </div>
            <div className="body">
              {m.body}
              {m.has_media && <div className="media">[media referenced here: not stored]</div>}
            </div>
            {tags.length > 0 && (
              <div className="tags">
                {tags.map((t) => (
                  <TagChip key={t.id} caseId={props.caseId} tag={t}
                    canRetract={props.canTag && (t.mine || props.isSupervisor)} />
                ))}
              </div>
            )}
            {props.canTag && m.sender_side !== "system" && (
              openFor === m.id
                ? <TagForm caseId={props.caseId} messageId={m.id} onDone={() => setOpenFor(null)} />
                : <button className="small" style={{ marginTop: 4, padding: "1px 8px" }} onClick={() => setOpenFor(m.id)}>Tag</button>
            )}
          </div>
        );
      })}
    </div>
  );
}

function TagForm({ caseId, messageId, onDone }: { caseId: string; messageId: number; onDone: () => void }) {
  const [kind, setKind] = useState<string>(TAG_KINDS[0]);
  const [note, setNote] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  return (
    <div className="stack" style={{ marginTop: 6, gap: 6 }}>
      <div className="row">
        <select value={kind} onChange={(e) => setKind(e.target.value)}>
          {TAG_KINDS.map((k) => <option key={k} value={k}>{FACT_LABEL[k]}</option>)}
        </select>
        <input placeholder="Neutral note (optional)" value={note} maxLength={500} onChange={(e) => setNote(e.target.value)} />
      </div>
      <div className="row">
        <button className="primary" disabled={pending} onClick={() => start(async () => {
          const r = await tagMessage(caseId, messageId, kind, note);
          if (r?.error) setError(r.error); else onDone();
        })}>Save tag</button>
        <button onClick={onDone}>Cancel</button>
      </div>
      <span className="small muted">Describe what the message says, not what crime it might be.</span>
      {error && <span className="error">{error}</span>}
    </div>
  );
}

function TagChip({ caseId, tag, canRetract }: { caseId: string; tag: ChatTag; canRetract: boolean }) {
  const [retracting, setRetracting] = useState(false);
  const [reason, setReason] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  return (
    <span className="tag" title={tag.note || undefined}>
      {FACT_LABEL[tag.kind] ?? tag.kind}
      {canRetract && !retracting && (
        <button style={{ marginLeft: 4, padding: "0 4px", fontSize: 11 }} onClick={() => setRetracting(true)}>retract</button>
      )}
      {retracting && (
        <span className="row" style={{ marginTop: 4 }}>
          <input placeholder="Reason (required)" value={reason} onChange={(e) => setReason(e.target.value)} />
          <button className="danger" disabled={pending || reason.trim().length < 5} onClick={() => start(async () => {
            const r = await retractTag(caseId, tag.id, reason);
            if (r?.error) setError(r.error);
          })}>Retract</button>
          <button onClick={() => setRetracting(false)}>Cancel</button>
          {error && <span className="error">{error}</span>}
        </span>
      )}
    </span>
  );
}
