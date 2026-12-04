import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { randomBytes } from 'node:crypto'
import { localAuth, sql } from './session-fixture.mjs'
import { localProject } from './instance.mjs'
import { processSecurityNotifications } from '../../server/securityNotifications.ts'

const { account, client, enroll, verifyTotp, otp, owner } = await localAuth()
const rpc = async (api, fn, args) => {
  const result = await api.rpc(fn, args)
  assert.ok(!result.error, fn + ': ' + (result.error?.code ?? ''))
  return result.data
}
const id = value => { assert.match(value, /^[a-f0-9-]{36}$/); return value }
const admin = await account()
const factor = await enroll(admin.api)
const approval = id(sql(`select private.store_approve_admin('${id(admin.id)}','${id(factor.factorId)}')`))
sql(`select private.store_activate_admin('${admin.id}','${approval}')`)
const eventNames = since => sql(`select coalesce(string_agg(payload->>'action',',' order by created_at),'')
  from auth.audit_log_entries where created_at >= '${since}' and payload->>'actor_id' = '${admin.id}';`)
const collect = () => rpc(owner, 'loft_security_collect')
const scalar = (kind, column = 'count(*)') =>
  sql(`select ${column} from private.loft_security_outbox where kind='${kind}';`)
const status = () => sql("select string_agg(kind||':'||state,',' order by kind) from private.loft_security_outbox")
assert.equal(sql('select enabled from private.loft_security_delivery_config'), 'f')
await collect()
assert.equal(sql('select count(*) from private.loft_security_outbox'), '0')
assert.throws(() => sql("select private.loft_security_bind_owner('-123456789','123456789','ru')"))
assert.throws(() => sql("select private.loft_security_bind_owner('123456780','123456789','ru')"))
assert.throws(() => sql("select private.loft_security_set_enabled(true)"))
sql("select private.loft_security_bind_owner('123456789','123456789','uz'); select private.loft_security_set_enabled(true)")
assert.throws(() => sql("select private.loft_security_bind_owner('123456789','123456789','ru')"))
try {
  assert.ok((await client().rpc('loft_security_claim')).error)
  assert.ok((await admin.api.rpc('loft_security_collect')).error)
  assert.ok((await admin.api.rpc('loft_security_finish',{p_id:admin.id,p_lease:admin.id,p_result:'accepted'})).error)
  for (const role of ['anon','authenticated','service_role']) {
    assert.equal(sql(`select has_table_privilege('${role}','private.loft_security_outbox','select')`), 'f')
    assert.equal(sql(`select has_function_privilege('${role}','private.loft_security_bind_owner(text,text,text)','execute')`), 'f')
  }
  for (const role of ['anon','authenticated']) {
    assert.equal(sql(`select has_table_privilege('${role}','auth.audit_log_entries','select')`), 'f')
  }
  await collect()
  assert.equal(sql('select count(*) from private.loft_security_outbox'), '0', 'pre-activation events stay historical')
  const browser = client()
  let mark = sql('select clock_timestamp()')
  assert.ok((await browser.auth.signInWithPassword({email:admin.email,password:'synthetic-wrong-password'})).error)
  assert.equal(eventNames(mark), '')
  assert.ok(!(await browser.auth.signInWithPassword({email:admin.email,password:admin.password})).error)
  await collect()
  assert.equal(scalar('mfa_login'), '0')
  mark = sql('select clock_timestamp()')
  const incorrect = otp(factor.secret) === '000000' ? '111111' : '000000'
  assert.ok((await browser.auth.mfa.challengeAndVerify({factorId:factor.factorId,code:incorrect})).error)
  assert.equal(eventNames(mark), 'challenge_created')
  await collect()
  assert.equal(scalar('mfa_login'), '0')
  await verifyTotp(browser, factor.factorId, factor.secret)
  assert.equal(await rpc(browser,'store_is_admin'), true)
  await collect()
  assert.equal(scalar('mfa_login'), '1')
  await collect()
  assert.equal(scalar('mfa_login','sum(event_count)'), '1')
  console.log('PASS real local Auth: invalid password, invalid TOTP, AAL1, approved AAL2, session dedupe')

  const unapproved = await enroll(browser)
  assert.equal(await rpc(browser,'store_is_admin'), false)
  await collect()
  assert.equal(scalar('mfa_login','sum(event_count)'), '1')
  assert.equal(scalar('factor_added'), '1')
  const second = client()
  assert.ok(!(await second.auth.signInWithPassword({email: admin.email,password:admin.password})).error)
  await verifyTotp(second, factor.factorId, factor.secret)
  await collect()
  assert.equal(scalar('mfa_login','sum(event_count)'), '2')
  await collect()
  assert.equal(scalar('mfa_login','sum(event_count)'), '2')

  const withdrawn = await owner.auth.admin.mfa.deleteFactor({userId:admin.id,id:unapproved.factorId})
  assert.ok(!withdrawn.error, withdrawn.error?.code)
  const newCredentials = {
    email:'fixture-security-'+randomBytes(8).toString('hex')+'@example.test',
    password:randomBytes(24).toString('base64url'),
  }
  const updated = await owner.auth.admin.updateUserById(admin.id,{...newCredentials,email_confirm:true})
  assert.ok(!updated.error)
  await collect()
  for (const kind of ['password_changed','email_changed','factor_removed']) assert.equal(scalar(kind), '1')
  await collect()
  assert.equal(scalar('email_changed'), '1')
  console.log('PASS actual Auth credential and verified MFA changes, with repeat ingestion and aggregation')

  const independentClaim = async () => {
    const { stdout } = await promisify(execFile)('docker',['exec','supabase_db_'+localProject,'psql','-X','-qAt',
      '-v','ON_ERROR_STOP=1','-U','postgres','-c','select public.loft_security_claim()'])
    return stdout.trim() ? JSON.parse(stdout) : null
  }
  const claims = (await Promise.all([independentClaim(),independentClaim()])).filter(Boolean)
  assert.equal(claims.length,1)
  const [claimed] = claims
  assert.equal(claimed.severity,3)
  assert.equal(claimed.chat,'123456789')
  assert.equal(await rpc(owner,'loft_security_finish',{p_id:claimed.id,p_lease:admin.id,p_result:'accepted'}),false)
  assert.equal(await rpc(owner,'loft_security_finish',{p_id:claimed.id,p_lease:claimed.lease,p_result:'throttled',p_retry:120}),true)
  assert.equal(await rpc(owner,'loft_security_claim'),null)
  sql("update private.loft_security_delivery_config set cooldown_until='-infinity'; update private.loft_security_outbox set ready_at=now()-interval '1 second' where result='throttled'")
  const mock = async (url, opts) => {
    assert.equal(new URL(url).hostname,'api.telegram.org')
    assert.equal(JSON.parse(opts.body).chat_id,'123456789')
    assert.match(JSON.parse(opts.body).text,/LOFT SECURITY/)
    assert.doesNotMatch(JSON.parse(opts.body).text, /example\.test/)
    throw new Error('test network reset')
  }
  await processSecurityNotifications(owner,'synthetic-token',mock)
  assert.match(status(),/uncertain/)
  const interrupted = await independentClaim()
  assert.ok(interrupted)
  sql(`update private.loft_security_outbox set lease_until=now()-interval '1 second' where id='${id(interrupted.id)}'`)
  await independentClaim()
  assert.equal(sql(`select state from private.loft_security_outbox where id='${interrupted.id}'`),'uncertain')
  console.log('PASS PostgreSQL concurrent claims, forged lease denial, 429 cooldown, ambiguous and interrupted delivery')
  const fresh = client()
  assert.ok(!(await fresh.auth.signInWithPassword(newCredentials)).error)
  await verifyTotp(fresh,factor.factorId,factor.secret)
  assert.equal(await rpc(fresh,'store_is_admin'),true)
  assert.ok(Number(sql(`select private.loft_security_revoke_admin_sessions('${admin.id}')`)) > 0)
  await collect()
  assert.equal(scalar('sessions_revoked'),'1')
  assert.equal(sql(`select count(*) from auth.sessions where user_id='${admin.id}'`),'0')
  // Owner recovery is always a critical event, even though membership is removed.
  sql(`select private.store_begin_admin_recovery('${admin.id}')`)
  await collect()
  assert.equal(scalar('owner_recovery'),'1')
  const candidate = await account()
  const candidateFactor = await enroll(candidate.api)
  const permit = id(sql(`select private.store_approve_admin('${id(candidate.id)}','${id(candidateFactor.factorId)}')`))
  sql(`select private.store_activate_admin('${candidate.id}','${permit}')`)
  await collect()
  assert.equal(scalar('admin_access_changed'),'1')
  assert.equal(sql(`select count(*) from private.loft_security_receipts r join auth.sessions s
    on r.source = 'auth_session' and s.id::text = r.source_id where s.user_id = '${candidate.id}'`), '0',
  'Factor enrollment before administrative activation must not be reported as an approved login')
  sql('select private.loft_security_wake()')
  console.log('PASS trusted activation, Owner recovery and explicit session revocation, with inert scheduling transport')
} finally {
  sql('select private.loft_security_set_enabled(false)')
}
