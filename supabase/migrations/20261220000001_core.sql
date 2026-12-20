-- PredPoach step 1: organizations, roles, state rules, audit log, identifier vault.
--
-- Design rules this file enforces:
--   * Every table has row-level security (RLS) on. No policy = no access.
--   * Roles live in memberships, scoped to an organization, so the same
--     structure works for a team of 3 or a national network of chapters.
--   * State legal rules are global and only change through a reviewed
--     migration (no write policy for any app user).
--   * The audit log is append-only and hash-chained per organization.
--   * Decoy identifiers (handle, phone, photo) have no SELECT policy at all.
--     The only way to read one is reveal_decoy_identifiers(), which checks
--     the caller is a supervisor or liaison and writes an audit entry first.

create extension if not exists pgcrypto with schema extensions;

-- ---------------------------------------------------------------------------
-- Roles
-- ---------------------------------------------------------------------------
create type public.app_role as enum (
  'operator',       -- works cases; sees masked decoy labels only
  'supervisor',     -- approves handoffs; may reveal identifiers
  'liaison',        -- law-enforcement contact; may reveal identifiers
  'admin',          -- manages members and teams; cannot reveal identifiers
  'auditor',        -- reads the audit log; nothing else
  'agency_viewer'   -- read-only access to cases handed to their agency (later step)
);

-- ---------------------------------------------------------------------------
-- Organizations, teams, memberships
-- ---------------------------------------------------------------------------
create table public.organizations (
  id          uuid primary key default gen_random_uuid(),
  name        text not null check (length(trim(name)) > 0),
  created_at  timestamptz not null default now()
);

create table public.teams (
  id          uuid primary key default gen_random_uuid(),
  org_id      uuid not null references public.organizations(id),
  name        text not null check (length(trim(name)) > 0),
  created_at  timestamptz not null default now(),
  unique (org_id, name)
);

create table public.memberships (
  id          uuid primary key default gen_random_uuid(),
  org_id      uuid not null references public.organizations(id),
  team_id     uuid references public.teams(id),
  user_id     uuid not null references auth.users(id),
  role        public.app_role not null,
  active      boolean not null default true,
  created_at  timestamptz not null default now(),
  created_by  uuid references auth.users(id),
  -- one role per person per organization; change it, don't stack it
  unique (org_id, user_id)
);
create index memberships_user_idx on public.memberships (user_id) where active;

-- ---------------------------------------------------------------------------
-- Role helpers (security definer so RLS policies can call them without
-- recursing into memberships' own RLS). search_path is pinned to '' so a
-- caller can't hijack function resolution.
-- ---------------------------------------------------------------------------
create function public.has_role(p_org uuid, p_roles public.app_role[])
returns boolean
language sql stable security definer set search_path = ''
as $$
  select exists (
    select 1 from public.memberships m
    where m.org_id = p_org
      and m.user_id = auth.uid()
      and m.active
      and m.role = any (p_roles)
  );
$$;

create function public.is_member(p_org uuid)
returns boolean
language sql stable security definer set search_path = ''
as $$
  select exists (
    select 1 from public.memberships m
    where m.org_id = p_org and m.user_id = auth.uid() and m.active
  );
$$;

-- ---------------------------------------------------------------------------
-- Audit log: append-only, hash-chained per organization.
-- hash = sha256(prev_hash || canonical row text). Changing or removing any
-- row breaks every hash after it, which verify_audit_chain() detects.
-- ---------------------------------------------------------------------------
create table public.audit_log (
  id          bigint generated always as identity primary key,
  org_id      uuid not null references public.organizations(id),
  actor       uuid,                       -- null = system / migration
  action      text not null,
  target_table text,
  target_id   text,
  detail      jsonb not null default '{}'::jsonb,
  at          timestamptz not null default clock_timestamp(),
  prev_hash   bytea,
  hash        bytea not null
);
create index audit_log_org_idx on public.audit_log (org_id, id);

create function public.audit_row_text(
  p_org uuid, p_actor uuid, p_action text, p_table text, p_target text,
  p_detail jsonb, p_at timestamptz
) returns text
language sql immutable set search_path = ''
as $$
  select concat_ws('|',
    p_org::text, coalesce(p_actor::text, ''), p_action,
    coalesce(p_table, ''), coalesce(p_target, ''),
    p_detail::text, to_char(p_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'));
$$;

create function public.audit_log_chain()
returns trigger
language plpgsql security definer set search_path = ''
as $$
declare
  v_prev bytea;
begin
  -- serialize writers per org so two inserts can't claim the same prev_hash
  perform pg_advisory_xact_lock(hashtextextended(new.org_id::text, 0));
  select a.hash into v_prev
    from public.audit_log a
   where a.org_id = new.org_id
   order by a.id desc
   limit 1;
  new.at := clock_timestamp();
  new.prev_hash := v_prev;
  new.hash := extensions.digest(
    coalesce(v_prev, ''::bytea) ||
    convert_to(public.audit_row_text(new.org_id, new.actor, new.action,
      new.target_table, new.target_id, new.detail, new.at), 'UTF8'),
    'sha256');
  return new;
end;
$$;

create trigger audit_log_chain_bi
  before insert on public.audit_log
  for each row execute function public.audit_log_chain();

create function public.block_mutation()
returns trigger
language plpgsql set search_path = ''
as $$
begin
  raise exception '% is append-only', tg_table_name;
end;
$$;

create trigger audit_log_no_update before update or delete on public.audit_log
  for each row execute function public.block_mutation();
create trigger audit_log_no_truncate before truncate on public.audit_log
  for each statement execute function public.block_mutation();

-- Internal writer, used by other database functions and triggers. Not
-- callable by app users (see revokes at the bottom).
create function public._log_event(
  p_org uuid, p_action text, p_table text default null,
  p_target text default null, p_detail jsonb default '{}'::jsonb
) returns void
language sql security definer set search_path = ''
as $$
  insert into public.audit_log (org_id, actor, action, target_table, target_id, detail, hash)
  values (p_org, auth.uid(), p_action, p_table, p_target, coalesce(p_detail, '{}'::jsonb), ''::bytea);
$$;

-- What app code calls. Members can only write into their own org's log.
create function public.log_event(
  p_org uuid, p_action text, p_table text default null,
  p_target text default null, p_detail jsonb default '{}'::jsonb
) returns void
language plpgsql security definer set search_path = ''
as $$
begin
  if not public.is_member(p_org) then
    raise exception 'not a member of this organization';
  end if;
  perform public._log_event(p_org, p_action, p_table, p_target, p_detail);
end;
$$;

-- Returns the id of the first broken row, or null if the chain is intact.
create function public.verify_audit_chain(p_org uuid)
returns bigint
language plpgsql stable security definer set search_path = ''
as $$
declare
  r record;
  v_prev bytea := null;
  v_expect bytea;
begin
  if not public.has_role(p_org, array['admin','auditor','supervisor']::public.app_role[])
     and auth.uid() is not null then
    raise exception 'not allowed';
  end if;
  for r in select * from public.audit_log where org_id = p_org order by id loop
    v_expect := extensions.digest(
      coalesce(v_prev, ''::bytea) ||
      convert_to(public.audit_row_text(r.org_id, r.actor, r.action,
        r.target_table, r.target_id, r.detail, r.at), 'UTF8'),
      'sha256');
    if r.prev_hash is distinct from v_prev or r.hash <> v_expect then
      return r.id;
    end if;
    v_prev := r.hash;
  end loop;
  return null;
end;
$$;

-- Membership changes are always audited, whoever makes them.
create function public.audit_membership_change()
returns trigger
language plpgsql security definer set search_path = ''
as $$
begin
  perform public._log_event(
    new.org_id,
    case when tg_op = 'INSERT' then 'membership.add' else 'membership.change' end,
    'memberships', new.id::text,
    jsonb_build_object(
      'user_id', new.user_id,
      'role', new.role,
      'active', new.active,
      'old_role', case when tg_op = 'UPDATE' then old.role end,
      'old_active', case when tg_op = 'UPDATE' then old.active end));
  return new;
end;
$$;

create trigger memberships_audit
  after insert or update on public.memberships
  for each row execute function public.audit_membership_change();

-- Memberships are deactivated, never deleted, so history stays readable.
create trigger memberships_no_delete before delete on public.memberships
  for each row execute function public.block_mutation();

-- ---------------------------------------------------------------------------
-- State rules: one versioned row per state per review. Global, not per org.
-- status 'unreviewed' blocks new cases in that state until counsel signs off.
-- ---------------------------------------------------------------------------
create type public.decoy_status as enum (
  'unreviewed',     -- counsel hasn't reviewed: block new cases
  'civilian_ok',    -- counsel says civilian decoys are workable here
  'officer_only',   -- only law enforcement may pose as a minor: route to agency
  'prohibited'      -- don't operate in this state at all
);

create type public.consent_rule as enum ('unknown', 'one_party', 'all_party', 'mixed');

create table public.state_rules (
  id                 uuid primary key default gen_random_uuid(),
  state_code         char(2) not null check (state_code ~ '^[A-Z]{2}$'),
  version            int not null check (version > 0),
  decoy_status       public.decoy_status not null default 'unreviewed',
  recording_consent  public.consent_rule not null default 'unknown',
  age_of_consent     int check (age_of_consent between 14 and 21),
  notes              text not null default '',
  sources            text[] not null default '{}',
  reviewed_by        text,          -- counsel's name, required once reviewed
  reviewed_at        date,
  created_at         timestamptz not null default now(),
  unique (state_code, version),
  check (decoy_status = 'unreviewed' or (reviewed_by is not null and reviewed_at is not null))
);

create view public.current_state_rules
with (security_invoker = true) as
select distinct on (state_code) *
  from public.state_rules
 order by state_code, version desc;

-- What a new case in this state should do: 'team', 'agency_decoy', or 'blocked'.
create function public.case_route(p_state char(2))
returns text
language sql stable set search_path = ''
as $$
  select case coalesce(
    (select decoy_status from public.current_state_rules where state_code = upper(p_state)),
    'unreviewed')
    when 'civilian_ok'  then 'team'
    when 'officer_only' then 'agency_decoy'
    else 'blocked'
  end;
$$;

-- Seed: every state + DC starts unreviewed. Notes record what research has
-- reported so far; none of it is a legal conclusion.
insert into public.state_rules (state_code, version, notes)
select s, 1,
  case s
    when 'IL' then 'Reported (Stateline survey): only officers may pose as a minor. Counsel to confirm.'
    when 'MD' then 'Reported (Stateline survey): only officers may pose as a minor. Counsel to confirm.'
    when 'OH' then 'Reported (Stateline survey): only officers may pose as a minor. No Ohio civilian-decoy ruling found. Counsel to confirm.'
    when 'PA' then 'Reported (Stateline survey): only officers may pose as a minor. Clearfield and Westmoreland county courts reportedly dismissed or suppressed civilian-sting cases. Counsel to confirm.'
    when 'TN' then 'Reported (Stateline survey): only officers may pose as a minor. Counsel to confirm.'
    when 'AZ' then 'Mejak v. Granville (Ariz. 2006): luring statute reportedly does not reach a civilian posing as a minor. Counsel to confirm.'
    when 'IN' then 'Clark v. State (Ind. Ct. App. 2023): private decoy group stayed private; entrapment failed. Counsel to confirm.'
    when 'MI' then 'People v. Jade (Mich. Ct. App. 2024): Supreme Court outcome unconfirmed. Counsel to confirm.'
    else ''
  end
from unnest(array[
  'AL','AK','AZ','AR','CA','CO','CT','DE','DC','FL','GA','HI','ID','IL','IN','IA',
  'KS','KY','LA','ME','MD','MA','MI','MN','MS','MO','MT','NE','NV','NH','NJ','NM',
  'NY','NC','ND','OH','OK','OR','PA','RI','SC','SD','TN','TX','UT','VT','VA','WA',
  'WV','WI','WY'
]) as s;

-- ---------------------------------------------------------------------------
-- Decoy accounts. The masked label is visible to the org; the identifiers
-- sit in a separate table with RLS on and no SELECT policy at all.
-- ---------------------------------------------------------------------------
create table public.decoy_accounts (
  id          uuid primary key default gen_random_uuid(),
  org_id      uuid not null references public.organizations(id),
  team_id     uuid references public.teams(id),
  label       text not null,                -- e.g. 'Decoy 07'
  platform    text not null check (platform in ('telegram','whatsapp','discord')),
  active      boolean not null default true,
  created_at  timestamptz not null default now(),
  unique (org_id, label)
);

create table public.decoy_identifiers (
  decoy_id    uuid primary key references public.decoy_accounts(id),
  handle      text,
  phone       text,
  photo_path  text,                         -- storage path, never the image bytes
  updated_at  timestamptz not null default now()
);

create function public.reveal_decoy_identifiers(p_decoy uuid, p_reason text)
returns table (handle text, phone text, photo_path text)
language plpgsql security definer set search_path = ''
as $$
declare
  v_org uuid;
begin
  select d.org_id into v_org from public.decoy_accounts d where d.id = p_decoy;
  if v_org is null then
    raise exception 'unknown decoy';
  end if;
  if not public.has_role(v_org, array['supervisor','liaison']::public.app_role[]) then
    raise exception 'only supervisors and the liaison may view decoy identifiers';
  end if;
  if p_reason is null or length(trim(p_reason)) < 5 then
    raise exception 'a reason is required to view decoy identifiers';
  end if;
  perform public._log_event(v_org, 'decoy.reveal_identifiers', 'decoy_identifiers',
    p_decoy::text, jsonb_build_object('reason', p_reason));
  return query
    select i.handle, i.phone, i.photo_path
      from public.decoy_identifiers i where i.decoy_id = p_decoy;
end;
$$;

create function public.set_decoy_identifiers(
  p_decoy uuid, p_handle text, p_phone text, p_photo_path text
) returns void
language plpgsql security definer set search_path = ''
as $$
declare
  v_org uuid;
begin
  select d.org_id into v_org from public.decoy_accounts d where d.id = p_decoy;
  if v_org is null or not public.has_role(v_org, array['supervisor','liaison']::public.app_role[]) then
    raise exception 'only supervisors and the liaison may set decoy identifiers';
  end if;
  insert into public.decoy_identifiers (decoy_id, handle, phone, photo_path)
  values (p_decoy, p_handle, p_phone, p_photo_path)
  on conflict (decoy_id) do update
    set handle = excluded.handle, phone = excluded.phone,
        photo_path = excluded.photo_path, updated_at = now();
  perform public._log_event(v_org, 'decoy.set_identifiers', 'decoy_identifiers', p_decoy::text);
end;
$$;

-- ---------------------------------------------------------------------------
-- Row-level security
-- ---------------------------------------------------------------------------
alter table public.organizations     enable row level security;
alter table public.teams             enable row level security;
alter table public.memberships       enable row level security;
alter table public.audit_log         enable row level security;
alter table public.state_rules       enable row level security;
alter table public.decoy_accounts    enable row level security;
alter table public.decoy_identifiers enable row level security;

create policy org_select on public.organizations
  for select to authenticated using (public.is_member(id));

create policy team_select on public.teams
  for select to authenticated using (public.is_member(org_id));
create policy team_admin_write on public.teams
  for all to authenticated
  using (public.has_role(org_id, array['admin']::public.app_role[]))
  with check (public.has_role(org_id, array['admin']::public.app_role[]));

-- People see their own membership; admins and supervisors see the roster.
create policy membership_select on public.memberships
  for select to authenticated
  using (user_id = auth.uid()
      or public.has_role(org_id, array['admin','supervisor']::public.app_role[]));
create policy membership_admin_insert on public.memberships
  for insert to authenticated
  with check (public.has_role(org_id, array['admin']::public.app_role[]));
create policy membership_admin_update on public.memberships
  for update to authenticated
  using (public.has_role(org_id, array['admin']::public.app_role[]))
  with check (public.has_role(org_id, array['admin']::public.app_role[]));

create policy audit_select on public.audit_log
  for select to authenticated
  using (public.has_role(org_id, array['admin','auditor']::public.app_role[]));
-- no insert/update/delete policies: writes only through log_event()

create policy state_rules_read on public.state_rules
  for select to authenticated using (true);
-- no write policies: legal rules change only through a reviewed migration

create policy decoy_select on public.decoy_accounts
  for select to authenticated
  using (public.has_role(org_id, array['operator','supervisor','liaison','admin']::public.app_role[]));
create policy decoy_write on public.decoy_accounts
  for all to authenticated
  using (public.has_role(org_id, array['supervisor','admin']::public.app_role[]))
  with check (public.has_role(org_id, array['supervisor','admin']::public.app_role[]));
-- decoy_identifiers: deliberately no policies. Reads and writes go only
-- through reveal_decoy_identifiers() / set_decoy_identifiers().

-- Supabase grants table privileges to anon/authenticated by default; RLS does
-- the filtering. Belt and braces: take away what no one should ever have.
revoke all on public.audit_log, public.decoy_identifiers from anon, authenticated;
grant select on public.audit_log to authenticated;
revoke all on public.state_rules from anon;
revoke insert, update, delete on public.state_rules from authenticated;
revoke execute on function public.audit_log_chain(), public.audit_membership_change(),
  public._log_event(uuid, text, text, text, jsonb)
  from public, anon, authenticated;
revoke execute on all functions in schema public from anon;
