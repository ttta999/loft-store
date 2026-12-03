-- Run only against an isolated synthetic database AFTER separately applying
-- the two Security 2.2.2 migrations. Supply -v loft_isolated=1 via psql.
\if :{?loft_isolated}
\else
\echo 'This verification requires an isolated, migrated test database'
\quit 2
\endif
\set ON_ERROR_STOP on
begin;

create function pg_temp.assert_true(ok boolean, description text)
returns void language plpgsql as $$
begin
  if ok is distinct from true then raise exception 'Test failed: %', description; end if;
end;
$$;

select pg_temp.assert_true(
  exists(select 1 from private.store_admin_session_config where enforced_at is null),
  'expansion leaves existing Security 1 sessions compatible'
);
select pg_temp.assert_true(
  not has_function_privilege('authenticated','private.store_enable_admin_session_limits(uuid)','execute')
  and not has_function_privilege('service_role','private.store_enable_admin_session_limits(uuid)','execute')
  and not has_function_privilege('anon','public.store_admin_begin_session()','execute')
  and not has_table_privilege('authenticated','private.store_admin_session_activity','UPDATE'),
  'untrusted roles cannot set the policy or manipulate deadlines'
);

select gen_random_uuid() u, gen_random_uuid() s, gen_random_uuid() f,
       gen_random_uuid() bad_f, gen_random_uuid() expired, gen_random_uuid() recent,
       'fixture-s222-' || gen_random_uuid() || '@example.test' email \gset
insert into private.store_registration_invites(email_hash,expires_at)
values (encode(extensions.digest(:'email','sha256'),'hex'),now()+interval '10 minutes');
insert into auth.users(id,email,email_confirmed_at,created_at,updated_at)
values (:'u',:'email',now(),now(),now());
insert into auth.mfa_factors (id,user_id,factor_type,status,created_at,updated_at)
values (:'f',:'u','totp','verified',now(),now()), (:'bad_f',:'u','totp','verified',now(),now());
insert into auth.sessions (id,user_id,factor_id,aal,created_at,updated_at)
values (:'s',:'u',:'f','aal2',now(),now());
insert into auth.mfa_amr_claims(id,session_id,authentication_method,created_at,updated_at)
values (gen_random_uuid(),:'s','password',now(),now()), (gen_random_uuid(),:'s','totp',now(),now());
insert into private.store_admins(user_id,approved_factor_id) values (:'u',:'f');

select set_config('request.jwt.claims',jsonb_build_object('sub',:'u','session_id',:'s','role','authenticated','aal','aal1')::text,true);
set local role authenticated;
select pg_temp.assert_true(not public.store_is_admin(), 'AAL1 denied before activation');
select pg_temp.assert_true(not public.store_admin_begin_session(), 'AAL1 cannot register activity');
reset role;

select set_config('request.jwt.claims',jsonb_build_object('sub',:'u','session_id',:'s','role','authenticated','aal','aal2')::text,true);
set local role authenticated;
select pg_temp.assert_true(public.store_is_admin(), 'existing Security 1 before activation');
select pg_temp.assert_true(not public.store_admin_touch_session(), 'direct touch cannot bootstrap');
select pg_temp.assert_true(public.store_admin_begin_session(), 'approved fresh password and TOTP register');
reset role;
select private.store_enable_admin_session_limits(:'s');
set local role authenticated;
select pg_temp.assert_true(public.store_is_admin(), 'exact tested session survives activation');
select pg_temp.assert_true(public.store_admin_touch_session(), 'direct touch from current session works');
reset role;

update private.store_admin_session_activity set last_activity_at=now()-interval '31 minutes' where session_id=:'s';
-- Make the Auth session old enough that a new registration is also unavailable.
update auth.sessions set created_at=now()-interval '31 minutes' where id=:'s';
set local role authenticated;
select pg_temp.assert_true(not public.store_is_admin(), 'idle expiry denies still-valid JWT');
select pg_temp.assert_true(not public.store_admin_touch_session(), 'touch cannot revive expired row');
select pg_temp.assert_true(not public.store_admin_begin_session(), 'registration cannot reopen expired session');
select pg_temp.assert_true(not exists(select from public.store_data_revisions), 'private revision RLS denies expired session');
do $$
begin
  perform public.store_admin_tasks();
  raise exception 'Admin RPC unexpectedly ran after session expired';
exception when insufficient_privilege then
  null;
end
$$;
reset role;

update private.store_admin_session_activity set last_activity_at=now()-interval '1 minute' where session_id=:'s';
update auth.sessions set created_at=now()-interval '13 hours' where id=:'s';
set local role authenticated;
select pg_temp.assert_true(not public.store_is_admin(), 'absolute expiry survives recent activity');
select pg_temp.assert_true(not public.store_admin_touch_session(), 'no extension past absolute deadline');
reset role;

update auth.sessions set created_at=now(),factor_id=:'bad_f' where id=:'s';
set local role authenticated;
select pg_temp.assert_true(not public.store_is_admin(), 'different verified factor remains denied');
reset role;

select pg_temp.assert_true(
  not has_function_privilege('authenticated','private.store_prune_auth_audit_log()','execute')
  and not has_function_privilege('service_role','private.store_prune_auth_audit_log()','execute'),
  'web roles cannot invoke audit retention'
);
insert into auth.audit_log_entries (id,payload,created_at) values
  (:'expired','{"action":"synthetic"}',now()-interval '31 days'),
  (:'recent','{"action":"synthetic"}',now()-interval '29 days');
select pg_temp.assert_true(private.store_prune_auth_audit_log() > 0, 'old audit batch pruned');
select pg_temp.assert_true(not exists(select 1 from auth.audit_log_entries where id=:'expired'), '31-day fixture deleted');
select pg_temp.assert_true(exists(select 1 from auth.audit_log_entries where id=:'recent'), '29-day fixture retained');

rollback;
