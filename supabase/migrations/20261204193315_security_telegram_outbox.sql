begin;

create table private.loft_security_delivery_config (
  singleton boolean primary key default true check (singleton),
  enabled boolean not null default false,
  started_at timestamptz,
  chat_id text check (chat_id ~ '^[1-9][0-9]{0,15}$'),
  locale text not null default 'ru' check (locale in ('ru','uz')),
  binding_verified_at timestamptz,
  fingerprint_key bytea not null default extensions.gen_random_bytes(32),
  cooldown_until timestamptz not null default '-infinity'
);
insert into private.loft_security_delivery_config default values;

create table private.loft_security_owner_audit (
  id bigint generated always as identity primary key,
  event text not null check (event in ('recipient_verified','enabled','paused','sessions_revoked')),
  happened_at timestamptz not null default clock_timestamp()
);

create table private.loft_security_subject_state (
  user_id uuid primary key,
  password_fingerprint bytea not null,
  email_fingerprint bytea not null,
  verified_factors uuid[] not null
);

create table private.loft_security_receipts (
  source text not null,
  source_id text not null,
  occurred_at timestamptz not null,
  primary key (source,source_id)
);

create table private.loft_security_outbox (
  id uuid primary key default gen_random_uuid(),
  event_key text unique not null,
  kind text not null check (kind in ('mfa_login','password_changed','email_changed','factor_added',
    'factor_removed','admin_access_changed','owner_recovery','sessions_revoked')),
  severity smallint not null check (severity in (1,2,3)),
  occurred_at timestamptz not null,
  event_count integer not null default 1,
  ready_at timestamptz not null,
  state text not null default 'queued' check (state in ('queued','leased','sent','dead','uncertain')),
  attempts smallint not null default 0,
  lease uuid,
  lease_until timestamptz,
  result text,
  finished_at timestamptz
);
create index loft_security_outbox_due on private.loft_security_outbox (severity desc, ready_at, id)
  where state = 'queued';
create index loft_security_outbox_lease on private.loft_security_outbox (lease_until)
  where state = 'leased';

alter table private.loft_security_delivery_config enable row level security;
alter table private.loft_security_owner_audit enable row level security;
alter table private.loft_security_subject_state enable row level security;
alter table private.loft_security_receipts enable row level security;
alter table private.loft_security_outbox enable row level security;
revoke all on private.loft_security_delivery_config, private.loft_security_owner_audit,
  private.loft_security_subject_state, private.loft_security_receipts, private.loft_security_outbox
  from public, anon, authenticated, service_role;

-- Owner verifies the incoming private-chat identity independently of this operation.
create function private.loft_security_bind_owner(p_chat text, p_verified_user text, p_locale text)
returns void language plpgsql security invoker set search_path = '' as $$
begin
  if p_chat is null or p_chat !~ '^[1-9][0-9]{0,15}$' or p_chat is distinct from p_verified_user
     or p_locale is null or p_locale not in ('ru','uz') then raise invalid_parameter_value; end if;
  perform 1 from private.loft_security_delivery_config where singleton and not enabled for update;
  if not found or exists (select 1 from private.loft_security_outbox where state = 'leased') then
    raise object_not_in_prerequisite_state;
  end if;
  update private.loft_security_delivery_config set chat_id = p_chat, locale = p_locale,
    binding_verified_at = clock_timestamp() where singleton;
  insert into private.loft_security_owner_audit(event) values ('recipient_verified');
end;
$$;

-- Freeze ordinary admin state without retaining addresses or password hashes.
create function private.loft_security_current_subjects()
returns table (user_id uuid, password_fingerprint bytea, email_fingerprint bytea, verified_factors uuid[])
language sql stable security invoker set search_path = '' as $$
  select u.id,
    extensions.hmac(convert_to('password:' || coalesce(u.encrypted_password,''),'UTF8'),c.fingerprint_key,'sha256'),
    extensions.hmac(convert_to('email:' || coalesce(u.email,''),'UTF8'),c.fingerprint_key,'sha256'),
    array(select f.id from auth.mfa_factors f where f.user_id = u.id and f.status = 'verified' order by f.id)
  from private.store_admins a join auth.users u on u.id = a.user_id
  cross join private.loft_security_delivery_config c
  where c.singleton
$$;

create function private.loft_security_set_enabled(p_enabled boolean)
returns void language plpgsql security invoker set search_path = '' as $$
declare c private.loft_security_delivery_config%rowtype;
begin
  select * into strict c from private.loft_security_delivery_config where singleton for update;
  if p_enabled is null or (p_enabled and c.binding_verified_at is null) then raise invalid_parameter_value; end if;
  if c.enabled = p_enabled then return; end if;
  if p_enabled and c.started_at is null then
    insert into private.loft_security_subject_state select * from private.loft_security_current_subjects();
  end if;
  update private.loft_security_delivery_config set enabled = p_enabled,
    started_at = case when p_enabled then coalesce(started_at,clock_timestamp()) else started_at end
    where singleton;
  insert into private.loft_security_owner_audit(event) values (case when p_enabled then 'enabled' else 'paused' end);
end;
$$;

create function private.loft_security_enqueue(p_source text,p_id text,p_kind text,p_severity smallint,p_at timestamptz)
returns void language plpgsql security invoker set search_path = '' as $$
declare v_window timestamptz;
begin
  insert into private.loft_security_receipts values (p_source,p_id,p_at) on conflict do nothing;
  if not found then return; end if;
  if p_severity < 3 then
    v_window := date_bin(interval '15 minutes', greatest(p_at,statement_timestamp()), timestamptz '2000-01-01 UTC');
  end if;
  insert into private.loft_security_outbox(event_key,kind,severity,occurred_at,ready_at)
  values (case when v_window is null then p_source||':'||p_id
          else p_kind||':'||extract(epoch from v_window)::text end,
          p_kind,p_severity,p_at,coalesce(v_window+interval '15 minutes',clock_timestamp()))
  on conflict (event_key) do update
    set event_count = private.loft_security_outbox.event_count + 1
    where private.loft_security_outbox.state = 'queued';
end;
$$;

-- Explicit Owner revocation with durable LOFT audit. Ordinary user sign-out,
-- automatic expiry and routine token replacement are deliberately distinct.
create function private.loft_security_revoke_admin_sessions(p_user uuid)
returns integer language plpgsql security invoker set search_path = '' as $$
declare v_count integer;
begin
  perform 1 from private.store_admins where user_id = p_user for update;
  if not found then raise insufficient_privilege; end if;
  delete from auth.sessions where user_id = p_user;
  get diagnostics v_count = row_count;
  if v_count > 0 then
    insert into private.loft_security_owner_audit(event) values ('sessions_revoked');
  end if;
  return v_count;
end;
$$;

create function public.loft_security_collect()
returns void language plpgsql security definer set search_path = '' as $$
declare c private.loft_security_delivery_config%rowtype; e record; v_previous private.loft_security_subject_state%rowtype;
begin
  select * into strict c from private.loft_security_delivery_config where singleton for update;
  if not c.enabled then return; end if;
  for e in
    select a.id, a.happened_at, case when a.event = 'recovery_started' then 'owner_recovery' else 'admin_access_changed' end as kind
    from private.store_admin_access_events a
    where a.happened_at >= c.started_at and a.event in ('activated','recovery_started')
      and not exists (select 1 from private.loft_security_receipts r where r.source = 'loft_access' and r.source_id = a.id::text)
    order by a.id limit 100
  loop
    perform private.loft_security_enqueue('loft_access',e.id::text,e.kind,3::smallint,e.happened_at);
  end loop;
  for e in
    select a.id,a.happened_at from private.loft_security_owner_audit a
    where a.happened_at >= c.started_at and a.event = 'sessions_revoked'
      and not exists (select 1 from private.loft_security_receipts r where r.source = 'loft_owner' and r.source_id = a.id::text)
    order by a.id limit 100
  loop
    perform private.loft_security_enqueue('loft_owner',e.id::text,'sessions_revoked',3::smallint,e.happened_at);
  end loop;
  -- Require committed Auth audit, actual session AAL, the factor currently
  -- approved by LOFT, a verified challenge, and password+TOTP AMR.
  for e in
    select distinct on (s.id) s.id, m.created_at
    from private.store_admins a
    join auth.users u on u.id = a.user_id and u.email_confirmed_at is not null and u.deleted_at is null
      and (u.banned_until is null or u.banned_until <= statement_timestamp())
    join auth.sessions s on s.user_id = a.user_id and s.aal = 'aal2' and s.factor_id = a.approved_factor_id
      and (s.not_after is null or s.not_after > statement_timestamp())
    join auth.mfa_factors f on f.id = s.factor_id and f.user_id = a.user_id and f.status = 'verified' and f.factor_type = 'totp'
    join auth.mfa_amr_claims m on m.session_id = s.id and m.authentication_method = 'totp' and m.created_at >= c.started_at
    where exists (select 1 from auth.mfa_amr_claims p where p.session_id = s.id and p.authentication_method = 'password')
      and not exists (
        select 1 from private.store_admin_access_events activated
        where activated.user_id = a.user_id and activated.event = 'activated'
          and activated.happened_at > m.created_at
      )
      and exists (
        select 1 from auth.audit_log_entries l
        join auth.mfa_challenges ch on ch.id::text = l.payload->'traits'->>'challenge_id' and ch.factor_id = f.id
        where l.payload->>'action' = 'verification_attempted' and l.payload->>'actor_id' = a.user_id::text
          and l.created_at between m.created_at - interval '2 seconds' and m.created_at + interval '2 seconds'
          and ch.verified_at between m.created_at - interval '2 seconds' and m.created_at + interval '2 seconds'
      )
      and not exists (select 1 from private.loft_security_receipts r where r.source = 'auth_session' and r.source_id = s.id::text)
    order by s.id,m.created_at limit 100
  loop
    perform private.loft_security_enqueue('auth_session',e.id::text,'mfa_login',1::smallint,e.created_at);
  end loop;
  for e in select * from private.loft_security_current_subjects() loop
    select * into v_previous from private.loft_security_subject_state where user_id = e.user_id;
    if found then
      if v_previous.password_fingerprint is distinct from e.password_fingerprint then
        perform private.loft_security_enqueue('auth_state',gen_random_uuid()::text,'password_changed',3::smallint,statement_timestamp());
      end if;
      if v_previous.email_fingerprint is distinct from e.email_fingerprint then
        perform private.loft_security_enqueue('auth_state',gen_random_uuid()::text,'email_changed',3::smallint,statement_timestamp());
      end if;
      if not v_previous.verified_factors @> e.verified_factors then
        perform private.loft_security_enqueue('auth_state',gen_random_uuid()::text,'factor_added',2::smallint,statement_timestamp());
      end if;
      if not e.verified_factors @> v_previous.verified_factors then
        perform private.loft_security_enqueue('auth_state',gen_random_uuid()::text,'factor_removed',3::smallint,statement_timestamp());
      end if;
    end if;
    insert into private.loft_security_subject_state values(e.user_id,e.password_fingerprint,e.email_fingerprint,e.verified_factors)
    on conflict (user_id) do update set password_fingerprint = excluded.password_fingerprint,
      email_fingerprint = excluded.email_fingerprint, verified_factors = excluded.verified_factors
    where (loft_security_subject_state.password_fingerprint,loft_security_subject_state.email_fingerprint,
      loft_security_subject_state.verified_factors) is distinct from
      (excluded.password_fingerprint,excluded.email_fingerprint,excluded.verified_factors);
  end loop;
  delete from private.loft_security_subject_state s where not exists (select 1 from private.store_admins a where a.user_id = s.user_id);
end;
$$;

create function public.loft_security_claim()
returns jsonb language plpgsql security definer set search_path = '' as $$
declare c private.loft_security_delivery_config%rowtype; e private.loft_security_outbox%rowtype;
begin
  select * into strict c from private.loft_security_delivery_config where singleton for update;
  update private.loft_security_outbox set state = 'uncertain', result = 'lease_expired',
    finished_at = clock_timestamp(), lease = null, lease_until = null
    where state = 'leased' and lease_until <= clock_timestamp();
  if not c.enabled or c.cooldown_until > clock_timestamp()
    or exists (select 1 from private.loft_security_outbox where state = 'leased') then return null; end if;
  select * into e from private.loft_security_outbox where state = 'queued' and ready_at <= clock_timestamp()
    order by severity desc, ready_at, id limit 1 for update skip locked;
  if not found then return null; end if;
  update private.loft_security_outbox set state = 'leased', attempts = attempts + 1,
    lease = gen_random_uuid(), lease_until = clock_timestamp()+interval '60 seconds'
    where id = e.id returning * into e;
  return jsonb_build_object('id',e.id,'lease',e.lease,'kind',e.kind,'severity',e.severity,'occurred_at',e.occurred_at,
    'count',e.event_count,'chat',c.chat_id,'locale',c.locale);
end;
$$;

create function public.loft_security_finish(p_id uuid,p_lease uuid,p_result text,p_retry integer default 0)
returns boolean language plpgsql security definer set search_path = '' as $$
declare e private.loft_security_outbox%rowtype; v_wait int; v_state text;
begin
  if p_result is null or p_result not in ('accepted','throttled','not_sent','permanent','unknown') then
    raise invalid_parameter_value;
  end if;
  perform 1 from private.loft_security_delivery_config where singleton for update;
  select * into e from private.loft_security_outbox
    where id = p_id and lease = p_lease and state = 'leased' and lease_until > clock_timestamp() for update;
  if not found then return false; end if;
  v_wait := greatest(least(60 * (1 << (e.attempts-1)),900),
    case when p_result = 'throttled' then greatest(0,coalesce(p_retry,0)) else 0 end);
  v_state := case when p_result = 'accepted' then 'sent' when p_result = 'unknown' then 'uncertain'
    when p_result = 'permanent' or e.attempts >= 5 then 'dead' else 'queued' end;
  if p_result = 'throttled' then
    update private.loft_security_delivery_config set cooldown_until = clock_timestamp()+make_interval(secs=>v_wait) where singleton;
  end if;
  update private.loft_security_outbox set state = v_state, result = p_result, lease = null, lease_until = null,
    ready_at = case when v_state = 'queued' then clock_timestamp()+make_interval(secs=>v_wait) else ready_at end,
    finished_at = case when v_state <> 'queued' then clock_timestamp() end
    where id = p_id;
  return true;
end;
$$;

-- Owner may schedule this separately, after the compatible Store is deployed.
create function private.loft_security_wake()
returns void language plpgsql security invoker set search_path = '' as $$
declare v_bearer text;
begin
  if not exists (select 1 from private.loft_security_delivery_config where singleton and enabled) then return; end if;
  select decrypted_secret into strict v_bearer from vault.decrypted_secrets where name = 'loft_maintenance_bearer';
  perform net.http_post(
    url := 'https://loft-store-24bz.vercel.app/api/maintenance?job=security-notifications',
    headers := jsonb_build_object('Content-Type','application/json','Authorization','Bearer '||v_bearer),
    body := '{}'::jsonb, timeout_milliseconds := 20000);
end;
$$;

create function private.loft_security_delivery_status()
returns table(state text, total bigint, oldest timestamptz, last_result_at timestamptz)
language sql stable security invoker set search_path = '' as $$
  select q.state,count(*),min(q.occurred_at),max(q.finished_at)
  from private.loft_security_outbox q group by q.state
$$;

revoke all on function private.loft_security_bind_owner(text,text,text),private.loft_security_set_enabled(boolean),
  private.loft_security_current_subjects(),private.loft_security_enqueue(text,text,text,smallint,timestamptz),
  private.loft_security_revoke_admin_sessions(uuid),private.loft_security_wake(),
  private.loft_security_delivery_status() from public, anon, authenticated, service_role;
revoke all on function public.loft_security_collect(),public.loft_security_claim(),
  public.loft_security_finish(uuid,uuid,text,integer) from public, anon, authenticated, service_role;
grant execute on function public.loft_security_collect(),public.loft_security_claim(),
  public.loft_security_finish(uuid,uuid,text,integer) to service_role;
commit;
