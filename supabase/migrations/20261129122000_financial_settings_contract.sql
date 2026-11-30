begin;
-- Apply only after both applications use the expanded API and the Owner has
-- verified the current beneficiary. Orders created by the old Store can finish
-- under the original version before this step.
revoke execute on function public.store_create_order(text,jsonb,uuid) from public,anon,authenticated,service_role;
alter policy storefront_settings on public.settings
  using (key in ('exchange_rate','sale_mode_enabled','delivery_price','free_delivery_threshold'));
-- The general admin SELECT policy would still disclose the retired projection.
create policy store_withhold_legacy_payment_details on public.settings as restrictive
  for select to anon,authenticated using (key <> 'payment_cards');
update private.store_financial_cutover set enabled=true where singleton;
commit;
