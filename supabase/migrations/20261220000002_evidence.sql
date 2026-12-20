-- PredPoach step 2: cases (minimal), evidence files, parsed messages,
-- and a per-case evidence hash chain.
--
-- How evidence gets in:
--   1. An operator uploads a platform chat export to the ingest-evidence
--      Edge Function.
--   2. The function hashes the raw bytes (SHA-256), refuses media, stores the
--      file write-once, parses it, and calls register_evidence() with the
--      service role.
--   3. register_evidence() checks the operator's role, appends the file to the
--      case's hash chain, and inserts the parsed messages. Nothing can edit or
--      delete any of it afterward.
--
-- register_evidence() is NOT callable by app users. If it were, an operator
-- could register a hash that doesn't match the stored file. Only the server
-- that actually read the bytes may vouch for the hash.

-- ---------------------------------------------------------------------------
-- Cases (just enough for evidence to hang on; step 3 builds the workflow)
-- ---------------------------------------------------------------------------
create type public.case_status as enum ('open', 'ready_for_review', 'handed_off', 'closed');

create table public.cases (
  id          uuid primary key default gen_random_uuid(),
  org_id      uuid not null references public.organizations(id),
  team_id     uuid references public.teams(id),
  decoy_id    uuid not null references public.decoy_accounts(id),
  state_code  char(2) not null check (state_code ~ '^[A-Z]{2}$'),
  status      public.case_status not null default 'open',
  created_by  uuid references auth.users(id),
  created_at  timestamptz not null default now()
);
create index cases_org_idx on public.cases (org_id);

-- A case can only open where the state rules say the team may operate.
create function public.cases_check_route()
returns trigger
language plpgsql security definer set search_path = ''
as $$
declare
  v_route text := public.case_route(new.state_code);
  v_decoy_org uuid;
begin
  if v_route <> 'team' then
    raise exception 'cannot open a team case in %: route is %', new.state_code, v_route;
  end if;
  select org_id into v_decoy_org from public.decoy_accounts where id = new.decoy_id;
  if v_decoy_org is distinct from new.org_id then
    raise exception 'decoy belongs to a different organization';
  end if;
  new.created_by := coalesce(auth.uid(), new.created_by);
  perform public._log_event(new.org_id, 'case.open', 'cases', new.id::text,
    jsonb_build_object('state', new.state_code, 'decoy_id', new.decoy_id));
  return new;
end;
$$;

create trigger cases_check_route_bi before insert on public.cases
  for each row execute function public.cases_check_route();

-- ---------------------------------------------------------------------------
-- Evidence files: one row per uploaded export, append-only, hash-chained.
-- chain_hash = sha256(prev_chain_hash || canonical row), where the row
-- includes the raw file's SHA-256 AND a digest of every parsed message. So
-- editing the stored file, a file's metadata, or any parsed message breaks
-- the chain from that point on.
-- ---------------------------------------------------------------------------
create type public.export_kind as enum ('telegram_json', 'whatsapp_txt');

create table public.evidence_files (
  id             uuid primary key default gen_random_uuid(),
  org_id         uuid not null references public.organizations(id),
  case_id        uuid not null references public.cases(id),
  seq            int not null check (seq > 0),
  kind           public.export_kind not null,
  storage_path   text not null unique,
  original_name  text not null,
  size_bytes     bigint not null check (size_bytes > 0),
  file_sha256    bytea not null check (length(file_sha256) = 32),
  decoy_sender   text not null,              -- which participant is the decoy, as named in the export
  message_count  int not null check (message_count >= 0),
  messages_sha256 bytea not null check (length(messages_sha256) = 32), -- digest of the parsed messages
  media_refs     int not null default 0,     -- media the export referenced; never stored
  uploaded_by    uuid not null references auth.users(id),
  uploaded_at    timestamptz not null default clock_timestamp(),
  prev_hash      bytea,
  chain_hash     bytea not null,
  -- RFC 3161 timestamp tokens come in a later step, in their own table,
  -- because this one can never be updated.
  unique (case_id, seq),
  unique (case_id, file_sha256)              -- same file twice in one case is a mistake
);

-- Canonical text is a JSON array, so a value containing a separator
-- character can't be confused with two values.
create function public.evidence_row_text(
  p_case uuid, p_seq int, p_kind public.export_kind, p_path text, p_name text,
  p_size bigint, p_sha bytea, p_decoy text, p_count int, p_msgs_sha bytea,
  p_media int, p_by uuid, p_at timestamptz
) returns text
language sql immutable set search_path = ''
as $$
  select jsonb_build_array(p_case, p_seq, p_kind, p_path, p_name, p_size,
    encode(p_sha, 'hex'), p_decoy, p_count, encode(p_msgs_sha, 'hex'), p_media, p_by,
    to_char(p_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'))::text;
$$;

-- Parsed messages: what the case view reads. Each row points to its source
-- file (and so to that file's hash) and its position in the export.
create type public.sender_side as enum ('decoy', 'other', 'system');

create table public.evidence_messages (
  id             bigint generated always as identity primary key,
  org_id         uuid not null references public.organizations(id),
  case_id        uuid not null references public.cases(id),
  -- deferred so register_evidence can insert messages first, digest them,
  -- then insert the file row that carries the digest
  file_id        uuid not null references public.evidence_files(id) deferrable initially deferred,
  idx            int not null check (idx >= 0),   -- position in the export
  platform_id    text,                            -- Telegram message id, if any
  sent_at        timestamptz,                     -- null if the export's timestamp couldn't be parsed
  sent_at_raw    text not null,                   -- exactly as the export wrote it
  sender_side    public.sender_side not null,
  sender_name    text not null,
  body           text not null default '',
  has_media      boolean not null default false,  -- media was referenced here; not stored
  unique (file_id, idx)
);
-- sha256 over every parsed message of one file, in order
create function public.messages_digest(p_file uuid)
returns bytea
language sql stable security definer set search_path = ''
as $$
  select extensions.digest(coalesce(string_agg(
    jsonb_build_array(m.idx, m.platform_id,
      to_char(m.sent_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
      m.sent_at_raw, m.sender_side, m.sender_name, m.body, m.has_media)::text,
    E'\n' order by m.idx), ''), 'sha256')
  from public.evidence_messages m where m.file_id = p_file;
$$;

create index evidence_messages_case_idx on public.evidence_messages (case_id, file_id, idx);

create trigger evidence_files_no_update before update or delete on public.evidence_files
  for each row execute function public.block_mutation();
create trigger evidence_files_no_truncate before truncate on public.evidence_files
  for each statement execute function public.block_mutation();
create trigger evidence_messages_no_update before update or delete on public.evidence_messages
  for each row execute function public.block_mutation();
create trigger evidence_messages_no_truncate before truncate on public.evidence_messages
  for each statement execute function public.block_mutation();

-- ---------------------------------------------------------------------------
-- register_evidence: service role only. p_messages is a JSON array of
-- {idx, platform_id, sent_at, sent_at_raw, sender_side, sender_name, body, has_media}
-- ---------------------------------------------------------------------------
create function public.register_evidence(
  p_actor uuid, p_case uuid, p_kind public.export_kind, p_storage_path text,
  p_original_name text, p_size bigint, p_sha256_hex text, p_decoy_sender text,
  p_media_refs int, p_messages jsonb
) returns uuid
language plpgsql security definer set search_path = ''
as $$
declare
  v_case record;
  v_prev bytea;
  v_seq int;
  v_sha bytea;
  v_at timestamptz := clock_timestamp();
  v_id uuid := gen_random_uuid();
  v_count int;
  v_msgs_sha bytea;
begin
  select * into v_case from public.cases where id = p_case;
  if v_case.id is null then
    raise exception 'unknown case';
  end if;
  if v_case.status not in ('open', 'ready_for_review') then
    raise exception 'case is % and no longer takes evidence', v_case.status;
  end if;
  if not exists (
    select 1 from public.memberships m
     where m.org_id = v_case.org_id and m.user_id = p_actor and m.active
       and m.role in ('operator', 'supervisor')
  ) then
    raise exception 'only operators and supervisors of this organization may add evidence';
  end if;
  if p_sha256_hex !~ '^[0-9a-f]{64}$' then
    raise exception 'sha256 must be 64 lowercase hex characters';
  end if;
  if jsonb_typeof(p_messages) <> 'array' then
    raise exception 'messages must be a JSON array';
  end if;
  v_sha := decode(p_sha256_hex, 'hex');
  v_count := jsonb_array_length(p_messages);

  -- one writer per case at a time, so the chain can't fork
  perform pg_advisory_xact_lock(hashtextextended(p_case::text, 1));
  select f.chain_hash, f.seq into v_prev, v_seq
    from public.evidence_files f where f.case_id = p_case
   order by f.seq desc limit 1;
  v_seq := coalesce(v_seq, 0) + 1;

  insert into public.evidence_messages (
    org_id, case_id, file_id, idx, platform_id, sent_at, sent_at_raw,
    sender_side, sender_name, body, has_media)
  select v_case.org_id, p_case, v_id,
         (m->>'idx')::int,
         m->>'platform_id',
         (m->>'sent_at')::timestamptz,
         coalesce(m->>'sent_at_raw', ''),
         (m->>'sender_side')::public.sender_side,
         coalesce(m->>'sender_name', ''),
         coalesce(m->>'body', ''),
         coalesce((m->>'has_media')::boolean, false)
    from jsonb_array_elements(p_messages) as m;

  v_msgs_sha := public.messages_digest(v_id);

  insert into public.evidence_files (
    id, org_id, case_id, seq, kind, storage_path, original_name, size_bytes,
    file_sha256, decoy_sender, message_count, messages_sha256, media_refs, uploaded_by,
    uploaded_at, prev_hash, chain_hash)
  values (
    v_id, v_case.org_id, p_case, v_seq, p_kind, p_storage_path, p_original_name,
    p_size, v_sha, p_decoy_sender, v_count, v_msgs_sha, coalesce(p_media_refs, 0), p_actor,
    v_at, v_prev,
    extensions.digest(
      coalesce(v_prev, ''::bytea) ||
      convert_to(public.evidence_row_text(p_case, v_seq, p_kind, p_storage_path,
        p_original_name, p_size, v_sha, p_decoy_sender, v_count, v_msgs_sha,
        coalesce(p_media_refs, 0), p_actor, v_at), 'UTF8'),
      'sha256'));

  -- logged as the operator who uploaded, not as the service role
  insert into public.audit_log (org_id, actor, action, target_table, target_id, detail, hash)
  values (v_case.org_id, p_actor, 'evidence.register', 'evidence_files', v_id::text,
    jsonb_build_object('case_id', p_case, 'seq', v_seq, 'sha256', p_sha256_hex,
      'messages', v_count, 'media_refs', coalesce(p_media_refs, 0)), ''::bytea);
  return v_id;
end;
$$;

-- Returns the seq of the first broken file in the case's chain, or null.
create function public.verify_evidence_chain(p_case uuid)
returns int
language plpgsql stable security definer set search_path = ''
as $$
declare
  r record;
  v_org uuid;
  v_prev bytea := null;
  v_expect bytea;
begin
  select org_id into v_org from public.cases where id = p_case;
  if auth.uid() is not null and not public.has_role(v_org,
      array['operator','supervisor','liaison','auditor']::public.app_role[]) then
    raise exception 'not allowed';
  end if;
  for r in select * from public.evidence_files where case_id = p_case order by seq loop
    v_expect := extensions.digest(
      coalesce(v_prev, ''::bytea) ||
      convert_to(public.evidence_row_text(r.case_id, r.seq, r.kind, r.storage_path,
        r.original_name, r.size_bytes, r.file_sha256, r.decoy_sender, r.message_count,
        r.messages_sha256, r.media_refs, r.uploaded_by, r.uploaded_at), 'UTF8'),
      'sha256');
    if r.prev_hash is distinct from v_prev or r.chain_hash <> v_expect
       or r.messages_sha256 <> public.messages_digest(r.id)
       or r.message_count <> (select count(*) from public.evidence_messages m where m.file_id = r.id) then
      return r.seq;
    end if;
    v_prev := r.chain_hash;
  end loop;
  return null;
end;
$$;

-- ---------------------------------------------------------------------------
-- Row-level security
-- ---------------------------------------------------------------------------
alter table public.cases             enable row level security;
alter table public.evidence_files    enable row level security;
alter table public.evidence_messages enable row level security;

create policy case_select on public.cases
  for select to authenticated
  using (public.has_role(org_id, array['operator','supervisor','liaison','admin','auditor']::public.app_role[]));
create policy case_insert on public.cases
  for insert to authenticated
  with check (public.has_role(org_id, array['supervisor']::public.app_role[]));

create policy evidence_files_select on public.evidence_files
  for select to authenticated
  using (public.has_role(org_id, array['operator','supervisor','liaison','auditor']::public.app_role[]));
create policy evidence_messages_select on public.evidence_messages
  for select to authenticated
  using (public.has_role(org_id, array['operator','supervisor','liaison','auditor']::public.app_role[]));
-- no write policies on evidence: writes only through register_evidence()

revoke insert, update, delete, truncate on public.evidence_files, public.evidence_messages
  from anon, authenticated;
revoke update, delete, truncate on public.cases from anon, authenticated;
revoke all on public.cases, public.evidence_files, public.evidence_messages from anon;
revoke execute on function public.register_evidence(uuid, uuid, public.export_kind, text, text,
  bigint, text, text, int, jsonb) from public, anon, authenticated;
grant execute on function public.register_evidence(uuid, uuid, public.export_kind, text, text,
  bigint, text, text, int, jsonb) to service_role;
revoke execute on function public.cases_check_route(), public.messages_digest(uuid) from public, anon, authenticated;
revoke execute on all functions in schema public from anon;

-- ---------------------------------------------------------------------------
-- Storage: a private bucket the app can't write to directly. Only the
-- ingest function (service role) uploads, with upsert off, and no policy
-- allows update or delete. Skipped when there's no storage schema (tests).
-- ---------------------------------------------------------------------------
do $$
begin
  if exists (select 1 from pg_namespace where nspname = 'storage') then
    insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
    values ('evidence-raw', 'evidence-raw', false, 26214400,
            array['application/json', 'text/plain'])
    on conflict (id) do nothing;
  end if;
end $$;
