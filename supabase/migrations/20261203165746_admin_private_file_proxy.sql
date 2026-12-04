begin;

create table private.store_admin_private_storage_config (
  singleton boolean primary key default true check (singleton),
  enforced boolean not null default false
);
insert into private.store_admin_private_storage_config default values;
alter table private.store_admin_private_storage_config enable row level security;
revoke all on private.store_admin_private_storage_config from public, anon, authenticated, service_role;

-- A public bucket bypasses object RLS on the public serving endpoint.
-- Refuse installation if the deployment does not match the private bucket inventory.
do $$
begin
  if (select count(*) from storage.buckets where not public and id in (
    'payment-screenshots','china-requests','refund-proofs','campaign-media'
  )) <> 4 then
    raise exception 'Expected four private Admin document buckets';
  end if;
end;
$$;

create function private.store_admin_storage_proxy_enforced()
returns boolean language sql stable security definer set search_path = '' as $$
  select coalesce((select enforced from private.store_admin_private_storage_config where singleton), true)
$$;
revoke all on function private.store_admin_storage_proxy_enforced() from public, anon, authenticated, service_role;
grant execute on function private.store_admin_storage_proxy_enforced() to anon, authenticated;

-- Restrictive policies intersect any additional hosted permissions. The
-- server-owned operation context distinguishes standard writes from URL
-- issuance and prevents copy/move from a private bucket to a public one.
create policy store_admin_private_proxy_read on storage.objects as restrictive
for select to anon, authenticated using (
  bucket_id not in ('payment-screenshots','china-requests','refund-proofs','campaign-media')
  or not (select private.store_admin_storage_proxy_enforced())
  or (select storage.allow_any_operation(array['object.upload','object.upload_update','object.delete','object.delete_many']))
);
create policy store_admin_private_proxy_insert on storage.objects as restrictive
for insert to anon, authenticated with check (
  bucket_id not in ('payment-screenshots','china-requests','refund-proofs','campaign-media')
  or not (select private.store_admin_storage_proxy_enforced())
  or (select storage.allow_any_operation(array['object.upload','object.upload_update']))
);
create policy store_admin_private_proxy_update on storage.objects as restrictive
for update to anon, authenticated using (
  bucket_id not in ('payment-screenshots','china-requests','refund-proofs','campaign-media')
  or not (select private.store_admin_storage_proxy_enforced())
  or (select storage.allow_any_operation(array['object.upload','object.upload_update']))
) with check (
  bucket_id not in ('payment-screenshots','china-requests','refund-proofs','campaign-media')
  or not (select private.store_admin_storage_proxy_enforced())
  or (select storage.allow_any_operation(array['object.upload','object.upload_update']))
);
create policy store_admin_private_proxy_delete on storage.objects as restrictive
for delete to anon, authenticated using (
  bucket_id not in ('payment-screenshots','china-requests','refund-proofs','campaign-media')
  or not (select private.store_admin_storage_proxy_enforced())
  or (select storage.allow_any_operation(array['object.delete','object.delete_many']))
);

-- Resolve only records visible to this caller through existing RLS. Neither
-- the path nor the bucket is passed to the function by the caller.
create function public.store_admin_private_file(p_kind text, p_id text, p_item integer default null)
returns jsonb language plpgsql stable security invoker set search_path = '' as $$
declare
  v_ref text;
  v_items jsonb;
  v_item jsonb;
  v_buyer text;
  v_request text;
  v_bucket text;
  v_path text;
  v_status jsonb;
  v_id bigint;
begin
  v_status := public.store_admin_session_status();
  if (v_status->>'allowed') is distinct from 'true' then
    raise exception 'Administrative access required' using errcode = '42501';
  end if;

  if p_kind = 'campaign' then
    if p_item is null and p_id ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' then
      select image_ref into v_ref from public.campaigns where id = p_id::uuid;
    end if;
  elsif p_id ~ '^[1-9][0-9]{0,18}$' and p_id::numeric <= 9223372036854775807 then
    v_id := p_id::bigint;
    case p_kind
      when 'receipt' then
        select payment_screenshot_url, user_id into v_ref, v_buyer from public.orders where id = v_id and p_item is null;
        v_bucket := 'payment-screenshots';
      when 'refund' then
        select proof_url into v_ref from public.refunds where id = v_id and p_item is null;
      when 'request' then
        select image_url, user_id into v_ref, v_buyer from public.china_requests where id = v_id and p_item is null;
        v_bucket := 'china-requests';
      when 'order-photo' then
        if p_item >= 0 then
          select items, special_order_id, user_id into v_items, v_request, v_buyer
          from public.orders where id = v_id;
          if jsonb_typeof(v_items) = 'string' then
            begin
              v_items := (v_items #>> '{}')::jsonb;
            exception when invalid_text_representation then
              v_items := null;
            end;
          end if;
          if jsonb_typeof(v_items) = 'array' then
            v_item := v_items->p_item;
          end if;
          if v_item->>'isSpecialOrder' = 'true' or nullif(v_item->>'specialRequestId','') is not null then
            v_bucket := 'china-requests';
            v_request := coalesce(nullif(v_item->>'specialRequestId',''),nullif(v_request,''));
            if v_request is null then
              -- Old rows without a linked request can use an owner-bound snapshot.
              v_ref := nullif(v_item->>'image','');
            elsif v_request ~ '^[1-9][0-9]{0,18}$' then
              if v_request::numeric <= 9223372036854775807 then
                -- The request row is authoritative; a cart snapshot cannot override it.
                select image_url into v_ref from public.china_requests
                where id = v_request::bigint and user_id = v_buyer;
              end if;
            end if;
          end if;
        end if;
      else null;
    end case;
  end if;

  if v_bucket is not null and v_ref is not null then
    -- Authorize the object namespace before the server may use its privileged key.
    -- The API separately checks the origin and each component of the canonical path.
    if starts_with(v_ref, 'private:' || v_bucket || '/') then
      v_path := substr(v_ref, length('private:' || v_bucket || '/') + 1);
    else
      v_path := substring(v_ref from '^https?://[^/]+/storage/v1/object/public/' || v_bucket || '/(.+)$');
    end if;
    if v_buyer is null or v_buyer !~ '^[0-9]+$' or v_path is null
       or not starts_with(v_path, v_buyer || '/')
       or (p_kind = 'receipt' and split_part(v_path, '/', 3) <> '' and split_part(v_path, '/', 2) <> p_id) then
      v_ref := null;
    end if;
  end if;
  if p_kind = 'refund' and not coalesce(starts_with(v_ref, 'private:refund-proofs/' || p_id || '/'), false) then
    v_ref := null;
  end if;

  return jsonb_build_object('reference', v_ref, 'expiresAt', v_status->'expiresAt');
end;
$$;
revoke all on function public.store_admin_private_file(text,text,integer) from public, anon, authenticated, service_role;
grant execute on function public.store_admin_private_file(text,text,integer) to authenticated;

commit;
