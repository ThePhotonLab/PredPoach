import { redirect } from "next/navigation";
import { supabaseServer } from "./supabase/server";

import type { Role } from "./labels";
export type { Role } from "./labels";

export interface Session {
  userId: string;
  email: string;
  orgId: string;
  orgName: string;
  teamId: string | null;
  role: Role;
}

// The pilot assumes one organization per person; memberships are unique
// per (org, user), so this picks their first active one.
export async function requireSession(): Promise<Session> {
  const supabase = await supabaseServer();
  const { data: userData } = await supabase.auth.getUser();
  if (!userData.user) redirect("/login");

  const { data: m } = await supabase
    .from("memberships")
    .select("org_id, team_id, role, organizations(name)")
    .eq("user_id", userData.user.id)
    .eq("active", true)
    .limit(1)
    .maybeSingle();
  if (!m) redirect("/login?error=no-membership");

  const org = m.organizations as unknown as { name: string } | null;
  return {
    userId: userData.user.id,
    email: userData.user.email ?? "",
    orgId: m.org_id,
    orgName: org?.name ?? "",
    teamId: m.team_id,
    role: m.role as Role,
  };
}

export { ROLE_LABEL, FACT_LABEL, TAG_KINDS, STATUS_LABEL } from "./labels";
