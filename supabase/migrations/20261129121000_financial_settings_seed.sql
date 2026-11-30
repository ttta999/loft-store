begin;
lock table public.settings in share row exclusive mode;

-- Seed the currently verified configuration only. Existing transfer orders
-- remain unversioned, including when they happen to predate the current setting.
insert into private.store_financial_revisions(kind,version,value)
select 'cards',1,private.store_normalize_financial('cards',value) from public.settings where key='payment_cards'
union all
select 'rate',1,private.store_normalize_financial('rate',jsonb_build_object('rate',value->'rate','source','manual'))||'{"source":"legacy"}'
  from public.settings where key='exchange_rate'
union all
select 'sale',1,private.store_normalize_financial('sale',value) from public.settings where key='sale_mode_enabled'
union all
select 'delivery',1,private.store_normalize_financial('delivery',jsonb_build_object(
  'price_usd',coalesce(price.value->'price_usd',to_jsonb(round((price.value->>'price')::numeric/(rate.value->>'rate')::numeric,2))),
  'threshold_usd',coalesce(threshold.value->'amount_usd',to_jsonb(round((threshold.value->>'amount')::numeric/(rate.value->>'rate')::numeric,2)))))
  from public.settings price,public.settings threshold,public.settings rate
  where price.key='delivery_price' and threshold.key='free_delivery_threshold' and rate.key='exchange_rate';
do $$ begin
  if (select count(*) from private.store_financial_revisions)<>4 then raise exception 'Finance seed is incomplete'; end if;
end $$;
insert into private.store_financial_heads(kind,version,anchor_version)
  select kind,version,case when kind='rate' then version end from private.store_financial_revisions;

create function private.store_block_direct_finance() returns trigger
language plpgsql set search_path='' as $$
declare protected text[]:=array['payment_cards','exchange_rate','sale_mode_enabled','delivery_price','free_delivery_threshold'];
begin
  if current_user in ('anon','authenticated','service_role') and (
    (tg_op<>'INSERT' and old.key=any(protected)) or (tg_op<>'DELETE' and new.key=any(protected))
  ) then raise insufficient_privilege; end if;
  if tg_op='DELETE' then return old; end if;
  return new;
end $$;
revoke all on function private.store_block_direct_finance() from public,anon,authenticated,service_role;
create trigger store_no_direct_finance before insert or update or delete on public.settings
  for each row execute function private.store_block_direct_finance();
-- This SECURITY DEFINER routine could otherwise still update the two delivery keys.
revoke execute on function public.store_admin_save_delivery(numeric,numeric) from public,anon,authenticated,service_role;

alter table public.orders add column payment_details_version bigint;
alter table public.orders add column payment_details_kind text generated always as ('cards'::text) stored;
alter table public.orders add constraint store_order_payment_details_fk
  foreign key(payment_details_kind,payment_details_version) references private.store_financial_revisions(kind,version);
alter table public.orders add constraint store_no_cash_payment_details check (payment_method='online_card' or payment_details_version is null);
create index store_orders_payment_details_version on public.orders(payment_details_version) where payment_details_version is not null;

create function private.store_pin_payment_details() returns trigger
language plpgsql security definer set search_path='' as $$
begin
  if new.total_price_usd is null or new.total_price_usd not between 0.01 and 50000 or new.total_price_usd<>round(new.total_price_usd,2)
    or new.total_price_uzs is null or new.total_price_uzs not between 1 and 5000000000 or new.total_price_uzs<>round(new.total_price_uzs)
  then raise exception 'Invalid financial total' using errcode='22023'; end if;
  new.payment_details_version:=null;
  if new.payment_method='online_card' then
    select version into strict new.payment_details_version from private.store_financial_heads where kind='cards' for share;
  end if;
  return new;
end $$;
revoke all on function private.store_pin_payment_details() from public,anon,authenticated,service_role;
create trigger store_pin_order_payment_details before insert on public.orders for each row execute function private.store_pin_payment_details();

create function private.store_protect_payment_details_version() returns trigger
language plpgsql set search_path='' as $$
begin
  if current_user in ('anon','authenticated','service_role') and old.payment_details_version is distinct from new.payment_details_version then
    raise insufficient_privilege;
  end if;
  return new;
end $$;
revoke all on function private.store_protect_payment_details_version() from public,anon,authenticated,service_role;
create trigger store_protect_order_payment_details before update of payment_details_version on public.orders
  for each row execute function private.store_protect_payment_details_version();

create function public.store_checkout_payment_version() returns bigint
language sql stable security definer set search_path='' as $$
  select version from private.store_financial_heads where kind='cards'
$$;

create function public.store_create_order_versioned(p_user text,p_payload jsonb,p_key uuid,p_payment_version bigint default null)
returns jsonb language plpgsql security definer set search_path='' as $$
declare current_version bigint; prior jsonb;
begin
  -- Serialize retries and preserve an already committed order's original instructions.
  perform pg_advisory_xact_lock(hashtextextended('store-user:'||p_user,0));
  select to_jsonb(o) into prior from public.orders o where o.user_id=p_user and o.request_key=p_key;
  if found then return prior; end if;
  if p_payload->>'payment_method'='online_card' then
    select version into strict current_version from private.store_financial_heads where kind='cards' for share;
    if current_version is distinct from p_payment_version then raise exception 'Payment details changed' using errcode='40001'; end if;
  end if;
  return public.store_create_order(p_user,p_payload,p_key);
end $$;

create function public.store_payment_instructions(p_user text,p_order bigint) returns jsonb
language sql stable security definer set search_path='' as $$
  select case when o.payment_details_version is null then jsonb_build_object('state','review_required')
    else jsonb_build_object('state','ready','version',o.payment_details_version,'card',r.value->o.order_currency) end
  from public.orders o left join private.store_financial_revisions r on r.kind='cards' and r.version=o.payment_details_version
  where o.id=p_order and o.user_id=p_user and o.payment_method='online_card' and o.status='Ожидает оплаты'
    and o.payment_status='pending' and (o.reservation_expires_at is null or o.reservation_expires_at>now())
    and o.receipt_submitted_at is null and o.payment_screenshot_url is null and o.checkout_abandoned_at is null
$$;

revoke all on function public.store_checkout_payment_version(),public.store_create_order_versioned(text,jsonb,uuid,bigint),
  public.store_payment_instructions(text,bigint) from public,anon,authenticated,service_role;
grant execute on function public.store_checkout_payment_version(),public.store_create_order_versioned(text,jsonb,uuid,bigint),
  public.store_payment_instructions(text,bigint) to service_role;

create function private.store_validate_financial_product() returns trigger
language plpgsql set search_path='' as $$
begin
  if new.price_usd is null or new.price_usd not between 0.01 and 10000 or new.price_usd<>round(new.price_usd,2)
    or (new.sale_price is not null and (new.sale_price not between 0.01 and 10000 or new.sale_price>=new.price_usd or new.sale_price<>round(new.sale_price,2)))
  then raise exception 'Invalid product price' using errcode='22023'; end if;
  return new;
end $$;
revoke all on function private.store_validate_financial_product() from public,anon,authenticated,service_role;
create trigger store_financial_product before insert or update of price_usd,sale_price on public.products
  for each row execute function private.store_validate_financial_product();
create function private.store_validate_special_quote() returns trigger
language plpgsql set search_path='' as $$
begin
  if new.manager_price is not null and (new.manager_price not between 0.01 and 50000 or new.manager_price<>round(new.manager_price,2)) then
    raise exception 'Invalid special order price' using errcode='22023';
  end if;
  return new;
end $$;
revoke all on function private.store_validate_special_quote() from public,anon,authenticated,service_role;
create trigger store_financial_special_quote before insert or update of manager_price on public.china_requests
  for each row execute function private.store_validate_special_quote();
commit;
