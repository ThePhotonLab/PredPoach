-- Require a second factor for everything.
--
-- Supabase puts the session's assurance level in the JWT: 'aal1' after a
-- password, 'aal2' after a TOTP code. Every permission check in this schema
-- funnels through is_member(), has_role() and can_read_case(), so requiring
-- aal2 there locks every table, view and function at once. A stolen password
-- alone now reads nothing.
--
-- The service role (the ingest function) is unaffected: it never relies on
-- these helpers for its own identity. The ingest function still checks the
-- uploader's case access as the user first, so an aal1 user can't upload.

create function public.mfa_ok()
returns boolean
language sql stable set search_path = ''
as $$
  select coalesce(auth.jwt() ->> 'aal', '') = 'aal2';
$$;

create or replace function public.has_role(p_org uuid, p_roles public.app_role[])
returns boolean
language sql stable security definer set search_path = ''
as $$
  select public.mfa_ok() and exists (
    select 1 from public.memberships m
    where m.org_id = p_org
      and m.user_id = auth.uid()
      and m.active
      and m.role = any (p_roles)
  );
$$;

create or replace function public.is_member(p_org uuid)
returns boolean
language sql stable security definer set search_path = ''
as $$
  select public.mfa_ok() and exists (
    select 1 from public.memberships m
    where m.org_id = p_org and m.user_id = auth.uid() and m.active
  );
$$;

create or replace function public.can_read_case(p_case uuid)
returns boolean
language sql stable security definer set search_path = ''
as $$
  select public.mfa_ok() and exists (
    select 1
      from public.cases c
      join public.memberships m
        on m.org_id = c.org_id and m.user_id = auth.uid() and m.active
     where c.id = p_case
       and (m.role in ('supervisor', 'liaison', 'admin', 'auditor')
            or (m.role = 'operator'
                and (c.assigned_to = auth.uid()
                     or (c.team_id is not null and c.team_id = m.team_id))))
  );
$$;

-- The one policy that checked auth.uid() directly.
drop policy membership_select on public.memberships;
create policy membership_select on public.memberships
  for select to authenticated
  using ((user_id = auth.uid() and public.mfa_ok())
      or public.has_role(org_id, array['admin','supervisor']::public.app_role[]));

revoke execute on function public.mfa_ok() from anon;
