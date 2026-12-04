begin;

-- Installation does not schedule a job or delete any records. Schedule this
-- separately through an Owner-controlled Cron connection after validation.
create function private.store_prune_auth_audit_log()
returns integer
language plpgsql volatile security invoker
set search_path = ''
as $$
declare
  v_deleted integer;
begin
  -- Another caller or job should not wait for, or duplicate, an active batch.
  if not pg_try_advisory_xact_lock(1592827114, 498223885) then return 0; end if;
  with expired as materialized (
    select id
    from auth.audit_log_entries
    where created_at < statement_timestamp() - interval '720 hours'
    order by created_at, id
    limit 500
    for update skip locked
  )
  delete from auth.audit_log_entries a
  using expired
  where a.id = expired.id
    and a.created_at < statement_timestamp() - interval '720 hours';
  get diagnostics v_deleted = row_count;
  return v_deleted;
end;
$$;

revoke all on function private.store_prune_auth_audit_log() from public, anon, authenticated, service_role;
commit;
