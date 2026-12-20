-- PredPoach step 3: case workflow, team-scoped case access, message tags,
-- and the "Facts for agency review" panel.
--
-- Facts, not charges: tags record what a message says (age stated, meeting
-- proposed, ...) and point to the exact message. Nothing here names a crime
-- or a statute. The agency decides which statute applies.

-- ---------------------------------------------------------------------------
-- Who can read a case
--   supervisor, liaison, admin, auditor: every case in the org
--   operator: cases on their own team, or assigned to them
-- ---------------------------------------------------------------------------
alter table public.cases add column assigned_to uuid references auth.users(id);

create function public.can_read_case(p_case uuid)
returns boolean
language sql stable security definer set search_path = ''
as $$
  select exists (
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

-- Operators and supervisors who can read the case may work it (tag, upload).
create function public.can_work_case(p_case uuid, p_user uuid)
returns boolean
language sql stable security definer set search_path = ''
as $$
  select exists (
    select 1
      from public.cases c
      join public.memberships m
        on m.org_id = c.org_id and m.user_id = p_user and m.active
     where c.id = p_case
       and (m.role = 'supervisor'
            or (m.role = 'operator'
                and (c.assigned_to = p_user
                     or (c.team_id is not null and c.team_id = m.team_id))))
  );
$$;

-- Replace step 2's org-wide read policies with case-scoped ones.
drop policy case_select on public.cases;
create policy case_select on public.cases
  for select to authenticated using (public.can_read_case(id));

drop policy evidence_files_select on public.evidence_files;
create policy evidence_files_select on public.evidence_files
  for select to authenticated
  using (public.can_read_case(case_id)
         and not public.has_role(org_id, array['admin']::public.app_role[]));

drop policy evidence_messages_select on public.evidence_messages;
create policy evidence_messages_select on public.evidence_messages
  for select to authenticated
  using (public.can_read_case(case_id)
         and not public.has_role(org_id, array['admin']::public.app_role[]));

-- Step 2's register_evidence let any operator in the org add evidence.
-- Tighten it to operators who can work this case.
create or replace function public.register_evidence_guard()
returns trigger
language plpgsql security definer set search_path = ''
as $$
begin
  if not public.can_work_case(new.case_id, new.uploaded_by) then
    raise exception 'uploader is not on this case''s team or assigned to it';
  end if;
  return new;
end;
$$;
create trigger evidence_files_work_guard before insert on public.evidence_files
  for each row execute function public.register_evidence_guard();

-- ---------------------------------------------------------------------------
-- Status steps. Direct UPDATE on cases is revoked (step 2), so every change
-- goes through these functions and is audited.
--   open -> ready_for_review           operator or supervisor working the case
--   ready_for_review -> open           supervisor (sent back with a note)
--   ready_for_review -> handed_off     supervisor (step 4 attaches the packet)
--   open | ready_for_review -> closed  supervisor (dropped, with a reason)
--   handed_off -> closed               supervisor
-- ---------------------------------------------------------------------------
create function public.set_case_status(p_case uuid, p_to public.case_status, p_note text)
returns void
language plpgsql security definer set search_path = ''
as $$
declare
  v_case record;
  v_is_sup boolean;
  v_ok boolean;
begin
  select * into v_case from public.cases where id = p_case for update;
  if v_case.id is null or not public.can_read_case(p_case) then
    raise exception 'case not found';
  end if;
  v_is_sup := public.has_role(v_case.org_id, array['supervisor']::public.app_role[]);

  v_ok := case
    when v_case.status = 'open' and p_to = 'ready_for_review'
      then public.can_work_case(p_case, auth.uid())
    when v_case.status = 'ready_for_review' and p_to in ('open', 'handed_off') then v_is_sup
    when v_case.status in ('open', 'ready_for_review', 'handed_off') and p_to = 'closed' then v_is_sup
    else false
  end;
  if not v_ok then
    raise exception 'not allowed: % -> %', v_case.status, p_to;
  end if;
  if p_to in ('open', 'closed') and (p_note is null or length(trim(p_note)) < 5) then
    raise exception 'a note is required when sending a case back or closing it';
  end if;

  update public.cases set status = p_to where id = p_case;
  perform public._log_event(v_case.org_id, 'case.status', 'cases', p_case::text,
    jsonb_build_object('from', v_case.status, 'to', p_to, 'note', p_note));
end;
$$;

create function public.assign_case(p_case uuid, p_team uuid, p_operator uuid)
returns void
language plpgsql security definer set search_path = ''
as $$
declare
  v_org uuid;
begin
  select org_id into v_org from public.cases where id = p_case;
  if v_org is null or not public.has_role(v_org, array['supervisor']::public.app_role[]) then
    raise exception 'only a supervisor may assign cases';
  end if;
  if p_team is not null and not exists (
      select 1 from public.teams where id = p_team and org_id = v_org) then
    raise exception 'team is not in this organization';
  end if;
  if p_operator is not null and not exists (
      select 1 from public.memberships
       where org_id = v_org and user_id = p_operator and active and role = 'operator') then
    raise exception 'assignee is not an active operator in this organization';
  end if;
  update public.cases set team_id = p_team, assigned_to = p_operator where id = p_case;
  perform public._log_event(v_org, 'case.assign', 'cases', p_case::text,
    jsonb_build_object('team_id', p_team, 'assigned_to', p_operator));
end;
$$;

-- ---------------------------------------------------------------------------
-- Message tags. Append-only: a wrong tag is retracted (with a reason), never
-- deleted, so the record shows what was tagged, by whom, and when.
-- ---------------------------------------------------------------------------
create type public.fact_kind as enum (
  'age_stated',            -- the decoy's stated age appears in this message
  'meeting_proposed',      -- an in-person meeting is proposed
  'app_switch_requested',  -- a move to another app or platform is requested
  'deletion_requested',    -- deleting messages or history is requested
  'image_requested',       -- images are asked for (images are never stored)
  'image_sent'             -- an image was sent (flagged; never stored)
);

create table public.message_tags (
  id          bigint generated always as identity primary key,
  org_id      uuid not null references public.organizations(id),
  case_id     uuid not null references public.cases(id),
  message_id  bigint not null references public.evidence_messages(id),
  kind        public.fact_kind not null,
  note        text not null default '' check (length(note) <= 500),
  tagged_by   uuid not null references auth.users(id),
  tagged_at   timestamptz not null default now()
  -- no unique key: a retracted tag may be re-added later as a new row.
  -- tag_message() allows only one live tag per message and kind.
);
create index message_tags_case_idx on public.message_tags (case_id);

create table public.tag_retractions (
  tag_id        bigint primary key references public.message_tags(id),
  retracted_by  uuid not null references auth.users(id),
  retracted_at  timestamptz not null default now(),
  reason        text not null check (length(trim(reason)) >= 5)
);

create trigger message_tags_no_update before update or delete on public.message_tags
  for each row execute function public.block_mutation();
create trigger tag_retractions_no_update before update or delete on public.tag_retractions
  for each row execute function public.block_mutation();

create function public.tag_message(p_message bigint, p_kind public.fact_kind, p_note text default '')
returns bigint
language plpgsql security definer set search_path = ''
as $$
declare
  v_msg record;
  v_status public.case_status;
  v_id bigint;
begin
  select m.id, m.case_id, m.org_id, m.sender_side into v_msg
    from public.evidence_messages m where m.id = p_message;
  if v_msg.id is null or not public.can_read_case(v_msg.case_id) then
    raise exception 'message not found';
  end if;
  if not public.can_work_case(v_msg.case_id, auth.uid()) then
    raise exception 'only operators and supervisors working this case may tag';
  end if;
  select status into v_status from public.cases where id = v_msg.case_id;
  if v_status <> 'open' then
    raise exception 'tags can only change while the case is open (it is %)', v_status;
  end if;
  if v_msg.sender_side = 'system' then
    raise exception 'system lines cannot be tagged';
  end if;
  perform pg_advisory_xact_lock(p_message);
  if exists (
      select 1 from public.message_tags t
       where t.message_id = p_message and t.kind = p_kind
         and not exists (select 1 from public.tag_retractions r where r.tag_id = t.id)) then
    raise exception 'this message already has that tag';
  end if;

  insert into public.message_tags (org_id, case_id, message_id, kind, note, tagged_by)
  values (v_msg.org_id, v_msg.case_id, p_message, p_kind, coalesce(p_note, ''), auth.uid())
  returning id into v_id;
  perform public._log_event(v_msg.org_id, 'tag.add', 'message_tags', v_id::text,
    jsonb_build_object('message_id', p_message, 'kind', p_kind));
  return v_id;
end;
$$;

create function public.retract_tag(p_tag bigint, p_reason text)
returns void
language plpgsql security definer set search_path = ''
as $$
declare
  v_tag record;
  v_status public.case_status;
begin
  select * into v_tag from public.message_tags where id = p_tag;
  if exists (select 1 from public.tag_retractions where tag_id = p_tag) then
    raise exception 'tag is already retracted';
  end if;
  if v_tag.id is null or not public.can_read_case(v_tag.case_id) then
    raise exception 'tag not found';
  end if;
  if not (v_tag.tagged_by = auth.uid()
          or public.has_role(v_tag.org_id, array['supervisor']::public.app_role[])) then
    raise exception 'only the person who tagged it or a supervisor may retract a tag';
  end if;
  select status into v_status from public.cases where id = v_tag.case_id;
  if v_status <> 'open' then
    raise exception 'tags can only change while the case is open (it is %)', v_status;
  end if;
  insert into public.tag_retractions (tag_id, retracted_by, reason)
  values (p_tag, auth.uid(), p_reason);
  perform public._log_event(v_tag.org_id, 'tag.retract', 'message_tags', p_tag::text,
    jsonb_build_object('reason', p_reason));
end;
$$;

-- ---------------------------------------------------------------------------
-- Facts for agency review: every live tag plus who made first contact, in
-- conversation order, each pointing at its exact message. Chronological by
-- the message's UTC time; messages with no parseable time sort after, by
-- file and position.
-- ---------------------------------------------------------------------------
create function public.case_facts(p_case uuid)
returns table (
  fact          text,
  message_id    bigint,
  file_seq      int,
  idx           int,
  sent_at       timestamptz,
  sent_at_raw   text,
  sender_side   public.sender_side,
  sender_name   text,
  excerpt       text,
  note          text,
  tagged_by     uuid
)
language plpgsql stable security definer set search_path = ''
as $$
#variable_conflict use_column
begin
  if not public.can_read_case(p_case) then
    raise exception 'case not found';
  end if;
  return query
  with ordered as (
    select m.*, f.seq as file_seq,
           row_number() over (order by m.sent_at nulls last, f.seq, m.idx) as pos
      from public.evidence_messages m
      join public.evidence_files f on f.id = m.file_id
     where m.case_id = p_case
  ),
  first_contact as (
    select 'first_contact'::text as fact, o.id, o.file_seq, o.idx, o.sent_at, o.sent_at_raw,
           o.sender_side, o.sender_name,
           case when o.has_media and o.body = '' then '[media: not stored]' else left(o.body, 280) end as excerpt,
           ''::text as note, null::uuid as tagged_by, o.pos
      from ordered o
     where o.sender_side <> 'system'
     order by o.pos
     limit 1
  ),
  tagged as (
    select t.kind::text, o.id, o.file_seq, o.idx, o.sent_at, o.sent_at_raw,
           o.sender_side, o.sender_name,
           case when o.has_media and o.body = '' then '[media: not stored]' else left(o.body, 280) end,
           t.note, t.tagged_by, o.pos
      from public.message_tags t
      join ordered o on o.id = t.message_id
     where t.case_id = p_case
       and not exists (select 1 from public.tag_retractions r where r.tag_id = t.id)
  )
  select x.fact, x.id, x.file_seq, x.idx, x.sent_at, x.sent_at_raw, x.sender_side,
         x.sender_name, x.excerpt, x.note, x.tagged_by
    from (select * from first_contact union all select * from tagged) x
   order by x.pos, x.fact;
end;
$$;

-- ---------------------------------------------------------------------------
-- RLS and grants
-- ---------------------------------------------------------------------------
alter table public.message_tags    enable row level security;
alter table public.tag_retractions enable row level security;

create policy message_tags_select on public.message_tags
  for select to authenticated using (public.can_read_case(case_id));
create policy tag_retractions_select on public.tag_retractions
  for select to authenticated
  using (exists (select 1 from public.message_tags t
                  where t.id = tag_id and public.can_read_case(t.case_id)));

revoke insert, update, delete, truncate on public.message_tags, public.tag_retractions
  from anon, authenticated;
revoke all on public.message_tags, public.tag_retractions from anon;
revoke execute on function public.register_evidence_guard(), public.can_work_case(uuid, uuid)
  from public, anon, authenticated;
revoke execute on all functions in schema public from anon;
