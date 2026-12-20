\set ON_ERROR_STOP on
-- Fixtures (as superuser, like the service role during setup)
insert into auth.users values
  ('00000000-0000-0000-0000-00000000000a'), -- admin
  ('00000000-0000-0000-0000-00000000000b'), -- supervisor
  ('00000000-0000-0000-0000-00000000000c'), -- operator
  ('00000000-0000-0000-0000-00000000000d'), -- outsider (other org)
  ('00000000-0000-0000-0000-00000000000e'); -- auditor
insert into organizations (id, name) values
  ('11111111-1111-1111-1111-111111111111', 'Test Org'),
  ('22222222-2222-2222-2222-222222222222', 'Other Org');
insert into memberships (org_id, user_id, role) values
  ('11111111-1111-1111-1111-111111111111','00000000-0000-0000-0000-00000000000a','admin'),
  ('11111111-1111-1111-1111-111111111111','00000000-0000-0000-0000-00000000000b','supervisor'),
  ('11111111-1111-1111-1111-111111111111','00000000-0000-0000-0000-00000000000c','operator'),
  ('11111111-1111-1111-1111-111111111111','00000000-0000-0000-0000-00000000000e','auditor'),
  ('22222222-2222-2222-2222-222222222222','00000000-0000-0000-0000-00000000000d','admin');
insert into decoy_accounts (id, org_id, label, platform) values
  ('33333333-3333-3333-3333-333333333333','11111111-1111-1111-1111-111111111111','Decoy 07','telegram');
insert into decoy_identifiers (decoy_id, handle, phone) values
  ('33333333-3333-3333-3333-333333333333','@demo_handle','555-0100');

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
grant execute on function pg_temp.expect_error(text,text), pg_temp.expect(boolean,text) to authenticated;

-- ---- operator ----
set role authenticated;
set request.jwt.claim.sub = '00000000-0000-0000-0000-00000000000c';
select pg_temp.expect((select count(*) from decoy_accounts) = 1, 'operator sees masked decoy label');
select pg_temp.expect_error($$select * from decoy_identifiers$$, 'operator reads identifier table');
select pg_temp.expect_error($$select * from reveal_decoy_identifiers('33333333-3333-3333-3333-333333333333','checking')$$, 'operator reveals identifiers');
select pg_temp.expect((select count(*) from audit_log) = 0, 'operator cannot read audit log');
select pg_temp.expect((select count(*) from memberships) = 1, 'operator sees only own membership');
-- RLS makes this update silently match 0 rows; the check after reset proves it.
update memberships set role='admin' where user_id = auth.uid();
reset role;
select pg_temp.expect((select role from memberships where user_id='00000000-0000-0000-0000-00000000000c') = 'operator', 'operator self-promotion had no effect');

-- ---- supervisor ----
set role authenticated;
set request.jwt.claim.sub = '00000000-0000-0000-0000-00000000000b';
select pg_temp.expect_error($$select * from reveal_decoy_identifiers('33333333-3333-3333-3333-333333333333','')$$, 'reveal without reason');
select pg_temp.expect((select handle from reveal_decoy_identifiers('33333333-3333-3333-3333-333333333333','handoff packet prep')) = '@demo_handle', 'supervisor reveals with reason');
select pg_temp.expect_error($$insert into state_rules (state_code, version, decoy_status, reviewed_by, reviewed_at) values ('NV', 2, 'civilian_ok', 'x', current_date)$$, 'app user edits state rules');
select pg_temp.expect(case_route('NV') = 'blocked', 'unreviewed state blocks new cases');
reset role;

-- ---- outsider ----
set role authenticated;
set request.jwt.claim.sub = '00000000-0000-0000-0000-00000000000d';
select pg_temp.expect((select count(*) from decoy_accounts) = 0, 'other org sees no decoys');
select pg_temp.expect((select count(*) from organizations) = 1, 'other org sees only its own org');
select pg_temp.expect_error($$select log_event('11111111-1111-1111-1111-111111111111','spam')$$, 'outsider writes to another org log');
select pg_temp.expect_error($$select _log_event('11111111-1111-1111-1111-111111111111','spam')$$, 'outsider calls internal log writer');
reset role;

-- ---- auditor ----
set role authenticated;
set request.jwt.claim.sub = '00000000-0000-0000-0000-00000000000e';
select pg_temp.expect((select count(*) from audit_log where action='decoy.reveal_identifiers') = 1, 'auditor sees the reveal entry');
select pg_temp.expect(verify_audit_chain('11111111-1111-1111-1111-111111111111') is null, 'audit chain verifies');
select pg_temp.expect_error($$delete from audit_log$$, 'auditor deletes audit log');
reset role;

-- ---- tamper test (superuser bypasses the trigger, like a DB-level attacker) ----
alter table audit_log disable trigger audit_log_no_update;
update audit_log set detail = '{"reason":"edited"}' where action = 'decoy.reveal_identifiers';
alter table audit_log enable trigger audit_log_no_update;
select pg_temp.expect(verify_audit_chain('11111111-1111-1111-1111-111111111111') is not null, 'tampering is detected');

-- ---- state routing ----
insert into state_rules (state_code, version, decoy_status, reviewed_by, reviewed_at)
values ('PA', 2, 'officer_only', 'Test Counsel', current_date);
select pg_temp.expect(case_route('pa') = 'agency_decoy', 'officer-only state routes to agency');
select pg_temp.expect((select count(*) from current_state_rules) = 51, '50 states + DC seeded');
select pg_temp.expect_error($$insert into state_rules (state_code, version, decoy_status) values ('NV', 2, 'civilian_ok')$$, 'reviewed status without counsel name');
\echo ALL TESTS PASSED
