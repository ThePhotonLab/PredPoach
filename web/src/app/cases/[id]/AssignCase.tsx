"use client";

import { useActionState } from "react";
import { assignCase, type ActionResult } from "../actions";

interface Option { id: string; label: string }

export default function AssignCase(props: {
  caseId: string; teams: Option[]; operators: Option[]; teamId: string | null; assignedTo: string | null;
}) {
  const [result, action, pending] = useActionState<ActionResult, FormData>(assignCase, null);
  return (
    <form action={action} className="card stack">
      <h2>Assignment</h2>
      <input type="hidden" name="case_id" value={props.caseId} />
      <label>Team
        <select name="team_id" defaultValue={props.teamId ?? ""}>
          <option value="">No team</option>
          {props.teams.map((t) => <option key={t.id} value={t.id}>{t.label}</option>)}
        </select>
      </label>
      <label>Assigned operator
        <select name="operator_id" defaultValue={props.assignedTo ?? ""}>
          <option value="">Nobody</option>
          {props.operators.map((o) => <option key={o.id} value={o.id}>{o.label}</option>)}
        </select>
      </label>
      <button disabled={pending}>Save assignment</button>
      {result?.error && <p className="error">{result.error}</p>}
      {result?.ok && <p className="success">{result.ok}</p>}
    </form>
  );
}
