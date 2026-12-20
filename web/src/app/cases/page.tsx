import Link from "next/link";
import { supabaseServer } from "@/lib/supabase/server";
import { requireSession, STATUS_LABEL } from "@/lib/session";
import NewCaseForm from "./NewCaseForm";

interface CaseRow {
  id: string;
  state_code: string;
  status: string;
  created_at: string;
  decoy_accounts: { label: string; platform: string } | null;
  teams: { name: string } | null;
}

export default async function CasesPage() {
  const s = await requireSession();
  const supabase = await supabaseServer();

  const { data } = await supabase
    .from("cases")
    .select("id, state_code, status, created_at, decoy_accounts(label, platform), teams(name)")
    .order("created_at", { ascending: false });
  const cases = (data ?? []) as unknown as CaseRow[];

  const counts = cases.reduce<Record<string, number>>((acc, c) => {
    acc[c.status] = (acc[c.status] ?? 0) + 1;
    return acc;
  }, {});

  let form = null;
  if (s.role === "supervisor") {
    const [decoys, teams, states] = await Promise.all([
      supabase.from("decoy_accounts").select("id, label").eq("active", true).order("label"),
      supabase.from("teams").select("id, name").order("name"),
      supabase.from("current_state_rules").select("state_code").eq("decoy_status", "civilian_ok").order("state_code"),
    ]);
    form = (
      <NewCaseForm
        decoys={(decoys.data ?? []).map((d) => ({ id: d.id, label: d.label }))}
        teams={(teams.data ?? []).map((t) => ({ id: t.id, label: t.name }))}
        states={(states.data ?? []).map((r) => r.state_code)}
      />
    );
  }

  return (
    <div className="stack">
      <div>
        <h1>Cases</h1>
        <div className="row small muted">
          {Object.entries(STATUS_LABEL).map(([k, label]) => (
            <span key={k} className={`pill ${k}`}>{label}: {counts[k] ?? 0}</span>
          ))}
        </div>
      </div>
      {form}
      <div className="card">
        {cases.length === 0 ? (
          <p className="muted">No cases you can see yet.</p>
        ) : (
          <table>
            <thead>
              <tr><th>Decoy</th><th>Platform</th><th>State</th><th>Team</th><th>Status</th><th>Opened</th></tr>
            </thead>
            <tbody>
              {cases.map((c) => (
                <tr key={c.id} className="link">
                  <td><Link href={`/cases/${c.id}`}>{c.decoy_accounts?.label ?? "Unknown decoy"}</Link></td>
                  <td>{c.decoy_accounts?.platform}</td>
                  <td>{c.state_code}</td>
                  <td>{c.teams?.name ?? <span className="muted">none</span>}</td>
                  <td><span className={`pill ${c.status}`}>{STATUS_LABEL[c.status]}</span></td>
                  <td className="small muted">{new Date(c.created_at).toLocaleDateString()}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}
