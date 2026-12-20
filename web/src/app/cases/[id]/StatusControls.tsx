"use client";

import { useActionState, useState } from "react";
import { setStatus, type ActionResult } from "../actions";
import type { Role } from "@/lib/labels";

// Shows only the moves this role can make from this status. The database
// enforces the same table (set_case_status), so this is convenience, not security.
const MOVES: Array<{ from: string; to: string; label: string; roles: Role[]; note: boolean; primary?: boolean }> = [
  { from: "open", to: "ready_for_review", label: "Send for review", roles: ["operator", "supervisor"], note: false, primary: true },
  { from: "ready_for_review", to: "open", label: "Send back", roles: ["supervisor"], note: true },
  { from: "ready_for_review", to: "handed_off", label: "Approve and hand off", roles: ["supervisor"], note: false, primary: true },
  { from: "open", to: "closed", label: "Close", roles: ["supervisor"], note: true },
  { from: "ready_for_review", to: "closed", label: "Close", roles: ["supervisor"], note: true },
  { from: "handed_off", to: "closed", label: "Close", roles: ["supervisor"], note: true },
];

export default function StatusControls({ caseId, status, role }: { caseId: string; status: string; role: Role }) {
  const moves = MOVES.filter((m) => m.from === status && m.roles.includes(role));
  const [chosen, setChosen] = useState<string | null>(null);
  const [result, action, pending] = useActionState<ActionResult, FormData>(setStatus, null);
  if (moves.length === 0) return null;
  const move = moves.find((m) => m.to === chosen);
  return (
    <form action={action} className="stack" style={{ alignItems: "flex-end", gap: 6 }}>
      <input type="hidden" name="case_id" value={caseId} />
      <div className="row">
        {moves.map((m) => (
          <button key={m.to} type={m.note ? "button" : "submit"} name="to" value={m.to}
            className={m.primary ? "primary" : m.to === "closed" ? "danger" : ""}
            disabled={pending} onClick={() => setChosen(m.note ? m.to : null)}>
            {m.label}
          </button>
        ))}
      </div>
      {move?.note && (
        <div className="row">
          <input type="hidden" name="to" value={move.to} />
          <input name="note" placeholder="Note (required)" required minLength={5} style={{ width: 260 }} />
          <button type="submit" disabled={pending}>Confirm: {move.label}</button>
        </div>
      )}
      {result?.error && <span className="error">{result.error}</span>}
    </form>
  );
}
