begin;

-- Install behind an Owner-only switch. Existing Admin builds retain Security 1
-- until the compatible build has established and verified a tracked session.
create table private.store_admin_session_config (
  singleton boolean primary key default true check (singleton),
  enforced_at timestamptz
);
insert into private.store_admin_session_config default values;
create table private.store_admin_session_activity (
  session_id uuid primary key references auth.sessions(id) on delete cascade,
  last_activity_at timestamptz not null
);
alter table private.store_admin_session_config enable row level security;
alter table private.store_admin_session_activity enable row level security;
revoke all on private.store_admin_session_config, private.store_admin_session_activity
  from public, anon, authenticated, service_role;

-- This is the existing Security 1 check, with the Auth session ID returned for
-- the additional deadline checks. JWT and Auth DB must both indicate AAL2.
create function private.store_verified_admin_session()
returns table (session_id uuid, created_at timestamptz)
language sql stable security definer set search_path = '' as $$
  select s.id, s.created_at
  from private.store_admins a
  join auth.users u on u.id = a.user_id and u.email_confirmed_at is not null
    and u.deleted_at is null and (u.banned_until is null or u.banned_until <= statement_timestamp())
  join auth.sessions s on s.user_id = a.user_id
    and s.id = case
      when ((select auth.jwt())->>'session_id') ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
      then ((select auth.jwt())->>'session_id')::uuid
    end
  join auth.mfa_factors f on f.id = a.approved_factor_id and f.user_id = a.user_id
    and f.factor_type = 'totp' and f.status = 'verified'
  where a.user_id = (select auth.uid())
    and (select auth.jwt())->>'aal' = 'aal2' and s.aal = 'aal2' and s.factor_id = f.id
    and (s.not_after is null or s.not_after > statement_timestamp())
$$;

create function private.store_admin_session_deadline(p_created timestamptz, p_last_activity timestamptz)
returns timestamptz
language sql immutable strict set search_path = '' as $$
  select least(p_created + interval '12 hours', p_last_activity + interval '30 minutes')
$$;

-- Reusing the existing entry point makes prior RLS policies and admin RPCs
-- enforce the same restriction, including calls made without the Admin UI.
create or replace function public.store_is_admin()
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (
    select 1
    from private.store_verified_admin_session() s
    cross join private.store_admin_session_config c
    left join private.store_admin_session_activity a on a.session_id = s.session_id
    where c.enforced_at is null
       or private.store_admin_session_deadline(s.created_at, a.last_activity_at) > statement_timestamp()
  )
$$;

create function public.store_admin_session_status()
returns jsonb language sql stable security definer set search_path = '' as $$
  with session_state as (
    select c.enforced_at,
           private.store_admin_session_deadline(s.created_at, a.last_activity_at) as deadline,
           s.session_id is not null as verified
    from private.store_admin_session_config c
    left join private.store_verified_admin_session() s on true
    left join private.store_admin_session_activity a on a.session_id = s.session_id
  )
  select coalesce((
    select jsonb_build_object(
      'allowed', verified and (enforced_at is null or coalesce(deadline > statement_timestamp(), false)),
      'enforced', enforced_at is not null,
      'expiresAt', case when enforced_at is not null and verified then deadline end,
      'checkedAt', statement_timestamp()
    )
    from session_state
  ), jsonb_build_object('allowed', false, 'enforced', true))
$$;

-- Register once after a fresh password login and verified TOTP. A recovery
-- or passwordless AAL2 session must not open the normal Admin workspace.
create function public.store_admin_begin_session()
returns boolean language plpgsql volatile security definer set search_path = '' as $$
declare
  v_session uuid;
  v_created timestamptz;
  v_now timestamptz := clock_timestamp();
begin
  select s.session_id, s.created_at into v_session, v_created
  from private.store_verified_admin_session() s;
  if v_session is null or v_created <= v_now - interval '5 minutes' or v_created > v_now then
    return false;
  end if;
  if not exists (
    select 1 from auth.mfa_amr_claims m
    where m.session_id = v_session and m.authentication_method = 'password'
  ) or not exists (
    select 1 from auth.mfa_amr_claims m
    where m.session_id = v_session and m.authentication_method = 'totp'
  ) then
    return false;
  end if;
  insert into private.store_admin_session_activity (session_id, last_activity_at)
  values (v_session, v_now)
  on conflict (session_id) do nothing;
  return true;
end;
$$;

-- This endpoint can extend a live session only. It never creates a row.
-- Check server time after the row lock so a request queued across expiry
-- cannot revive the session. A second tab shares the same tracked row.
create function public.store_admin_touch_session()
returns boolean language plpgsql volatile security definer set search_path = '' as $$
declare
  v_session uuid;
  v_created timestamptz;
  v_previous timestamptz;
  v_now timestamptz;
begin
  select s.session_id, s.created_at into v_session, v_created
  from private.store_verified_admin_session() s;
  if v_session is null then return false; end if;
  select a.last_activity_at into v_previous
    from private.store_admin_session_activity a where a.session_id = v_session for update;
  if not found then return false; end if;
  v_now := clock_timestamp();
  if private.store_admin_session_deadline(v_created, v_previous) <= v_now then return false; end if;
  if v_previous <= v_now - interval '15 seconds' then
    update private.store_admin_session_activity
    set last_activity_at = v_now where session_id = v_session;
  end if;
  return true;
end;
$$;

-- Run separately, from the trusted owner connection, with the exact ID of a
-- currently tested browser session. The parameter is never entered into app logs.
create function private.store_enable_admin_session_limits(p_verified_session uuid)
returns void language plpgsql volatile set search_path = '' as $$
begin
  perform 1 from private.store_admin_session_config where singleton for update;
  if not exists (
    select 1
    from private.store_admin_session_activity a
    join auth.sessions s on s.id = a.session_id
    join private.store_admins d on d.user_id = s.user_id and d.approved_factor_id = s.factor_id
    join auth.users u on u.id = s.user_id and u.email_confirmed_at is not null
      and u.deleted_at is null and (u.banned_until is null or u.banned_until <= statement_timestamp())
    join auth.mfa_factors f on f.id = s.factor_id and f.user_id = s.user_id
      and f.factor_type = 'totp' and f.status = 'verified'
    where a.session_id = p_verified_session and s.aal = 'aal2'
      and (s.not_after is null or s.not_after > statement_timestamp())
      and a.last_activity_at > statement_timestamp() - interval '5 minutes'
      and private.store_admin_session_deadline(s.created_at, a.last_activity_at) >
        statement_timestamp() + interval '10 minutes'
  ) then
    raise exception 'Activation requires the exact recently verified Admin session';
  end if;
  update private.store_admin_session_config set enforced_at = statement_timestamp()
  where singleton and enforced_at is null;
end;
$$;

revoke all on function private.store_verified_admin_session(),
  private.store_admin_session_deadline(timestamptz,timestamptz),
  private.store_enable_admin_session_limits(uuid) from public, anon, authenticated, service_role;
-- Preserve the existing ACL for store_is_admin, including hosted grants to
-- trusted service roles. The function itself still requires a user session.
revoke all on function public.store_is_admin() from public, anon;
revoke all on function public.store_admin_begin_session(), public.store_admin_session_status(),
  public.store_admin_touch_session() from public, anon, service_role;
grant execute on function public.store_is_admin(), public.store_admin_begin_session(),
  public.store_admin_session_status(), public.store_admin_touch_session() to authenticated;

commit;
