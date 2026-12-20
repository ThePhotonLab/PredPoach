"use client";

import { useActionState } from "react";
import { createCase, type ActionResult } from "./actions";

interface Option { id: string; label: string }

export default function NewCaseForm(props: { decoys: Option[]; teams: Option[]; states: string[] }) {
  const [result, action, pending] = useActionState<ActionResult, FormData>(createCase, null);
  return (
    <form action={action} className="card stack">
      <h2>Open a case</h2>
      <div className="row">
        <label>Decoy
          <select name="decoy_id" required>
            {props.decoys.map((d) => <option key={d.id} value={d.id}>{d.label}</option>)}
          </select>
        </label>
        <label>State
          <select name="state_code" required>
            {props.states.map((s) => <option key={s} value={s}>{s}</option>)}
          </select>
        </label>
        <label>Team
          <select name="team_id">
            <option value="">No team</option>
            {props.teams.map((t) => <option key={t.id} value={t.id}>{t.label}</option>)}
          </select>
        </label>
        <button className="primary" disabled={pending} style={{ alignSelf: "end" }}>Open case</button>
      </div>
      <p className="muted small">
        Only states counsel has cleared for team-run decoys are listed. Officer-only states route to an agency decoy.
      </p>
      {result?.error && <p className="error">{result.error}</p>}
    </form>
  );
}
