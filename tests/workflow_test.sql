\set ON_ERROR_STOP on
-- Step 3: case access by team, status steps, tags, facts panel.
insert into auth.users values
  ('00000000-0000-0000-0000-0000000000b1'), -- supervisor
  ('00000000-0000-0000-0000-0000000000b2'), -- operator, team A
  ('00000000-0000-0000-0000-0000000000b3'), -- operator, team B
  ('00000000-0000-0000-0000-0000000000b4'), -- liaison
  ('00000000-0000-0000-0000-0000000000b5'), -- admin
  ('00000000-0000-0000-0000-0000000000b6'); -- auditor
insert into organizations (id, name) values ('88888888-8888-8888-8888-888888888888', 'Workflow Org');
insert into teams (id, org_id, name) values
  ('aaaaaaaa-0000-0000-0000-00000000000a', '88888888-8888-8888-8888-888888888888', 'Team A'),
  ('bbbbbbbb-0000-0000-0000-00000000000b', '88888888-8888-8888-8888-888888888888', 'Team B');
insert into memberships (org_id, team_id, user_id, role) values
  ('88888888-8888-8888-8888-888888888888', null, '00000000-0000-0000-0000-0000000000b1', 'supervisor'),
  ('88888888-8888-8888-8888-888888888888', 'aaaaaaaa-0000-0000-0000-00000000000a', '00000000-0000-0000-0000-0000000000b2', 'operator'),
  ('88888888-8888-8888-8888-888888888888', 'bbbbbbbb-0000-0000-0000-00000000000b', '00000000-0000-0000-0000-0000000000b3', 'operator'),
  ('88888888-8888-8888-8888-888888888888', null, '00000000-0000-0000-0000-0000000000b4', 'liaison'),
  ('88888888-8888-8888-8888-888888888888', null, '00000000-0000-0000-0000-0000000000b5', 'admin'),
  ('88888888-8888-8888-8888-888888888888', null, '00000000-0000-0000-0000-0000000000b6', 'auditor');
insert into decoy_accounts (id, org_id, label, platform) values
  ('99999999-9999-9999-9999-999999999999', '88888888-8888-8888-8888-888888888888', 'Decoy 21', 'telegram');
insert into state_rules (state_code, version, decoy_status, reviewed_by, reviewed_at)
values ('ND', 2, 'civilian_ok', 'Test Counsel', current_date);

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
-- shorthand: message id by position in the test case
create function pg_temp.msg(p int) returns bigint language sql as $$
  select id from evidence_messages where case_id = 'cccccccc-0000-0000-0000-00000000000c' and idx = p
$$;
grant execute on function pg_temp.msg(int) to authenticated;

-- ---- supervisor opens a case on team A ----
set role authenticated;
set request.jwt.claim.sub = '00000000-0000-0000-0000-0000000000b1';
insert into cases (id, org_id, team_id, decoy_id, state_code) values
  ('cccccccc-0000-0000-0000-00000000000c', '88888888-8888-8888-8888-888888888888',
   'aaaaaaaa-0000-0000-0000-00000000000a', '99999999-9999-9999-9999-999999999999', 'ND');
reset role;

-- ---- evidence: team B's operator can't upload, team A's can ----
set role service_role;
select pg_temp.expect_error($$select register_evidence('00000000-0000-0000-0000-0000000000b3','cccccccc-0000-0000-0000-00000000000c','telegram_json','p/b3.json','x.json',1,repeat('f',64),'Decoy 21',0,'[]')$$, 'operator on another team uploads');
select register_evidence(
  '00000000-0000-0000-0000-0000000000b2', 'cccccccc-0000-0000-0000-00000000000c', 'telegram_json',
  'p/b2.json', 'result.json', 500, repeat('1', 64), 'Decoy 21', 1,
  '[{"idx":0,"sent_at":"2026-12-20T05:00:00Z","sent_at_raw":"a","sender_side":"other","sender_name":"Other Party","body":"hey"},
    {"idx":1,"sent_at":"2026-12-20T05:01:00Z","sent_at_raw":"b","sender_side":"decoy","sender_name":"Decoy 21","body":"im 14"},
    {"idx":2,"sent_at":"2026-12-20T05:02:00Z","sent_at_raw":"c","sender_side":"other","sender_name":"Other Party","body":"meet at the park saturday?"},
    {"idx":3,"sent_at":"2026-12-20T05:03:00Z","sent_at_raw":"d","sender_side":"other","sender_name":"Other Party","body":"","has_media":true},
    {"idx":4,"sent_at":"2026-12-20T05:04:00Z","sent_at_raw":"e","sender_side":"other","sender_name":"Other Party","body":"delete these msgs"},
    {"idx":5,"sent_at":"2026-12-20T05:05:00Z","sent_at_raw":"f","sender_side":"system","sender_name":"","body":"clear_history"}]');
reset role;

-- ---- who sees the case ----
set role authenticated;
set request.jwt.claim.sub = '00000000-0000-0000-0000-0000000000b3';
select pg_temp.expect((select count(*) from cases) = 0, 'operator on another team sees no case');
select pg_temp.expect((select count(*) from evidence_messages) = 0, 'operator on another team sees no messages');
set request.jwt.claim.sub = '00000000-0000-0000-0000-0000000000b2';
select pg_temp.expect((select count(*) from evidence_messages) = 6, 'team A operator sees the messages');
set request.jwt.claim.sub = '00000000-0000-0000-0000-0000000000b4';
select pg_temp.expect((select count(*) from evidence_messages) = 6, 'liaison sees the messages');
set request.jwt.claim.sub = '00000000-0000-0000-0000-0000000000b5';
select pg_temp.expect((select count(*) from cases) = 1, 'admin sees the case exists');
select pg_temp.expect((select count(*) from evidence_messages) = 0, 'admin does not see message content');
set request.jwt.claim.sub = '00000000-0000-0000-0000-0000000000b6';
select pg_temp.expect((select count(*) from evidence_messages) = 6, 'auditor sees the messages');

-- ---- tagging ----
set request.jwt.claim.sub = '00000000-0000-0000-0000-0000000000b2';
select tag_message(pg_temp.msg(1), 'age_stated');
select tag_message(pg_temp.msg(2), 'meeting_proposed', 'park, Saturday');
select tag_message(pg_temp.msg(3), 'image_sent');
select tag_message(pg_temp.msg(4), 'deletion_requested');
select pg_temp.expect((select count(*) from message_tags) = 4, 'operator tags four facts');
select pg_temp.expect_error($$select tag_message(pg_temp.msg(1), 'age_stated')$$, 'duplicate live tag');
select pg_temp.expect_error($$select tag_message(pg_temp.msg(5), 'deletion_requested')$$, 'tagging a system line');
select pg_temp.expect_error($$update message_tags set kind = 'image_requested'$$, 'editing a tag directly');
select pg_temp.expect_error($$delete from message_tags$$, 'deleting a tag directly');
set request.jwt.claim.sub = '00000000-0000-0000-0000-0000000000b3';
select pg_temp.expect_error($$select tag_message(pg_temp.msg(0), 'app_switch_requested')$$, 'operator on another team tags');
set request.jwt.claim.sub = '00000000-0000-0000-0000-0000000000b4';
select pg_temp.expect_error($$select tag_message((select id from evidence_messages where idx = 0 and case_id = 'cccccccc-0000-0000-0000-00000000000c'), 'app_switch_requested')$$, 'liaison tags');

-- ---- facts panel ----
select pg_temp.expect(
  (select array_agg(fact order by ord) from (select fact, row_number() over () as ord from case_facts('cccccccc-0000-0000-0000-00000000000c')) f)
  = array['first_contact','age_stated','meeting_proposed','image_sent','deletion_requested'],
  'facts in conversation order, first contact first');
select pg_temp.expect(
  (select sender_side from case_facts('cccccccc-0000-0000-0000-00000000000c') where fact = 'first_contact') = 'other',
  'first contact shows the other party initiated');
select pg_temp.expect(
  (select excerpt from case_facts('cccccccc-0000-0000-0000-00000000000c') where fact = 'image_sent') = '[media: not stored]',
  'image fact says media was not stored');
select pg_temp.expect(
  (select note from case_facts('cccccccc-0000-0000-0000-00000000000c') where fact = 'meeting_proposed') = 'park, Saturday',
  'tag note carried into facts');
set request.jwt.claim.sub = '00000000-0000-0000-0000-0000000000b3';
select pg_temp.expect_error($$select * from case_facts('cccccccc-0000-0000-0000-00000000000c')$$, 'operator on another team reads facts');

-- ---- retraction ----
select pg_temp.expect_error($$select retract_tag((select id from message_tags where kind='meeting_proposed'), 'not mine to retract')$$, 'operator on another team retracts');
set request.jwt.claim.sub = '00000000-0000-0000-0000-0000000000b4';
select pg_temp.expect_error($$select retract_tag((select id from message_tags where kind='meeting_proposed'), 'not mine to retract')$$, 'liaison retracts an operator''s tag');
set request.jwt.claim.sub = '00000000-0000-0000-0000-0000000000b2';
select pg_temp.expect_error($$select retract_tag((select id from message_tags where kind='meeting_proposed'), 'no')$$, 'retraction without a real reason');
select retract_tag((select id from message_tags where kind = 'meeting_proposed'), 'tagged the wrong message');
select pg_temp.expect((select count(*) from case_facts('cccccccc-0000-0000-0000-00000000000c')) = 4, 'retracted tag leaves the facts panel');
select pg_temp.expect((select count(*) from message_tags) = 4, 'retracted tag stays on record');
select pg_temp.expect_error($$select retract_tag((select id from message_tags where kind='meeting_proposed'), 'tagged the wrong message')$$, 'retracting twice');
select tag_message(pg_temp.msg(2), 'meeting_proposed', 're-checked: park, Saturday');
select pg_temp.expect((select count(*) from case_facts('cccccccc-0000-0000-0000-00000000000c')) = 5, 'fact can be re-tagged after retraction');

-- ---- status steps ----
select pg_temp.expect_error($$select assign_case('cccccccc-0000-0000-0000-00000000000c', null, auth.uid())$$, 'operator assigns cases');
select set_case_status('cccccccc-0000-0000-0000-00000000000c', 'ready_for_review', null);
select pg_temp.expect((select status from cases where id = 'cccccccc-0000-0000-0000-00000000000c') = 'ready_for_review', 'operator sends case for review');
select pg_temp.expect_error($$select set_case_status('cccccccc-0000-0000-0000-00000000000c', 'handed_off', null)$$, 'operator hands off');
select pg_temp.expect_error($$select tag_message(pg_temp.msg(0), 'app_switch_requested')$$, 'tagging once under review');
select pg_temp.expect_error($$update cases set status = 'open'$$, 'changing status directly');
set request.jwt.claim.sub = '00000000-0000-0000-0000-0000000000b4';
select pg_temp.expect_error($$select set_case_status('cccccccc-0000-0000-0000-00000000000c', 'closed', 'liaison closing')$$, 'liaison closes a case');
set request.jwt.claim.sub = '00000000-0000-0000-0000-0000000000b1';
select pg_temp.expect_error($$select set_case_status('cccccccc-0000-0000-0000-00000000000c', 'open', '')$$, 'sending back without a note');
select set_case_status('cccccccc-0000-0000-0000-00000000000c', 'open', 'tag the app-switch request too');
select pg_temp.expect_error($$select assign_case('cccccccc-0000-0000-0000-00000000000c', null, '00000000-0000-0000-0000-0000000000b4')$$, 'assigning a non-operator');
select assign_case('cccccccc-0000-0000-0000-00000000000c', 'bbbbbbbb-0000-0000-0000-00000000000b', null);
set request.jwt.claim.sub = '00000000-0000-0000-0000-0000000000b3';
select pg_temp.expect((select count(*) from evidence_messages) = 6, 'reassigned team now sees the case');
set request.jwt.claim.sub = '00000000-0000-0000-0000-0000000000b2';
select pg_temp.expect((select count(*) from evidence_messages) = 0, 'previous team loses access');
set request.jwt.claim.sub = '00000000-0000-0000-0000-0000000000b1';
select set_case_status('cccccccc-0000-0000-0000-00000000000c', 'ready_for_review', null);
-- step 4: handing off only happens by building a packet (record_handoff)
reset role;
set role service_role;
select record_handoff('00000000-0000-0000-0000-0000000000b1', 'cccccccc-0000-0000-0000-00000000000c',
  'Test County Sheriff', 'email', 'p/handoff.zip', repeat('9', 64), 2048, '{}');
reset role;
set role authenticated;
select pg_temp.expect_error($$select set_case_status('cccccccc-0000-0000-0000-00000000000c', 'open', 'reopen after handoff')$$, 'reopening after handoff');
select pg_temp.expect_error($$select set_case_status('cccccccc-0000-0000-0000-00000000000c', 'closed', '')$$, 'closing without a note');
select set_case_status('cccccccc-0000-0000-0000-00000000000c', 'closed', 'agency accepted the case');
reset role;
set request.jwt.claim.sub = '';

-- ---- audit ----
select pg_temp.expect(
  (select array_agg(detail->>'to' order by id) from audit_log where action = 'case.status' and target_id = 'cccccccc-0000-0000-0000-00000000000c')
  = array['ready_for_review','open','ready_for_review','closed'], 'every status change audited');
select pg_temp.expect((select count(*) from audit_log where action = 'case.handoff' and detail->>'case_id' = 'cccccccc-0000-0000-0000-00000000000c') = 1, 'handoff audited');
select pg_temp.expect((select count(*) from audit_log where action like 'tag.%' and org_id = '88888888-8888-8888-8888-888888888888') = 6, 'tags and retraction audited');
select pg_temp.expect(verify_audit_chain('88888888-8888-8888-8888-888888888888') is null, 'audit chain verifies');
\echo ALL WORKFLOW TESTS PASSED
