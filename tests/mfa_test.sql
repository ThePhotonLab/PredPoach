\set ON_ERROR_STOP on
-- A password-only (aal1) session must see and do nothing. Own fixture, so it
-- does not depend on the other test files.
insert into auth.users values ('00000000-0000-0000-0000-0000000000c1'), ('00000000-0000-0000-0000-0000000000c2');
insert into organizations (id, name) values ('dddddddd-0000-0000-0000-00000000000d', 'MFA Org');
insert into memberships (org_id, user_id, role) values
  ('dddddddd-0000-0000-0000-00000000000d', '00000000-0000-0000-0000-0000000000c1', 'supervisor'),
  ('dddddddd-0000-0000-0000-00000000000d', '00000000-0000-0000-0000-0000000000c2', 'operator');
insert into decoy_accounts (id, org_id, label, platform) values
  ('eeeeeeee-0000-0000-0000-00000000000e', 'dddddddd-0000-0000-0000-00000000000d', 'Decoy 31', 'telegram');
insert into decoy_identifiers (decoy_id, handle) values ('eeeeeeee-0000-0000-0000-00000000000e', '@mfa_demo');
insert into state_rules (state_code, version, decoy_status, reviewed_by, reviewed_at)
values ('SD', 2, 'civilian_ok', 'Test Counsel', current_date);
insert into cases (id, org_id, decoy_id, state_code, assigned_to) values
  ('ffffffff-0000-0000-0000-00000000000f', 'dddddddd-0000-0000-0000-00000000000d',
   'eeeeeeee-0000-0000-0000-00000000000e', 'SD', '00000000-0000-0000-0000-0000000000c2');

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

set role authenticated;

-- ---- supervisor, password only ----
set request.jwt.claim.sub = '00000000-0000-0000-0000-0000000000c1';
set request.jwt.claim.aal = 'aal1';
select pg_temp.expect((select count(*) from organizations) = 0, 'aal1: no organizations visible');
select pg_temp.expect((select count(*) from memberships) = 0, 'aal1: not even own membership');
select pg_temp.expect((select count(*) from cases) = 0, 'aal1: no cases visible');
select pg_temp.expect((select count(*) from decoy_accounts) = 0, 'aal1: no decoys visible');
select pg_temp.expect_error($$select * from reveal_decoy_identifiers('eeeeeeee-0000-0000-0000-00000000000e', 'checking aal1')$$, 'aal1: reveal identifiers');
select pg_temp.expect_error($$insert into cases (org_id, decoy_id, state_code) values ('dddddddd-0000-0000-0000-00000000000d','eeeeeeee-0000-0000-0000-00000000000e','SD')$$, 'aal1: open a case');
select pg_temp.expect_error($$select set_case_status('ffffffff-0000-0000-0000-00000000000f', 'closed', 'closing at aal1')$$, 'aal1: change case status');
select pg_temp.expect_error($$select log_event('dddddddd-0000-0000-0000-00000000000d', 'aal1 write')$$, 'aal1: write audit log');
select pg_temp.expect_error($$select verify_audit_chain('dddddddd-0000-0000-0000-00000000000d')$$, 'aal1: verify audit chain');
select pg_temp.expect((select count(*) from state_rules) > 0, 'aal1: public state rules still readable');

-- ---- operator, password only ----
set request.jwt.claim.sub = '00000000-0000-0000-0000-0000000000c2';
select pg_temp.expect((select count(*) from cases) = 0, 'aal1 operator: assigned case hidden');
select pg_temp.expect_error($$select * from case_facts('ffffffff-0000-0000-0000-00000000000f')$$, 'aal1 operator: read facts');

-- ---- same people after the second factor ----
set request.jwt.claim.aal = 'aal2';
select pg_temp.expect((select count(*) from cases) = 1, 'aal2 operator: assigned case visible');
set request.jwt.claim.sub = '00000000-0000-0000-0000-0000000000c1';
select pg_temp.expect((select count(*) from memberships) = 2, 'aal2 supervisor: roster visible');
select pg_temp.expect((select handle from reveal_decoy_identifiers('eeeeeeee-0000-0000-0000-00000000000e', 'checking aal2')) = '@mfa_demo', 'aal2 supervisor: reveal works');
reset role;
set request.jwt.claim.aal = '';
set request.jwt.claim.sub = '';
\echo ALL MFA TESTS PASSED
