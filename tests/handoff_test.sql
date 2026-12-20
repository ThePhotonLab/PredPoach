\set ON_ERROR_STOP on
-- Step 4: handoffs. Own fixture.
insert into auth.users values
  ('00000000-0000-0000-0000-0000000000d1'), -- supervisor
  ('00000000-0000-0000-0000-0000000000d2'), -- operator (assigned)
  ('00000000-0000-0000-0000-0000000000d3'), -- liaison
  ('00000000-0000-0000-0000-0000000000d4'); -- admin
insert into organizations (id, name) values ('12121212-0000-0000-0000-000000000012', 'Handoff Org');
insert into memberships (org_id, user_id, role) values
  ('12121212-0000-0000-0000-000000000012', '00000000-0000-0000-0000-0000000000d1', 'supervisor'),
  ('12121212-0000-0000-0000-000000000012', '00000000-0000-0000-0000-0000000000d2', 'operator'),
  ('12121212-0000-0000-0000-000000000012', '00000000-0000-0000-0000-0000000000d3', 'liaison'),
  ('12121212-0000-0000-0000-000000000012', '00000000-0000-0000-0000-0000000000d4', 'admin');
insert into decoy_accounts (id, org_id, label, platform) values
  ('13131313-0000-0000-0000-000000000013', '12121212-0000-0000-0000-000000000012', 'Decoy 41', 'telegram');
insert into state_rules (state_code, version, decoy_status, reviewed_by, reviewed_at)
values ('WY', 2, 'civilian_ok', 'Test Counsel', current_date);
insert into cases (id, org_id, decoy_id, state_code, assigned_to) values
  ('14141414-0000-0000-0000-000000000014', '12121212-0000-0000-0000-000000000012',
   '13131313-0000-0000-0000-000000000013', 'WY', '00000000-0000-0000-0000-0000000000d2');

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
grant execute on function pg_temp.expect_error(text,text), pg_temp.expect(boolean,text) to authenticated, service_role;

set role service_role;
select register_evidence('00000000-0000-0000-0000-0000000000d2', '14141414-0000-0000-0000-000000000014',
  'telegram_json', 'p/ho.json', 'result.json', 10, repeat('2', 64), 'Decoy 41', 0,
  '[{"idx":0,"sent_at":"2026-12-20T05:00:00Z","sent_at_raw":"a","sender_side":"other","sender_name":"X","body":"hey"}]');
select pg_temp.expect_error($$select record_handoff('00000000-0000-0000-0000-0000000000d1','14141414-0000-0000-0000-000000000014','Agency','email','p/a.zip',repeat('3',64),10,'{}')$$, 'handoff while case is still open');
reset role;

set role authenticated;
set request.jwt.claim.sub = '00000000-0000-0000-0000-0000000000d2';
select set_case_status('14141414-0000-0000-0000-000000000014', 'ready_for_review', null);
set request.jwt.claim.sub = '00000000-0000-0000-0000-0000000000d1';
select pg_temp.expect_error($$select set_case_status('14141414-0000-0000-0000-000000000014', 'handed_off', null)$$, 'hand off without a packet');
select pg_temp.expect_error($$select record_handoff('00000000-0000-0000-0000-0000000000d1','14141414-0000-0000-0000-000000000014','Agency','email','p/b.zip',repeat('3',64),10,'{}')$$, 'supervisor calls record_handoff directly');
reset role;

set role service_role;
select pg_temp.expect_error($$select record_handoff('00000000-0000-0000-0000-0000000000d2','14141414-0000-0000-0000-000000000014','Agency','email','p/c.zip',repeat('3',64),10,'{}')$$, 'operator hands off');
select pg_temp.expect_error($$select record_handoff('00000000-0000-0000-0000-0000000000d1','14141414-0000-0000-0000-000000000014','A','email','p/d.zip',repeat('3',64),10,'{}')$$, 'agency name too short');
select pg_temp.expect_error($$select record_handoff('00000000-0000-0000-0000-0000000000d1','14141414-0000-0000-0000-000000000014','Agency','fax','p/e.zip',repeat('3',64),10,'{}')$$, 'unknown delivery method');
reset role;

-- a broken evidence chain blocks the handoff
alter table evidence_messages disable trigger evidence_messages_no_update;
update evidence_messages set body = 'changed' where case_id = '14141414-0000-0000-0000-000000000014';
alter table evidence_messages enable trigger evidence_messages_no_update;
set role service_role;
select pg_temp.expect_error($$select record_handoff('00000000-0000-0000-0000-0000000000d1','14141414-0000-0000-0000-000000000014','Agency','email','p/f.zip',repeat('3',64),10,'{}')$$, 'handoff with a broken evidence chain');
reset role;
alter table evidence_messages disable trigger evidence_messages_no_update;
update evidence_messages set body = 'hey' where case_id = '14141414-0000-0000-0000-000000000014';
alter table evidence_messages enable trigger evidence_messages_no_update;

set role service_role;
select pg_temp.expect(record_handoff('00000000-0000-0000-0000-0000000000d1', '14141414-0000-0000-0000-000000000014',
  'Demo County Sheriff ICAC', 'axon', 'p/ok.zip', repeat('4', 64), 4096, '{"files":3}') is not null, 'supervisor hands off via the packet builder');
select log_handoff_refusal('00000000-0000-0000-0000-0000000000d1', '14141414-0000-0000-0000-000000000014', 'test refusal', '{"file":1}');
reset role;

set role authenticated;
set request.jwt.claim.sub = '00000000-0000-0000-0000-0000000000d1';
select pg_temp.expect((select status from cases where id = '14141414-0000-0000-0000-000000000014') = 'handed_off', 'case is now handed off');
select pg_temp.expect((select delivery_method from handoffs) = 'axon', 'supervisor sees the handoff record');
select pg_temp.expect_error($$update handoffs set agency_name = 'Other'$$, 'editing a handoff');
set request.jwt.claim.sub = '00000000-0000-0000-0000-0000000000d3';
select pg_temp.expect((select count(*) from handoffs) = 1, 'liaison sees the handoff record');
set request.jwt.claim.sub = '00000000-0000-0000-0000-0000000000d2';
select pg_temp.expect((select count(*) from handoffs) = 0, 'operator does not see handoff records');
set request.jwt.claim.sub = '00000000-0000-0000-0000-0000000000d4';
select pg_temp.expect((select count(*) from handoffs) = 0, 'admin does not see handoff records');
reset role;
set request.jwt.claim.sub = '';
select pg_temp.expect((select count(*) from audit_log where action = 'case.handoff' and actor = '00000000-0000-0000-0000-0000000000d1') = 1, 'handoff audited as the supervisor');
select pg_temp.expect((select count(*) from audit_log where action = 'handoff.refused') = 1, 'refusal audited');
select pg_temp.expect(verify_audit_chain('12121212-0000-0000-0000-000000000012') is null, 'audit chain verifies');
\echo ALL HANDOFF TESTS PASSED
