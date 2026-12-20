"use server";

// Server actions. Each one calls a database function as the signed-in user;
// the database decides whether the user may do it. Nothing here re-implements
// a permission check, so the UI can't drift from the rules.

import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { supabaseServer } from "@/lib/supabase/server";
import { requireSession } from "@/lib/session";

export type ActionResult = { error?: string; ok?: string } | null;

export async function createCase(_prev: ActionResult, form: FormData): Promise<ActionResult> {
  const s = await requireSession();
  const supabase = await supabaseServer();
  const teamId = String(form.get("team_id") ?? "") || null;
  const { data, error } = await supabase
    .from("cases")
    .insert({
      org_id: s.orgId,
      team_id: teamId,
      decoy_id: String(form.get("decoy_id") ?? ""),
      state_code: String(form.get("state_code") ?? "").toUpperCase(),
    })
    .select("id")
    .single();
  if (error) return { error: error.message };
  redirect(`/cases/${data.id}`);
}

export async function tagMessage(caseId: string, messageId: number, kind: string, note: string): Promise<ActionResult> {
  const supabase = await supabaseServer();
  const { error } = await supabase.rpc("tag_message", { p_message: messageId, p_kind: kind, p_note: note });
  if (error) return { error: error.message };
  revalidatePath(`/cases/${caseId}`);
  return { ok: "Tagged" };
}

export async function retractTag(caseId: string, tagId: number, reason: string): Promise<ActionResult> {
  const supabase = await supabaseServer();
  const { error } = await supabase.rpc("retract_tag", { p_tag: tagId, p_reason: reason });
  if (error) return { error: error.message };
  revalidatePath(`/cases/${caseId}`);
  return { ok: "Retracted" };
}

export async function setStatus(_prev: ActionResult, form: FormData): Promise<ActionResult> {
  const caseId = String(form.get("case_id"));
  const supabase = await supabaseServer();
  const { error } = await supabase.rpc("set_case_status", {
    p_case: caseId,
    p_to: String(form.get("to")),
    p_note: String(form.get("note") ?? "") || null,
  });
  if (error) return { error: error.message };
  revalidatePath(`/cases/${caseId}`);
  revalidatePath("/cases");
  return { ok: "Status updated" };
}

export async function assignCase(_prev: ActionResult, form: FormData): Promise<ActionResult> {
  const caseId = String(form.get("case_id"));
  const supabase = await supabaseServer();
  const { error } = await supabase.rpc("assign_case", {
    p_case: caseId,
    p_team: String(form.get("team_id") ?? "") || null,
    p_operator: String(form.get("operator_id") ?? "") || null,
  });
  if (error) return { error: error.message };
  revalidatePath(`/cases/${caseId}`);
  return { ok: "Assignment saved" };
}

export interface Identifiers { handle: string | null; phone: string | null; photo_path: string | null }

export async function revealIdentifiers(decoyId: string, reason: string): Promise<{ error?: string; data?: Identifiers }> {
  const supabase = await supabaseServer();
  const { data, error } = await supabase.rpc("reveal_decoy_identifiers", { p_decoy: decoyId, p_reason: reason });
  if (error) return { error: error.message };
  const row = (data as Identifiers[] | null)?.[0];
  return { data: row ?? { handle: null, phone: null, photo_path: null } };
}

export async function verifyChain(caseId: string): Promise<{ error?: string; brokenAt?: number | null }> {
  const supabase = await supabaseServer();
  const { data, error } = await supabase.rpc("verify_evidence_chain", { p_case: caseId });
  if (error) return { error: error.message };
  return { brokenAt: data as number | null };
}
