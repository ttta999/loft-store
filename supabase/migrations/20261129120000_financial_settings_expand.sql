begin;

create table private.store_financial_revisions (
  kind text not null check (kind in ('cards','rate','sale','delivery')),
  version bigint not null check (version > 0),
  value jsonb not null,
  created_at timestamptz not null default clock_timestamp(),
  actor_id uuid,
  primary key (kind,version)
);
create table private.store_financial_heads (
  kind text primary key,
  version bigint not null,
  anchor_version bigint,
  foreign key (kind,version) references private.store_financial_revisions(kind,version),
  foreign key (kind,anchor_version) references private.store_financial_revisions(kind,version),
  check ((kind='rate')=(anchor_version is not null) and (anchor_version is null or anchor_version<=version))
);
create table private.store_financial_cutover (
  enabled boolean not null,
  singleton boolean primary key check (singleton),
  owner_alerts_enabled boolean not null default false
);
insert into private.store_financial_cutover(enabled,singleton) values (false,true);

create table private.store_financial_quotes (
  id uuid primary key default gen_random_uuid(),
  actor_id uuid not null,
  session_id uuid not null,
  value jsonb not null,
  expires_at timestamptz not null
);
alter table private.store_financial_quotes enable row level security;
revoke all on private.store_financial_quotes from public,anon,authenticated,service_role;

create table private.store_financial_totp_attempts (
  id uuid primary key default gen_random_uuid(),
  actor_id uuid not null,
  factor_id uuid not null,
  session_id uuid unique,
  fingerprint text not null check (fingerprint ~ '^[a-f0-9]{64}$'),
  lease_until timestamptz not null,
  retain_until timestamptz not null,
  unique(factor_id,fingerprint)
);
alter table private.store_financial_totp_attempts enable row level security;
revoke all on private.store_financial_totp_attempts from public,anon,authenticated,service_role;

create table private.store_financial_grants (
  id uuid primary key default gen_random_uuid(),
  challenge_id uuid not null unique,
  actor_id uuid not null,
  session_id uuid not null,
  factor_id uuid not null,
  kind text not null check (kind in ('cards','rate','rate_restore')),
  expected_version bigint not null,
  request_id uuid not null,
  payload_hash bytea not null,
  expires_at timestamptz not null,
  used_at timestamptz
);
create index store_financial_grants_expiry on private.store_financial_grants(expires_at);
create table private.store_financial_audit (
  id bigint generated always as identity primary key,
  actor_id uuid not null,
  session_id uuid not null,
  request_id uuid not null,
  operation text not null,
  entity text not null,
  previous_version bigint not null,
  new_version bigint not null,
  previous_value jsonb not null,
  new_value jsonb not null,
  reason text,
  result text not null default 'succeeded' check (result='succeeded'),
  happened_at timestamptz not null default clock_timestamp(),
  unique(actor_id,request_id)
);
-- Delivery is activated separately after the Owner chooses a recipient and channel.
create table private.store_financial_owner_outbox (
  audit_id bigint primary key references private.store_financial_audit(id),
  message jsonb not null,
  created_at timestamptz not null default clock_timestamp(),
  delivered_at timestamptz,
  message_id bigint,
  status text not null default 'pending' check (status in ('pending','dispatching','delivered','failed','uncertain')),
  attempts integer not null default 0 check (attempts between 0 and 5),
  next_at timestamptz not null default clock_timestamp(),
  lease uuid,
  lease_until timestamptz
);
alter table private.store_financial_revisions enable row level security;
alter table private.store_financial_heads enable row level security;
alter table private.store_financial_cutover enable row level security;
alter table private.store_financial_grants enable row level security;
alter table private.store_financial_audit enable row level security;
alter table private.store_financial_owner_outbox enable row level security;
revoke all on private.store_financial_revisions,private.store_financial_heads,private.store_financial_cutover,
  private.store_financial_grants,private.store_financial_audit,private.store_financial_owner_outbox
  from public,anon,authenticated,service_role;

create function public.store_claim_financial_owner_alert() returns jsonb
language plpgsql security definer set search_path='' as $$
declare event private.store_financial_owner_outbox%rowtype;
begin
  if not (select owner_alerts_enabled from private.store_financial_cutover) then return null; end if;
  update private.store_financial_owner_outbox set status='uncertain',lease=null,lease_until=null
    where status='dispatching' and lease_until<=clock_timestamp();
  select * into event from private.store_financial_owner_outbox
    where status='pending' and next_at<=clock_timestamp() order by next_at,audit_id
    for update skip locked limit 1;
  if not found then return null; end if;
  update private.store_financial_owner_outbox set status='dispatching',attempts=attempts+1,
    lease=gen_random_uuid(),lease_until=clock_timestamp()+interval '45 seconds'
    where audit_id=event.audit_id returning * into event;
  return jsonb_build_object('id',event.audit_id,'lease',event.lease,'message',event.message);
end $$;

create function public.store_finish_financial_owner_alert(
  p_id bigint,p_lease uuid,p_outcome text,p_message_id bigint default null,p_retry_after integer default null
) returns boolean language plpgsql security definer set search_path='' as $$
begin
  if p_outcome is null or p_outcome not in ('delivered','retry','failed','uncertain')
    or (p_outcome='delivered' and (p_message_id is null or p_message_id<1))
    or (p_outcome='retry' and (p_retry_after is null or p_retry_after not between 1 and 86400))
  then raise exception 'Invalid financial alert result' using errcode='22023'; end if;
  update private.store_financial_owner_outbox
    set status=case when p_outcome='retry' then case when attempts=5 then 'failed' else 'pending' end else p_outcome end,
      next_at=case when p_outcome='retry' then clock_timestamp()+make_interval(secs=>greatest(30,p_retry_after)) else next_at end,
      delivered_at=case when p_outcome='delivered' then clock_timestamp() end,
      message_id=case when p_outcome='delivered' then p_message_id end,lease=null,lease_until=null
    where audit_id=p_id and status='dispatching' and lease=p_lease;
  return found;
end $$;

revoke all on function public.store_claim_financial_owner_alert(),public.store_finish_financial_owner_alert(bigint,uuid,text,bigint,integer)
  from public,anon,authenticated,service_role;
grant execute on function public.store_claim_financial_owner_alert(),public.store_finish_financial_owner_alert(bigint,uuid,text,bigint,integer)
  to service_role;

create function private.store_normalize_financial(p_kind text,p_value jsonb) returns jsonb
language plpgsql immutable set search_path='' as $$
declare card jsonb; code text; digits text; holder text; a numeric; b numeric; answer jsonb:='{}';
begin
  if jsonb_typeof(p_value) is distinct from 'object' then raise exception 'Invalid financial value' using errcode='22023'; end if;
  case p_kind
  when 'cards' then
    foreach code in array array['USD','UZS'] loop
      card:=p_value->code;
      if jsonb_typeof(card->'number') is distinct from 'string' or jsonb_typeof(card->'holder') is distinct from 'string' then
        raise exception 'Invalid payment details' using errcode='22023';
      end if;
      digits:=regexp_replace(card->>'number','[[:space:]]','','g');
      holder:=btrim(regexp_replace(card->>'holder','[[:space:]]+',' ','g'));
      if digits !~ '^[0-9]{16}$' or length(holder) not between 1 and 100 or holder ~ '[[:cntrl:]]' then
        raise exception 'Invalid payment details' using errcode='22023';
      end if;
      answer:=answer||jsonb_build_object(code,jsonb_build_object('number',digits,'holder',holder));
    end loop;
    return answer;
  when 'rate' then
    if jsonb_typeof(p_value->'rate') is distinct from 'number' or coalesce(p_value->>'source','') not in ('manual','cbu','fallback') then
      raise exception 'Invalid exchange rate' using errcode='22023';
    end if;
    a:=(p_value->>'rate')::numeric;
    if a not between 1000 and 100000 or a<>round(a,4) then raise exception 'Invalid exchange rate' using errcode='22023'; end if;
    return jsonb_build_object('rate',trim_scale(a),'source',p_value->>'source');
  when 'sale' then
    if jsonb_typeof(p_value->'enabled') is distinct from 'boolean' then raise exception 'Invalid sale mode' using errcode='22023'; end if;
    return jsonb_build_object('enabled',p_value->'enabled');
  when 'delivery' then
    if jsonb_typeof(p_value->'price_usd') is distinct from 'number' or jsonb_typeof(p_value->'threshold_usd') is distinct from 'number' then
      raise exception 'Invalid delivery settings' using errcode='22023';
    end if;
    a:=(p_value->>'price_usd')::numeric; b:=(p_value->>'threshold_usd')::numeric;
    if a not between 0 and 500 or b not between 0 and 10000 or a<>round(a,2) or b<>round(b,2) then
      raise exception 'Invalid delivery settings' using errcode='22023';
    end if;
    return jsonb_build_object('price_usd',trim_scale(a),'threshold_usd',trim_scale(b));
  else raise exception 'Unknown financial operation' using errcode='22023';
  end case;
end $$;

create function private.store_financial_session(p_actor uuid,p_session uuid,p_factor uuid) returns boolean
language plpgsql volatile set search_path='' as $$
begin
  -- Follow the Security 1 recovery lock order. Revocation and a save cannot both win.
  perform 1 from auth.users where id=p_actor and email_confirmed_at is not null for share;
  if not found then return false; end if;
  perform 1 from private.store_admins where user_id=p_actor and approved_factor_id=p_factor and mfa_required for share;
  if not found then return false; end if;
  perform 1 from auth.sessions where id=p_session and user_id=p_actor and factor_id=p_factor and aal='aal2'
    and (not_after is null or not_after>clock_timestamp()) for share;
  if not found then return false; end if;
  perform 1 from auth.mfa_factors where id=p_factor and user_id=p_actor and status='verified' and factor_type='totp' for share;
  return found;
end $$;

create function public.store_financial_actor() returns jsonb
language plpgsql stable security definer set search_path='' as $$
begin
  if not public.store_is_admin() then raise insufficient_privilege; end if;
  return (select jsonb_build_object('actor',a.user_id,'session',(select auth.jwt())->>'session_id','factor',a.approved_factor_id)
    from private.store_admins a where a.user_id=(select auth.uid()));
end $$;

create function public.store_financial_read(p_kind text) returns jsonb
language plpgsql stable security definer set search_path='' as $$
begin
  if not public.store_is_admin() then raise insufficient_privilege; end if;
  return (select jsonb_build_object('version',r.version,'value',r.value,'updated_at',r.created_at,
    'enabled',(select enabled from private.store_financial_cutover))
    from private.store_financial_heads h join private.store_financial_revisions r using(kind,version) where h.kind=p_kind);
end $$;

create function private.store_financial_input(p_kind text,p_value jsonb) returns jsonb
language plpgsql stable set search_path='' as $$
declare old_rate jsonb; revision bigint;
begin
  if p_kind <> 'rate_restore' then return private.store_normalize_financial(p_kind,p_value); end if;
  if jsonb_typeof(p_value->'version') is distinct from 'number' or (p_value->>'version') !~ '^[1-9][0-9]{0,14}$' then
    raise exception 'Invalid revision' using errcode='22023';
  end if;
  revision:=(p_value->>'version')::bigint;
  select r.value into old_rate from private.store_financial_revisions r where r.kind='rate' and r.version=revision;
  if old_rate is null then raise exception 'Invalid revision' using errcode='22023'; end if;
  if old_rate->>'source'='legacy' then old_rate:=old_rate||'{"source":"manual"}'; end if;
  return private.store_normalize_financial('rate',old_rate)||jsonb_build_object('restored_version',revision);
end $$;

create function public.store_issue_financial_quote(p_actor uuid,p_session uuid,p_factor uuid,p_value jsonb)
returns uuid language plpgsql security definer set search_path='' as $$
declare quote uuid; normalized jsonb;
begin
  if not private.store_financial_session(p_actor,p_session,p_factor) then raise insufficient_privilege; end if;
  normalized:=private.store_normalize_financial('rate',p_value);
  if normalized->>'source' not in ('cbu','fallback') then raise exception 'Invalid rate source' using errcode='22023'; end if;
  delete from private.store_financial_quotes where expires_at<clock_timestamp();
  insert into private.store_financial_quotes(actor_id,session_id,value,expires_at)
    values(p_actor,p_session,normalized,clock_timestamp()+interval '10 minutes') returning id into quote;
  return quote;
end $$;

create function public.store_begin_financial_totp(p_actor uuid,p_session uuid,p_factor uuid,p_fingerprint text)
returns uuid language plpgsql security definer set search_path='' as $$
declare attempt uuid;
begin
  if not private.store_financial_session(p_actor,p_session,p_factor) then raise insufficient_privilege; end if;
  if not (select enabled from private.store_financial_cutover) then raise exception 'Financial settings temporarily locked' using errcode='55000'; end if;
  delete from private.store_financial_totp_attempts where retain_until<clock_timestamp();
  update private.store_financial_totp_attempts set session_id=null where session_id=p_session and lease_until<clock_timestamp();
  insert into private.store_financial_totp_attempts(actor_id,factor_id,session_id,fingerprint,lease_until,retain_until)
  values(p_actor,p_factor,p_session,p_fingerprint,clock_timestamp()+interval '30 seconds',clock_timestamp()+interval '120 seconds')
  on conflict do nothing returning id into attempt;
  return attempt;
end $$;

create function public.store_finish_financial_totp(p_attempt uuid,p_session uuid) returns void
language sql security definer set search_path='' as $$
  update private.store_financial_totp_attempts set session_id=null where id=p_attempt and session_id=p_session
$$;

create function public.store_issue_financial_grant(
  p_actor uuid,p_session uuid,p_factor uuid,p_challenge uuid,p_attempt uuid,p_kind text,
  p_expected bigint,p_value jsonb,p_request uuid
) returns uuid language plpgsql security definer set search_path='' as $$
declare id uuid; normalized jsonb;
begin
  if not (select enabled from private.store_financial_cutover) then raise exception 'Financial settings temporarily locked' using errcode='55000'; end if;
  if p_kind is null or p_kind not in ('cards','rate','rate_restore') or p_request is null or p_expected is null
     or not private.store_financial_session(p_actor,p_session,p_factor) then raise insufficient_privilege; end if;
  -- A provider challenge recorded as verified is necessary. The server API creates it
  -- and verifies it using the same bearer session in one request before this call.
  if not exists(select 1 from auth.mfa_challenges c where c.id=p_challenge and c.factor_id=p_factor
    and c.created_at>=clock_timestamp()-interval '2 minutes' and c.verified_at>=c.created_at
    and c.verified_at>=clock_timestamp()-interval '20 seconds') then raise insufficient_privilege; end if;
  update private.store_financial_totp_attempts a set session_id=null
    where a.id=p_attempt and a.actor_id=p_actor and a.session_id=p_session and a.factor_id=p_factor and a.lease_until>clock_timestamp();
  if not found then raise insufficient_privilege; end if;
  normalized:=private.store_financial_input(p_kind,p_value);
  insert into private.store_financial_grants(challenge_id,actor_id,session_id,factor_id,kind,expected_version,request_id,payload_hash,expires_at)
  values(p_challenge,p_actor,p_session,p_factor,p_kind,p_expected,p_request,sha256(convert_to(normalized::text,'UTF8')),clock_timestamp()+interval '60 seconds')
  returning store_financial_grants.id into id;
  return id;
end $$;

create function private.store_mask_payment_details(p_cards jsonb) returns jsonb
language sql immutable set search_path='' as $$
  select jsonb_build_object('USD','•••• '||right(p_cards#>>'{USD,number}',4),'UZS','•••• '||right(p_cards#>>'{UZS,number}',4))
$$;

create function public.store_financial_save(
  p_kind text,p_expected bigint,p_value jsonb,p_request uuid,p_grant uuid default null,p_reason text default null
) returns jsonb language plpgsql security definer set search_path='' as $$
<<financial_change>>
declare actor jsonb; actor_id uuid; session_id uuid; factor_id uuid; entity text;
  old_version bigint; previous jsonb; next_value jsonb; saved jsonb; new_version bigint; event_id bigint;
  stamp timestamptz; needs_totp boolean; anchor_rate numeric; rate numeric; previous_audit jsonb; new_audit jsonb; changed_cards jsonb;
begin
  actor:=public.store_financial_actor();
  actor_id:=(actor->>'actor')::uuid; session_id:=(actor->>'session')::uuid; factor_id:=(actor->>'factor')::uuid;
  if not private.store_financial_session(actor_id,session_id,factor_id) then raise insufficient_privilege; end if;
  if not (select enabled from private.store_financial_cutover) then raise exception 'Financial settings temporarily locked' using errcode='55000'; end if;
  if p_request is null or p_expected is null or length(coalesce(p_reason,''))>500 then raise exception 'Invalid request' using errcode='22023'; end if;
  entity:=case when p_kind='rate_restore' then 'rate' else p_kind end;
  next_value:=private.store_financial_input(p_kind,p_value);
  -- Delivery's compatibility projection uses the same exchange-rate revision.
  if entity='delivery' then
    select (r.value->>'rate')::numeric into rate from private.store_financial_heads h
      join private.store_financial_revisions r using(kind,version) where h.kind='rate' for share of h;
  end if;
  select h.version,r.value into old_version,previous from private.store_financial_heads h
    join private.store_financial_revisions r using(kind,version) where h.kind=entity for update of h;
  if old_version is distinct from p_expected then raise exception 'Financial version conflict' using errcode='40001'; end if;
  if exists(select 1 from private.store_financial_audit a where a.actor_id=financial_change.actor_id and a.request_id=p_request) then
    raise exception 'Request already completed' using errcode='23505';
  end if;
  if entity='rate' then
    select (r.value->>'rate')::numeric into strict anchor_rate from private.store_financial_heads h
      join private.store_financial_revisions r on r.kind=h.kind and r.version=h.anchor_version where h.kind='rate';
  end if;
  needs_totp:=p_kind in ('cards','rate_restore') or (p_kind='rate' and (
    ((previous->>'source' is distinct from next_value->>'source') and not (previous->>'source'='legacy' and next_value->>'source'='manual')) or
    abs((next_value->>'rate')::numeric-(previous->>'rate')::numeric)*100>(previous->>'rate')::numeric*5 or
    abs((next_value->>'rate')::numeric-anchor_rate)*100>anchor_rate*5
  ));
  if p_kind='rate' and next_value->>'source' in ('cbu','fallback') and next_value is distinct from previous
     and not exists(select 1 from private.store_financial_quotes q where q.id::text=p_value->>'quote_id'
       and q.actor_id=financial_change.actor_id and q.session_id=financial_change.session_id
       and q.expires_at>clock_timestamp() and q.value=next_value) then
    raise exception 'Provider quote expired or invalid' using errcode='22023';
  end if;
  if needs_totp then
    if length(btrim(coalesce(p_reason,'')))<3 then raise exception 'Reason required' using errcode='22023'; end if;
    update private.store_financial_grants g set used_at=clock_timestamp()
      where g.id=p_grant and g.actor_id=financial_change.actor_id and g.session_id=financial_change.session_id
        and g.factor_id=financial_change.factor_id and g.kind=p_kind and g.expected_version=p_expected
        and g.request_id=p_request and g.payload_hash=sha256(convert_to(next_value::text,'UTF8'))
        and g.used_at is null and g.expires_at>clock_timestamp();
    if not found then raise exception 'Fresh TOTP required' using errcode='42501'; end if;
  end if;
  saved:=next_value-'restored_version';
  if saved=previous then return public.store_financial_read(entity); end if;
  stamp:=clock_timestamp(); new_version:=old_version+1;
  insert into private.store_financial_revisions values(entity,new_version,saved,stamp,actor_id);
  update private.store_financial_heads
    set version=new_version,anchor_version=case when entity='rate' and needs_totp then new_version else anchor_version end
    where kind=entity;
  -- Keep the existing checkout's numeric setting readers intact.
  if entity='rate' then
    update public.settings set updated_at=stamp, value=saved||jsonb_build_object('version',new_version,'updated_by','admin','updated_at',stamp) where key='exchange_rate';
  elsif entity='sale' then
    update public.settings set updated_at=stamp,value=saved||jsonb_build_object('version',new_version,'updated_by','admin','updated_at',stamp) where key='sale_mode_enabled';
  elsif entity='delivery' then
    update public.settings set updated_at=stamp,value=case key when 'delivery_price' then
      jsonb_build_object('price_usd',saved->'price_usd','price',round((saved->>'price_usd')::numeric*rate),'updated_by','admin')
    else jsonb_build_object('amount_usd',saved->'threshold_usd','amount',round((saved->>'threshold_usd')::numeric*rate),'updated_by','admin') end
      where key in ('delivery_price','free_delivery_threshold');
  end if;
  previous_audit:=case when entity='cards' then private.store_mask_payment_details(previous) else previous end;
  new_audit:=case when entity='cards' then private.store_mask_payment_details(saved) else next_value end;
  insert into private.store_financial_audit(actor_id,session_id,request_id,operation,entity,previous_version,new_version,
    previous_value,new_value,reason,happened_at)
    values(actor_id,session_id,p_request,p_kind,entity,old_version,new_version,previous_audit,new_audit,
      case p_kind when 'cards' then 'payment_details_changed' when 'rate_restore' then 'revision_restored'
        when 'rate' then case when needs_totp then 'rate_policy_exception' else 'rate_change' end
        when 'sale' then 'sale_mode_changed' when 'delivery' then 'delivery_settings_changed' end,stamp) returning id into event_id;
  if entity='cards' then
    select jsonb_object_agg(currency,new_audit->currency) into changed_cards
      from unnest(array['USD','UZS']) currency where previous->currency is distinct from saved->currency;
    insert into private.store_financial_owner_outbox(audit_id,message)
    values(event_id,jsonb_build_object('type','payment_details_changed','time',stamp,'actor',actor_id,
      'currencies',(select jsonb_agg(currency order by currency) from jsonb_object_keys(changed_cards) currency),
      'masked',changed_cards,'instruction','Verify an unexpected change'));
  end if;
  delete from private.store_financial_grants where expires_at < stamp-interval '1 day';
  return public.store_financial_read(entity);
end $$;

create function public.store_financial_history(p_before bigint default null) returns jsonb
language plpgsql stable security definer set search_path='' as $$
begin
  if not public.store_is_admin() then raise insufficient_privilege; end if;
  return (select coalesce(jsonb_agg(to_jsonb(x) order by x.id desc),'[]') from (
    select id,actor_id,request_id,operation,entity,previous_version,new_version,previous_value,new_value,reason,result,happened_at
    from private.store_financial_audit where p_before is null or id<p_before order by id desc limit 25
  ) x);
end $$;

create function public.store_financial_result(p_request uuid) returns jsonb
language plpgsql stable security definer set search_path='' as $$
begin
  if not public.store_is_admin() then raise insufficient_privilege; end if;
  return (select jsonb_build_object('entity',entity,'version',new_version) from private.store_financial_audit
    where actor_id=auth.uid() and session_id::text=(select auth.jwt())->>'session_id' and request_id=p_request);
end $$;

revoke all on function private.store_normalize_financial(text,jsonb),private.store_financial_session(uuid,uuid,uuid),
  private.store_financial_input(text,jsonb),private.store_mask_payment_details(jsonb) from public,anon,authenticated,service_role;
revoke all on function public.store_financial_actor(),public.store_financial_read(text),
  public.store_financial_save(text,bigint,jsonb,uuid,uuid,text),public.store_financial_history(bigint),public.store_financial_result(uuid),
  public.store_issue_financial_grant(uuid,uuid,uuid,uuid,uuid,text,bigint,jsonb,uuid) from public,anon,authenticated,service_role;
grant execute on function public.store_financial_actor(),public.store_financial_read(text),
  public.store_financial_save(text,bigint,jsonb,uuid,uuid,text),public.store_financial_history(bigint),public.store_financial_result(uuid) to authenticated;
revoke all on function public.store_issue_financial_quote(uuid,uuid,uuid,jsonb) from public,anon,authenticated,service_role;
grant execute on function public.store_issue_financial_quote(uuid,uuid,uuid,jsonb) to service_role;
revoke all on function public.store_begin_financial_totp(uuid,uuid,uuid,text),public.store_finish_financial_totp(uuid,uuid)
  from public,anon,authenticated,service_role;
grant execute on function public.store_begin_financial_totp(uuid,uuid,uuid,text),public.store_finish_financial_totp(uuid,uuid) to service_role;
grant execute on function public.store_issue_financial_grant(uuid,uuid,uuid,uuid,uuid,text,bigint,jsonb,uuid) to service_role;

commit;
