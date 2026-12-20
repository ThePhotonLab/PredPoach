-- PredPoach step 4: handoff packets.
--
-- A case reaches 'handed_off' only by building a packet. The build-handoff
-- Edge Function re-hashes every stored export, refuses if anything changed,
-- builds the zip (PDF summary, transcript, original exports, SHA256SUMS,
-- manifest), stores it, and calls record_handoff() with the service role.
-- record_handoff() writes the handoff row and moves the case in one step.

create type public.delivery_method as enum ('email', 'axon', 'paper', 'usb');

create table public.handoffs (
  id               uuid primary key default gen_random_uuid(),
  org_id           uuid not null references public.organizations(id),
  case_id          uuid not null references public.cases(id),
  agency_name      text not null check (length(trim(agency_name)) >= 2),
  delivery_method  public.delivery_method not null,
  packet_path      text not null unique,
  packet_sha256    bytea not null check (length(packet_sha256) = 32),
  packet_size      bigint not null check (packet_size > 0),
  manifest         jsonb not null,
  created_by       uuid not null references auth.users(id),
  created_at       timestamptz not null default now()
);
create index handoffs_case_idx on public.handoffs (case_id);

create trigger handoffs_no_update before update or delete on public.handoffs
  for each row execute function public.block_mutation();
create trigger handoffs_no_truncate before truncate on public.handoffs
  for each statement execute function public.block_mutation();

-- Service role only: the caller must be the function that built the packet.
create function public.record_handoff(
  p_actor uuid, p_case uuid, p_agency text, p_method public.delivery_method,
  p_packet_path text, p_packet_sha256_hex text, p_packet_size bigint, p_manifest jsonb
) returns uuid
language plpgsql security definer set search_path = ''
as $$
declare
  v_case record;
  v_id uuid;
begin
  select * into v_case from public.cases where id = p_case for update;
  if v_case.id is null then
    raise exception 'unknown case';
  end if;
  if not exists (
    select 1 from public.memberships m
     where m.org_id = v_case.org_id and m.user_id = p_actor and m.active and m.role = 'supervisor'
  ) then
    raise exception 'only a supervisor of this organization may hand off a case';
  end if;
  if v_case.status <> 'ready_for_review' then
    raise exception 'case must be ready for review to hand off (it is %)', v_case.status;
  end if;
  if p_packet_sha256_hex !~ '^[0-9a-f]{64}$' then
    raise exception 'sha256 must be 64 lowercase hex characters';
  end if;
  if public.verify_evidence_chain(p_case) is not null then
    raise exception 'evidence chain is broken; cannot hand off';
  end if;

  insert into public.handoffs (org_id, case_id, agency_name, delivery_method, packet_path,
    packet_sha256, packet_size, manifest, created_by)
  values (v_case.org_id, p_case, trim(p_agency), p_method, p_packet_path,
    decode(p_packet_sha256_hex, 'hex'), p_packet_size, p_manifest, p_actor)
  returning id into v_id;

  update public.cases set status = 'handed_off' where id = p_case;

  insert into public.audit_log (org_id, actor, action, target_table, target_id, detail, hash)
  values (v_case.org_id, p_actor, 'case.handoff', 'handoffs', v_id::text,
    jsonb_build_object('case_id', p_case, 'agency', trim(p_agency), 'method', p_method,
      'packet_sha256', p_packet_sha256_hex, 'from', v_case.status, 'to', 'handed_off'),
    ''::bytea);
  return v_id;
end;
$$;

-- For the function to log a refused build (e.g. a stored file whose hash no
-- longer matches) as the supervisor who tried.
create function public.log_handoff_refusal(p_actor uuid, p_case uuid, p_reason text, p_detail jsonb)
returns void
language sql security definer set search_path = ''
as $$
  insert into public.audit_log (org_id, actor, action, target_table, target_id, detail, hash)
  select c.org_id, p_actor, 'handoff.refused', 'cases', p_case::text,
         coalesce(p_detail, '{}'::jsonb) || jsonb_build_object('reason', p_reason), ''::bytea
    from public.cases c where c.id = p_case;
$$;

-- Handing off now goes only through record_handoff(). Same transition table
-- as step 3, minus ready_for_review -> handed_off.
create or replace function public.set_case_status(p_case uuid, p_to public.case_status, p_note text)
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
  if p_to = 'handed_off' then
    raise exception 'hand off by building the handoff packet';
  end if;
  v_is_sup := public.has_role(v_case.org_id, array['supervisor']::public.app_role[]);

  v_ok := case
    when v_case.status = 'open' and p_to = 'ready_for_review'
      then public.can_work_case(p_case, auth.uid())
    when v_case.status = 'ready_for_review' and p_to = 'open' then v_is_sup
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

-- Who may see handoff records and download packets: supervisors and the
-- liaison (who delivers them), plus auditors.
alter table public.handoffs enable row level security;
create policy handoffs_select on public.handoffs
  for select to authenticated
  using (public.has_role(org_id, array['supervisor','liaison','auditor']::public.app_role[]));

revoke insert, update, delete, truncate on public.handoffs from anon, authenticated;
revoke all on public.handoffs from anon;
revoke execute on function public.record_handoff(uuid, uuid, text, public.delivery_method, text, text, bigint, jsonb),
  public.log_handoff_refusal(uuid, uuid, text, jsonb)
  from public, anon, authenticated;
grant execute on function public.record_handoff(uuid, uuid, text, public.delivery_method, text, text, bigint, jsonb),
  public.log_handoff_refusal(uuid, uuid, text, jsonb)
  to service_role;
revoke execute on all functions in schema public from anon;

-- Private bucket for packets; only the service role writes. Skipped in tests.
do $$
begin
  if exists (select 1 from pg_namespace where nspname = 'storage') then
    insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
    values ('handoff-packets', 'handoff-packets', false, 104857600, array['application/zip'])
    on conflict (id) do nothing;
  end if;
end $$;
