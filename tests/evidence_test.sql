\set ON_ERROR_STOP on
-- Evidence intake. Uses its own org so it doesn't depend on rls_test.sql data.
insert into auth.users values
  ('00000000-0000-0000-0000-0000000000a1'), -- supervisor
  ('00000000-0000-0000-0000-0000000000a2'), -- operator
  ('00000000-0000-0000-0000-0000000000a3'), -- admin (may not add evidence)
  ('00000000-0000-0000-0000-0000000000a4'); -- outsider
insert into organizations (id, name) values
  ('44444444-4444-4444-4444-444444444444', 'Evidence Org'),
  ('55555555-5555-5555-5555-555555555555', 'Outsider Org');
insert into memberships (org_id, user_id, role) values
  ('44444444-4444-4444-4444-444444444444','00000000-0000-0000-0000-0000000000a1','supervisor'),
  ('44444444-4444-4444-4444-444444444444','00000000-0000-0000-0000-0000000000a2','operator'),
  ('44444444-4444-4444-4444-444444444444','00000000-0000-0000-0000-0000000000a3','admin'),
  ('55555555-5555-5555-5555-555555555555','00000000-0000-0000-0000-0000000000a4','operator');
insert into decoy_accounts (id, org_id, label, platform) values
  ('66666666-6666-6666-6666-666666666666','44444444-4444-4444-4444-444444444444','Decoy 11','telegram');
-- a test-only reviewed state (real reviews arrive by migration with counsel's name)
insert into state_rules (state_code, version, decoy_status, reviewed_by, reviewed_at)
values ('NM', 2, 'civilian_ok', 'Test Counsel', current_date);

create function pg_temp.expect_error(sql text, label text) returns void language plpgsql as $$
begin
  execute sql;
  raise exception 'FAIL (no error): %', label;
exception when others then
  if sqlerrm like 'FAIL%' then raise; end if;
  raise notice 'ok  %: blocked (%)', label, sqlerrm;
end $$;
create function pg_temp.expect(cond boolean, label text) returns void language plpgsql as $$
begin
  if not coalesce(cond,false) then raise exception 'FAIL: %', label; end if;
  raise notice 'ok  %', label;
end $$;
grant execute on function pg_temp.expect_error(text,text), pg_temp.expect(boolean,text)
  to authenticated, service_role;

-- ---- opening cases ----
set role authenticated;
set request.jwt.claim.sub = '00000000-0000-0000-0000-0000000000a2';
select pg_temp.expect_error($$insert into cases (org_id, decoy_id, state_code) values ('44444444-4444-4444-4444-444444444444','66666666-6666-6666-6666-666666666666','NM')$$, 'operator opens a case');
set request.jwt.claim.sub = '00000000-0000-0000-0000-0000000000a1';
select pg_temp.expect_error($$insert into cases (org_id, decoy_id, state_code) values ('44444444-4444-4444-4444-444444444444','66666666-6666-6666-6666-666666666666','OH')$$, 'case in unreviewed state');
insert into cases (id, org_id, decoy_id, state_code) values
  ('77777777-7777-7777-7777-777777777777','44444444-4444-4444-4444-444444444444','66666666-6666-6666-6666-666666666666','NM');
select pg_temp.expect((select created_by from cases where id='77777777-7777-7777-7777-777777777777') = '00000000-0000-0000-0000-0000000000a1', 'supervisor opens case in reviewed state');
-- step 3: operators work only cases on their team or assigned to them
select assign_case('77777777-7777-7777-7777-777777777777', null, '00000000-0000-0000-0000-0000000000a2');

-- ---- app users can't write evidence directly ----
set request.jwt.claim.sub = '00000000-0000-0000-0000-0000000000a2';
select pg_temp.expect_error($$select register_evidence('00000000-0000-0000-0000-0000000000a2','77777777-7777-7777-7777-777777777777','telegram_json','x','x.json',1,repeat('a',64),'Decoy 11',0,'[]')$$, 'operator calls register_evidence directly');
select pg_temp.expect_error($$insert into evidence_files (org_id, case_id, seq, kind, storage_path, original_name, size_bytes, file_sha256, decoy_sender, message_count, messages_sha256, uploaded_by, chain_hash) values ('44444444-4444-4444-4444-444444444444','77777777-7777-7777-7777-777777777777',1,'telegram_json','p','n',1,decode(repeat('a',64),'hex'),'d',0,decode(repeat('a',64),'hex'),auth.uid(),'\x00')$$, 'operator inserts evidence row');
reset role;

-- ---- the ingest function's path (service role) ----
set role service_role;
select pg_temp.expect(register_evidence(
  '00000000-0000-0000-0000-0000000000a2', '77777777-7777-7777-7777-777777777777', 'telegram_json',
  '44444444/77777777/aaaa.json', 'result.json', 1234, repeat('a', 64), 'Decoy 11', 1,
  '[{"idx":0,"platform_id":"10","sent_at":"2026-12-20T05:00:00Z","sent_at_raw":"2026-12-20T05:00:00","sender_side":"other","sender_name":"Other Party","body":"hey | there","has_media":false},
    {"idx":1,"platform_id":"11","sent_at":"2026-12-20T05:01:00Z","sent_at_raw":"2026-12-20T05:01:00","sender_side":"decoy","sender_name":"Decoy 11","body":"hi. im 14","has_media":false},
    {"idx":2,"platform_id":"12","sent_at":null,"sent_at_raw":"2026-12-20T05:02:00","sender_side":"other","sender_name":"Other Party","body":"","has_media":true}]'
) is not null, 'operator evidence registered via service role');
select pg_temp.expect(register_evidence(
  '00000000-0000-0000-0000-0000000000a1', '77777777-7777-7777-7777-777777777777', 'whatsapp_txt',
  '44444444/77777777/bbbb.txt', 'chat.txt', 99, repeat('b', 64), 'Decoy 11', 0,
  '[{"idx":0,"platform_id":null,"sent_at":"2026-12-20T06:00:00Z","sent_at_raw":"12/20/26, 12:00 AM","sender_side":"decoy","sender_name":"Decoy 11","body":"second file","has_media":false}]'
) is not null, 'second file chains onto the first');
select pg_temp.expect_error($$select register_evidence('00000000-0000-0000-0000-0000000000a3','77777777-7777-7777-7777-777777777777','telegram_json','p3','x.json',1,repeat('c',64),'Decoy 11',0,'[]')$$, 'admin adds evidence');
select pg_temp.expect_error($$select register_evidence('00000000-0000-0000-0000-0000000000a4','77777777-7777-7777-7777-777777777777','telegram_json','p4','x.json',1,repeat('d',64),'Decoy 11',0,'[]')$$, 'outsider adds evidence');
select pg_temp.expect_error($$select register_evidence('00000000-0000-0000-0000-0000000000a2','77777777-7777-7777-7777-777777777777','telegram_json','p5','x.json',1,'NOTHEX','Decoy 11',0,'[]')$$, 'malformed hash');
select pg_temp.expect_error($$select register_evidence('00000000-0000-0000-0000-0000000000a2','77777777-7777-7777-7777-777777777777','telegram_json','p6','x.json',1,repeat('a',64),'Decoy 11',0,'[]')$$, 'same file twice in a case');
reset role;

-- ---- reading ----
set role authenticated;
set request.jwt.claim.sub = '00000000-0000-0000-0000-0000000000a2';
select pg_temp.expect((select count(*) from evidence_messages where case_id='77777777-7777-7777-7777-777777777777') = 4, 'operator reads parsed messages');
select pg_temp.expect((select array_agg(seq order by seq) from evidence_files) = array[1,2], 'files are numbered in order');
select pg_temp.expect(verify_evidence_chain('77777777-7777-7777-7777-777777777777') is null, 'evidence chain verifies');
select pg_temp.expect_error($$update evidence_messages set body='edited'$$, 'operator edits a message');
set request.jwt.claim.sub = '00000000-0000-0000-0000-0000000000a4';
select pg_temp.expect((select count(*) from evidence_messages) = 0, 'outsider sees no evidence');
select pg_temp.expect((select count(*) from cases) = 0, 'outsider sees no cases');
reset role;
set request.jwt.claim.sub = '';  -- back to the system identity for the checks below
select pg_temp.expect((select actor from audit_log where action='evidence.register' order by id limit 1) = '00000000-0000-0000-0000-0000000000a2', 'audit log credits the uploading operator');

-- ---- tampering (superuser bypassing the triggers, like a DB-level attacker) ----
alter table evidence_messages disable trigger evidence_messages_no_update;
update evidence_messages set body = 'hi. im 18' where body = 'hi. im 14';
alter table evidence_messages enable trigger evidence_messages_no_update;
select pg_temp.expect(verify_evidence_chain('77777777-7777-7777-7777-777777777777') = 1, 'edited message is detected');
alter table evidence_messages disable trigger evidence_messages_no_update;
update evidence_messages set body = 'hi. im 14' where body = 'hi. im 18';
alter table evidence_messages enable trigger evidence_messages_no_update;
select pg_temp.expect(verify_evidence_chain('77777777-7777-7777-7777-777777777777') is null, 'restoring the message restores the chain');
alter table evidence_files disable trigger evidence_files_no_update;
update evidence_files set original_name = 'renamed.txt' where seq = 2;
alter table evidence_files enable trigger evidence_files_no_update;
select pg_temp.expect(verify_evidence_chain('77777777-7777-7777-7777-777777777777') = 2, 'edited file metadata is detected');

-- ---- closed cases take no evidence ----
alter table cases disable trigger all;
update cases set status = 'handed_off' where id = '77777777-7777-7777-7777-777777777777';
alter table cases enable trigger all;
set role service_role;
select pg_temp.expect_error($$select register_evidence('00000000-0000-0000-0000-0000000000a2','77777777-7777-7777-7777-777777777777','telegram_json','p7','x.json',1,repeat('e',64),'Decoy 11',0,'[]')$$, 'evidence after handoff');
reset role;
\echo ALL EVIDENCE TESTS PASSED
