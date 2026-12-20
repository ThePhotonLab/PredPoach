import Link from "next/link";
import { notFound } from "next/navigation";
import { supabaseServer } from "@/lib/supabase/server";
import { FACT_LABEL, requireSession, STATUS_LABEL } from "@/lib/session";
import ChatLog, { type ChatMessage, type ChatTag } from "./ChatLog";
import StatusControls from "./StatusControls";
import UploadEvidence from "./UploadEvidence";
import RevealIdentifiers from "./RevealIdentifiers";
import EvidenceFiles, { type EvidenceFile } from "./EvidenceFiles";
import AssignCase from "./AssignCase";
import HandoffPanel, { type HandoffRow } from "./HandoffPanel";

interface Fact {
  fact: string;
  message_id: number;
  sent_at: string | null;
  sent_at_raw: string;
  sender_side: string;
  sender_name: string;
  excerpt: string;
  note: string;
}

export default async function CasePage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const s = await requireSession();
  const supabase = await supabaseServer();

  const { data: c } = await supabase
    .from("cases")
    .select("id, org_id, team_id, assigned_to, decoy_id, state_code, status, created_at, decoy_accounts(label, platform), teams(name)")
    .eq("id", id)
    .maybeSingle();
  if (!c) notFound();
  const decoy = c.decoy_accounts as unknown as { label: string; platform: string } | null;
  const team = c.teams as unknown as { name: string } | null;

  const [files, messages, tags, retractions, facts] = await Promise.all([
    supabase.from("evidence_files")
      .select("id, seq, kind, original_name, size_bytes, file_sha256, message_count, media_refs, uploaded_at")
      .eq("case_id", id).order("seq"),
    supabase.from("evidence_messages")
      .select("id, file_id, idx, sent_at, sent_at_raw, sender_side, sender_name, body, has_media")
      .eq("case_id", id).order("sent_at", { nullsFirst: false }).order("file_id").order("idx"),
    supabase.from("message_tags").select("id, message_id, kind, note, tagged_by").eq("case_id", id),
    supabase.from("tag_retractions").select("tag_id"),
    supabase.rpc("case_facts", { p_case: id }),
  ]);

  const retracted = new Set((retractions.data ?? []).map((r) => r.tag_id as number));
  const liveTags: ChatTag[] = (tags.data ?? [])
    .filter((t) => !retracted.has(t.id))
    .map((t) => ({ id: t.id, messageId: t.message_id, kind: t.kind, note: t.note, mine: t.tagged_by === s.userId }));

  const isSup = s.role === "supervisor";
  const canWork = c.status === "open" && (isSup || s.role === "operator");
  const canSeeIdentifiers = isSup || s.role === "liaison";
  const canSeeHandoffs = isSup || s.role === "liaison" || s.role === "auditor";
  const handoffs = canSeeHandoffs
    ? ((await supabase.from("handoffs")
        .select("id, agency_name, delivery_method, packet_sha256, packet_size, created_at")
        .eq("case_id", id).order("created_at", { ascending: false })).data ?? []) as HandoffRow[]
    : [];

  let operators: { id: string; label: string }[] = [];
  let teams: { id: string; label: string }[] = [];
  if (isSup) {
    const [ops, ts] = await Promise.all([
      supabase.from("memberships").select("user_id, team_id").eq("role", "operator").eq("active", true),
      supabase.from("teams").select("id, name").order("name"),
    ]);
    operators = (ops.data ?? []).map((o) => ({ id: o.user_id, label: `Operator ${o.user_id.slice(0, 8)}` }));
    teams = (ts.data ?? []).map((t) => ({ id: t.id, label: t.name }));
  }

  return (
    <div className="stack">
      <div className="row" style={{ justifyContent: "space-between" }}>
        <div>
          <div className="small"><Link href="/cases">← Cases</Link></div>
          <h1>{decoy?.label ?? "Case"} <span className="muted small">{decoy?.platform} · {c.state_code}</span></h1>
          <div className="row small">
            <span className={`pill ${c.status}`}>{STATUS_LABEL[c.status]}</span>
            <span className="muted">Team: {team?.name ?? "none"}</span>
            <span className="muted">Opened {new Date(c.created_at).toLocaleString()}</span>
          </div>
        </div>
        <StatusControls caseId={id} status={c.status} role={s.role} />
      </div>

      <div className="grid2">
        <div className="stack">
          <div className="card">
            <h2>Chat log <span className="muted small">read-only · the decoy chats on the platform, not here</span></h2>
            <ChatLog caseId={id} messages={(messages.data ?? []) as ChatMessage[]} tags={liveTags} canTag={canWork} isSupervisor={isSup} />
          </div>
          {canWork && <UploadEvidence caseId={id} />}
        </div>

        <div className="stack">
          <div className="card stack">
            <h2>Facts for agency review</h2>
            {(facts.data as Fact[] | null)?.length ? (
              (facts.data as Fact[]).map((f) => (
                <a key={`${f.fact}-${f.message_id}`} href={`#msg-${f.message_id}`} className="fact" style={{ color: "inherit" }}>
                  <div><strong>{FACT_LABEL[f.fact] ?? f.fact}</strong></div>
                  <div className="who">
                    {f.sender_side === "decoy" ? "Decoy" : f.sender_side === "other" ? "Other party" : "System"}
                    {" · "}{f.sent_at ? new Date(f.sent_at).toLocaleString() : f.sent_at_raw}
                  </div>
                  <div className="small">{f.excerpt}</div>
                  {f.note && <div className="small muted">Note: {f.note}</div>}
                </a>
              ))
            ) : (
              <p className="muted small">No facts yet. Upload evidence and tag messages.</p>
            )}
            <p className="small muted">Facts only. The agency decides which statute applies.</p>
          </div>

          {canSeeHandoffs && (
            <HandoffPanel caseId={id} canBuild={isSup && c.status === "ready_for_review"} handoffs={handoffs} />
          )}
          <EvidenceFiles caseId={id} files={(files.data ?? []) as EvidenceFile[]} />
          {canSeeIdentifiers && <RevealIdentifiers decoyId={c.decoy_id} />}
          {isSup && <AssignCase caseId={id} teams={teams} operators={operators} teamId={c.team_id} assignedTo={c.assigned_to} />}
        </div>
      </div>
    </div>
  );
}
