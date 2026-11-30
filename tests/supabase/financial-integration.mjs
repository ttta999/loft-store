import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { spawn } from 'node:child_process'
import { localAuth, sql } from './session-fixture.mjs'

import { databaseContainer, endpoint } from './local-target.mjs'

const prefix = new URL('../../supabase/migrations/', import.meta.url)
const h = await localAuth()
assert.equal(h.url, endpoint)
assert.equal(sql('select enabled from private.store_financial_cutover'), 'f', 'Begin with expand and seed only')
process.env.SUPABASE_URL = h.url
process.env.SUPABASE_ANON_KEY = h.anonKey
process.env.SUPABASE_SERVICE_ROLE_KEY = h.serviceKey
process.env.LOFT_FINANCE_PROOF_KEY = randomBytes(32).toString('hex')
const { default: stepUp } = await import(pathToFileURL(resolve(process.env.LOFT_ADMIN_ROOT, 'api/financialStepUp.ts')).href)

const secretCards = suffix => ({
  USD: { number: '000000000000' + String(suffix).padStart(4, '0'), holder: 'Synthetic USD' },
  UZS: { number: '000000000001' + String(suffix).padStart(4, '0'), holder: 'Synthetic UZS' },
})
async function assertSuccess(promise, name) {
  const result = await promise
  assert.equal(result.error?.code ?? null, null, name + (result.error ? ': ' + result.error.message : ''))
  return result.data
}
async function reject(promise, name, code) {
  const { error } = await promise
  assert.ok(error, name)
  if (code) assert.equal(error.code, code, name)
}
async function admin() {
  const actor = await h.account()
  const factor = await h.enroll(actor.api)
  sql(`insert into private.store_admins(user_id,approved_factor_id) values ('${actor.id}','${factor.factorId}')`)
  return { ...actor, ...factor }
}
function change(kind, version, value) {
  return { p_kind:kind, p_expected:version, p_value:value, p_request:randomUUID(), p_reason:'synthetic review' }
}
const read = (api, kind) => assertSuccess(api.rpc('store_financial_read',{p_kind:kind}), 'read ' + kind)
async function proof(actor, operation, code = h.otp(actor.secret), adopt = true) {
  const session = (await actor.api.auth.getSession()).data.session
  let status = 200, body
  const response = { setHeader() {}, status(code) { status=code; return this }, json(json) { body=json }, end() {} }
  await stepUp({
    method:'POST', headers: { authorization: 'Bearer ' + session.access_token, 'content-type':'application/json' },
    body: { operation: operation.p_kind, value:operation.p_value, version:operation.p_expected, requestId:operation.p_request, code },
  },response)
  if (adopt && body?.access_token && body.refresh_token) await assertSuccess(actor.api.auth.setSession(body), 'adopt rotated authentication')
  return { status, grant:body?.grant ?? null, message:body?.error }
}
const save = (api, payload, grant = null) => api.rpc('store_financial_save', { ...payload,p_grant:grant })
function parallelSql(query) {
  return new Promise((done, fail) => {
    const child=spawn('docker',['exec','-i',databaseContainer,'psql','-XqAt','-v','ON_ERROR_STOP=1','-U','postgres','postgres'])
    let stdout='',stderr=''
    child.stdout.on('data',x=>stdout+=x)
    child.stderr.on('data',x=>stderr+=x)
    child.on('error',fail)
    child.on('exit',exit=>done({exit,stdout,stderr}))
    child.stdin.end(query)
  })
}
function dbOrder(user, currency='USD', method='online_card', product='') {
  return { user, currency, method, key: randomUUID(), payload:{
    client_name:'Synthetic Buyer',client_phone:'+998000000001', delivery_method:'pickup',
    payment_method:method, order_currency:currency,expected_total_usd:20,expected_total_uzs:240000,
    items:[{ productId:product,size:'42',quantity:1 }],
  }}
}
const buy = (o, v) => h.owner.rpc('store_create_order_versioned',{p_user:o.user,p_payload:o.payload,p_key:o.key,p_payment_version:v})
const instructions = (user,id) => assertSuccess(h.owner.rpc('store_payment_instructions',{p_user:user,p_order:id}),'read scoped instructions')

const a = await admin(), b = await admin(), buyer = await h.account()
const aSecond = h.client()
await assertSuccess(aSecond.auth.signInWithPassword({email:a.email,password:a.password}), 'second password session')
await reject(save(aSecond,change('cards',1,secretCards(1))), 'AAL1 denied')
await h.verifyTotp(aSecond,a.factorId,a.secret)
const aReenroll = h.client()
await assertSuccess(aReenroll.auth.signInWithPassword({email:a.email,password:a.password}), 'alternate password session')
await h.verifyTotp(aReenroll,a.factorId,a.secret)
await h.enroll(aReenroll)
await reject(save(aReenroll,change('cards',1,secretCards(1))), 'unapproved factor denied')
await reject(save(buyer.api,change('cards',1,secretCards(1))), 'ordinary authentication denied')
const initial = await read(a.api,'cards')
assert.equal(initial.enabled,false)
const publicRead = () => h.client().from('settings').select('key').eq('key','payment_cards')
assert.equal((await assertSuccess(publicRead(),'old Store reads transitional settings')).length,1)
await reject(a.api.from('settings').update({value:secretCards(2)}).eq('key','payment_cards'),'old Admin writes are frozen')
await reject(save(a.api,change('cards',initial.version,secretCards(2))),'new Admin writes are frozen')
console.log('PASS: old Store reads and new Admin reads during expand; legacy writes freeze; AAL1 and wrong factors rejected')

const product = randomUUID()
const seed = Math.floor(Math.random()*100000000)
const uid = n => String(800000000000+seed*10+n)
sql(`insert into public.categories(id,name_ru,name_uz,icon,is_active) values ('shoes','Synthetic','Synthetic','shoes',true)
on conflict(id) do update set is_active=true;
insert into public.products(id,name_ru,name_uz,category,price_usd,images,size_type,is_active)
values ('${product}','Synthetic','Synthetic','shoes',20,'{}','numeric',true);
insert into public.product_variants(product_id,size_value,stock) values ('${product}','42',20)`)
const oldStyle = dbOrder(uid(1),'USD','online_card',product)
const old = await assertSuccess(h.owner.rpc('store_create_order',{p_user:oldStyle.user,p_payload:oldStyle.payload,p_key:oldStyle.key}), 'old Store checkout on expanded schema')
assert.equal(old.payment_details_version,initial.version)
const versioned = dbOrder(uid(2),'UZS','online_card',product)
versioned.payload.expected_total_uzs = 20 * Number((await read(a.api,'rate')).value.rate)
const pinned = await assertSuccess(buy(versioned,initial.version),'new Store checkout on expanded schema')
assert.equal(pinned.payment_details_version,initial.version)
const versionedUsd = dbOrder(uid(8),'USD','online_card',product)
const pinnedUsd = await assertSuccess(buy(versionedUsd,initial.version),'USD checkout on expanded schema')

const legacyId = sql(`update public.orders set payment_details_version=null where id=${Number(old.id)} returning id`)
assert.equal((await instructions(oldStyle.user,Number(legacyId))).state,'review_required')
assert.equal(await instructions(uid(3),pinned.id),null)
sql(await readFile(new URL('20261129122000_financial_settings_contract.sql',prefix),'utf8'))
sql("select cron.alter_job(jobid,active:=false) from cron.job where jobname='loft-financial-owner-alerts'; notify pgrst, 'reload schema';")
assert.equal((await assertSuccess(publicRead(),'retired public projection')).length,0)
await reject(h.owner.from('orders').update({payment_details_version:null}).eq('id',pinned.id),'service role cannot replace pinned details')
await reject(h.owner.from('settings').update({value:{rate:20000}}).eq('key','exchange_rate'),'service role cannot write around RPC')
await reject(a.api.rpc('store_admin_save_delivery',{p_price_usd:0,p_threshold_usd:0}),'legacy delivery RPC revoked')
await reject(h.owner.rpc('store_create_order',{p_user:oldStyle.user,p_payload:oldStyle.payload,p_key:oldStyle.key}),'unversioned service checkout revoked')
await reject(a.api.rpc('store_issue_financial_grant',{}),'direct grant minting denied')
console.log('PASS: old and new checkout pin a version before contract; contract closes legacy paths; unknown and foreign versions stay private')

const first = change('cards',initial.version,{ ...initial.value,USD:secretCards(17).USD })
await reject(save(a.api,first),'AAL2 without fresh TOTP denied','42501')
const incorrect = await proof(a,first,h.otp(a.secret) === '000000' ? '111111' : '000000')
assert.equal(incorrect.grant,null)
const submittedCode = h.otp(a.secret)
const issued = await proof(a,first,submittedCode)
assert.equal(issued.status,200,issued.message)
assert.ok(issued.grant,'real Auth must verify fresh TOTP and mint an operation grant')
const originalAttempt = await proof({ ...a, api:aSecond },first,submittedCode)
assert.equal(originalAttempt.status,409,'same code cannot rotate a second session or issue another grant')
await reject(save(aSecond,first,issued.grant),'different session denied')
await reject(save(a.api,{ ...first,p_value:secretCards(18) },issued.grant),'changed financial payload denied')
await reject(save(a.api,{ ...first,p_kind:'rate',p_expected:(await read(a.api,'rate')).version,p_value:{ rate:90000,source:'manual' } },issued.grant),'other operation denied')
const updated = await assertSuccess(save(a.api,first,issued.grant),'approved operation commits')
assert.equal(updated.version,initial.version+1)
assert.equal((await instructions(versioned.user,pinned.id)).version,initial.version)
assert.equal((await instructions(versioned.user,pinned.id)).card.number,initial.value.UZS.number)
assert.equal((await instructions(versionedUsd.user,pinnedUsd.id)).card.number,initial.value.USD.number)
assert.notEqual((await instructions(versionedUsd.user,pinnedUsd.id)).card.number,first.p_value.USD.number)
await reject(save(a.api,first,issued.grant),'used grant cannot commit twice')
assert.equal((await assertSuccess(a.api.rpc('store_financial_result',{p_request:first.p_request}),'resolving uncertain response')).version,updated.version)

const exp = change('cards',updated.version,secretCards(19))
const expired = await proof(await admin(),exp)
assert.ok(expired.grant)
sql(`update private.store_financial_grants set expires_at=clock_timestamp()-interval '1 second' where id='${expired.grant}'`)
await reject(save(b.api,exp,expired.grant),'expired grant denied')

const revoked = await admin()
const revokeOp = change('cards',updated.version,secretCards(20))
const revokedProof = await proof(revoked,revokeOp)
assert.ok(revokedProof.grant)
const revIdentity = await assertSuccess(revoked.api.rpc('store_financial_actor'),'session before revocation')
sql(`delete from auth.sessions where id='${revIdentity.session}'`)
await reject(save(revoked.api,revokeOp,revokedProof.grant),'revoked server session denied')
const lostResponse = await admin()
const lost = change('cards',updated.version,secretCards(22))
const pendingResponse = await proof(lostResponse,lost,h.otp(lostResponse.secret),false)
assert.ok(pendingResponse.grant)
const recovered = await lostResponse.api.auth.refreshSession()
assert.ok(!recovered.error && recovered.data.session?.user.id===lostResponse.id, 'recover the local GoTrue session after losing the rotation response')
assert.equal(await assertSuccess(lostResponse.api.rpc('store_financial_result',{p_request:lost.p_request}),'lost response did not commit'),null)
await reject(save(lostResponse.api,lost),'recovered session alone never commits the write','42501')
console.log('PASS: real GoTrue verification, code replay, payload/session binding, expiry, revocation and recovery after a lost response')

const race = change('cards',updated.version,secretCards(21))
const raceProof = await proof(b,race)
assert.ok(raceProof.grant)
const identity = await assertSuccess(b.api.rpc('store_financial_actor'),'approved session')
const claims = JSON.stringify({ sub:identity.actor,role:'authenticated',aal:'aal2',session_id:identity.session })
const signedContext = `begin; set local role authenticated; select set_config('request.jwt.claims','${claims}',true); select pg_backend_pid();`
const query = `select public.store_financial_save('cards',${race.p_expected},'${JSON.stringify(race.p_value)}'::jsonb,'${race.p_request}','${raceProof.grant}','synthetic review')->>'version';`
const checkout = dbOrder(uid(4),'USD','online_card',product)
const checkoutSql = `begin; select pg_backend_pid(); select (public.store_create_order_versioned('${checkout.user}','${JSON.stringify(checkout.payload)}'::jsonb,'${checkout.key}',${updated.version}))->>'payment_details_version'; commit;`
const firstConnection = parallelSql(`${signedContext}${query}select pg_sleep(0.3);commit;`)
await new Promise(done=>setTimeout(done,75))
const [winner,second,orderRace] = await Promise.all([firstConnection,parallelSql(`${signedContext}${query}commit;`),parallelSql(checkoutSql)])
assert.equal(Number(winner.exit === 0)+Number(second.exit === 0),1)
const winnerPid = winner.stdout.split('\n')[1]
assert.notEqual(winnerPid,second.stdout.split('\n')[1])
assert.notEqual(winnerPid,orderRace.stdout.split('\n')[0])
if (orderRace.exit === 0) assert.equal(Number(orderRace.stdout.trim().split('\n').at(-1)),updated.version)
else assert.match(orderRace.stderr,/Payment details changed/)
assert.equal(sql(`select count(*) from private.store_financial_audit where request_id='${race.p_request}'`),'1')
console.log('PASS: independent PostgreSQL connections consume a grant once and serialize version change with checkout')

const current = (await read(a.api,'cards')).version
const cash = dbOrder(uid(5),'USD','upon_receipt',product)
assert.equal((await assertSuccess(buy(cash,null),'cash checkout')).payment_details_version,null)
const special = dbOrder(uid(6),'USD','online_card',product)
const sid = sql(`insert into public.china_requests(user_id,product_name,status,manager_price)
  values('${special.user}','Synthetic request','Оценён',20) returning id`)
special.payload.special_order_id = sid
special.payload.items = [{ productId:'special-'+sid,size:'special',quantity:1,isSpecialOrder:true,specialRequestId:sid }]
const specialOrder = await assertSuccess(buy(special,current),'special checkout')
assert.equal(specialOrder.payment_details_version,current)
const retry = await assertSuccess(buy(special,current-1),'retry returns original paid instructions')
assert.equal(retry.id,specialOrder.id)
await reject(buy(dbOrder(uid(7),'USD','online_card',product),current-1),'new stale checkout rejected','40001')

const rate = await read(a.api,'rate')
const normal = change('rate',rate.version,{rate:Number(rate.value.rate)+1,source:'manual'})
const changed = await assertSuccess(save(a.api,normal),'ordinary small rate change')
assert.equal(changed.version,rate.version+1)
await reject(save(a.api,normal),'stale rate edit conflicts','40001')
const atAnchor = Number(rate.value.rate)
const smallBumps = [1.03,1.04].map(factor => change('rate',changed.version,{rate:Number((atAnchor*factor).toFixed(4)),source:'manual'}))
const rateResults = await Promise.all([save(a.api,smallBumps[0]),save(b.api,smallBumps[1])])
assert.equal(rateResults.filter(x=>!x.error).length,1)
assert.equal(rateResults.filter(x=>x.error?.code==='40001').length,1)
const accumulated = await read(a.api,'rate')
const overAnchor = change('rate',accumulated.version,{rate:Number((atAnchor*1.06).toFixed(4)),source:'manual'})
await reject(save(a.api,overAnchor),'cumulative drift denied despite a small change from the current rate','42501')
assert.equal(Number(sql("select anchor_version from private.store_financial_heads where kind='rate'")),rate.version)
await reject(h.owner.from('store_financial_heads').update({anchor_version:accumulated.version}).eq('kind','rate'),'server role cannot reset the anchor')
console.log('PASS: cumulative rate drift, concurrent updates and a protected anchor')
await reject(save(a.api,change('rate',accumulated.version,{rate:999999,source:'manual'})),'out-of-bounds rate','22023')
const high = change('rate',accumulated.version,{rate:Number(accumulated.value.rate)*1.1,source:'manual'})
high.p_value.rate=Number(high.p_value.rate.toFixed(4))
await reject(save(a.api,high),'anomalous rate needs initial step-up','42501')
const rateAdmin = await admin()
const highGrant = await proof(rateAdmin,high)
assert.ok(highGrant.grant)
const highSaved = await assertSuccess(save(rateAdmin.api,high,highGrant.grant),'anomalous rate with real TOTP')
const sourceAdmin = await admin()
const financeIdentity = await assertSuccess(sourceAdmin.api.rpc('store_financial_actor'), 'quote identity')
const providerValue = { rate: Number(highSaved.value.rate), source: 'cbu' }
const sourceChange = change('rate',highSaved.version,providerValue)
await reject(save(sourceAdmin.api,sourceChange),'provider rate requires a trusted quote','22023')
const quote = await assertSuccess(h.owner.rpc('store_issue_financial_quote', {
  p_actor:financeIdentity.actor,p_session:financeIdentity.session,p_factor:financeIdentity.factor,p_value:providerValue,
}),'server-bound source quote')
sourceChange.p_value = { ...providerValue,quote_id:quote }
await reject(save(sourceAdmin.api,sourceChange),'changing source requires fresh TOTP','42501')
const sourceGrant = await proof(sourceAdmin,sourceChange)
assert.ok(sourceGrant.grant)
const withSource = await assertSuccess(save(sourceAdmin.api,sourceChange,sourceGrant.grant),'verified quote and source change')
assert.equal(withSource.value.source,'cbu')
const restore = change('rate_restore',withSource.version,{version:rate.version})
await reject(save(b.api,restore),'restoring a rate requires new TOTP','42501')
const restoreAdmin = await admin()
const restoreGrant = await proof(restoreAdmin,restore)
assert.ok(restoreGrant.grant)
assert.equal((await assertSuccess(save(restoreAdmin.api,restore,restoreGrant.grant),'restore a previous revision')).value.rate,rate.value.rate)
const noChange = await read(a.api,'rate')
const noChangeRequest = change('rate',noChange.version,noChange.value)
assert.equal((await assertSuccess(save(a.api,noChangeRequest),'no-op is stable')).version,noChange.version)
assert.equal(sql(`select count(*) from private.store_financial_audit where request_id='${noChangeRequest.p_request}'`),'0')
const sale = await read(a.api,'sale')
await assertSuccess(save(a.api,change('sale',sale.version,{enabled:!sale.value.enabled})),'discount flag RPC')
const delivery = await read(a.api,'delivery')
await reject(save(a.api,change('delivery',delivery.version,{price_usd:0.001,threshold_usd:2})),'delivery precision rejected','22023')
await assertSuccess(save(a.api,change('delivery',delivery.version,{price_usd:2.5,threshold_usd:200})),'valid delivery RPC')
assert.equal((await assertSuccess(h.owner.from('orders').select('exchange_rate_at_order').eq('id',pinned.id).single(),'historical snapshot')).exchange_rate_at_order,pinned.exchange_rate_at_order)

const history = await assertSuccess(a.api.rpc('store_financial_history'),'privileged audit view')
assert.ok(history.some(e=>e.request_id===first.p_request))
assert.ok(!JSON.stringify(history).includes(first.p_value.USD.number),'masked history')
assert.equal(sql(`select count(*) from private.store_financial_owner_outbox n join private.store_financial_audit a on a.id=n.audit_id
where a.request_id='${first.p_request}' and n.delivered_at is null and n.message->'currencies'='["USD"]' and n.message::text not like '%${first.p_value.USD.number}%'`),'1')
assert.equal(sql("select has_table_privilege('service_role','private.store_financial_audit','UPDATE,DELETE')"),'f')
assert.equal(sql("select has_table_privilege('authenticated','private.store_financial_audit','UPDATE,DELETE')"),'f')
assert.equal(await assertSuccess(h.owner.rpc('store_claim_financial_owner_alert'),'owner delivery is disabled by default'),null)
sql('update private.store_financial_cutover set owner_alerts_enabled=true')
const queued = await Promise.all([
  h.owner.rpc('store_claim_financial_owner_alert'), h.owner.rpc('store_claim_financial_owner_alert'),
  h.owner.rpc('store_claim_financial_owner_alert'),
])
assert.ok(queued.every(q=>!q.error))
const outboxClaims = queued.flatMap(q=>q.data ? [q.data] : [])
assert.equal(outboxClaims.length,2)
assert.equal(new Set(outboxClaims.map(q=>q.id)).size,2)
const [deliveredAlert, retryAlert] = outboxClaims
const finish = (event,outcome) => assertSuccess(h.owner.rpc('store_finish_financial_owner_alert',{
  p_id:event.id,p_lease:event.lease,...outcome,
}), 'finish local outbox lease')
assert.equal(await finish(deliveredAlert,{p_outcome:'delivered',p_message_id:11}),true)
assert.equal(await finish(deliveredAlert,{p_outcome:'delivered',p_message_id:12}),false)
assert.equal(await finish(retryAlert,{p_outcome:'retry',p_retry_after:60}),true)
assert.equal(await assertSuccess(h.owner.rpc('store_claim_financial_owner_alert'),'backoff is enforced'),null)
sql(`update private.store_financial_owner_outbox set next_at=clock_timestamp()-interval '1 sec' where audit_id=${Number(retryAlert.id)}`)
const retaken = await assertSuccess(h.owner.rpc('store_claim_financial_owner_alert'),'retry after backoff')
assert.equal(retaken.id,retryAlert.id)
sql(`update private.store_financial_owner_outbox set lease_until=clock_timestamp()-interval '1 sec' where audit_id=${Number(retaken.id)}`)
assert.equal(await assertSuccess(h.owner.rpc('store_claim_financial_owner_alert'),'lost send remains uncertain'),null)
assert.equal(sql(`select status from private.store_financial_owner_outbox where audit_id=${Number(retaken.id)}`),'uncertain')
await reject(a.api.rpc('store_claim_financial_owner_alert'),'ordinary Admin cannot control delivery')
console.log('PASS: cash/special, saved revisions, masked outbox, concurrent claims, retry and uncertain delivery')
