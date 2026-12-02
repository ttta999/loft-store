import assert from 'node:assert/strict'
import { createHmac, randomInt, randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { localAuth, sql } from './session-fixture.mjs'
import validateTelegram from '../../api/validateTelegram.ts'
import store from '../../api/store.ts'
import maintenance from '../../api/maintenance.ts'
import campaignWorker from '../../api/campaignWorker.ts'

const adminRoot = process.env.LOFT_ADMIN_ROOT
assert.ok(adminRoot, 'Set LOFT_ADMIN_ROOT to the Admin checkout')
const adminApi = name => import(pathToFileURL(resolve(adminRoot, 'api', name + '.ts')).href)
const [{ default: exchangeRate }, { default: sendNotification }] = await Promise.all([
  adminApi('getExchangeRate'), adminApi('sendNotification'),
])

process.env.LOFT_SUPABASE_KEY_FAMILY = 'legacy'
const legacy = await localAuth()
process.env.LOFT_SUPABASE_KEY_FAMILY = 'new'
const modern = await localAuth()
const admin = await modern.account()
const factor = await modern.enroll(admin.api)
const permit = sql(`select private.store_approve_admin('${admin.id}','${factor.factorId}')`)
sql(`select private.store_activate_admin('${admin.id}','${permit}')`)
const refreshed = await admin.api.auth.refreshSession()
assert.ok(!refreshed.error && refreshed.data.session)
assert.equal((await admin.api.rpc('store_is_admin')).data, true, 'Refresh must preserve the approved AAL2 session')
const session = refreshed.data.session.access_token

const bot = 'loft-test-client'
const manager = 'loft-test-manager'
const worker = sql("select decrypted_secret from vault.decrypted_secrets where name='loft_maintenance_bearer'")
assert.ok(/^[a-f0-9]{64}$/.test(worker), 'Synthetic Vault token is required')
assert.equal(sql("select count(*) from cron.job where jobname like 'loft-%' and active"), '0')
assert.ok(sql("select prosrc from pg_proc where oid='net.http_post(text,jsonb,jsonb,integer)'::regprocedure").includes('select 0::bigint'), 'Worker wakeups must be inert')
process.env.SUPABASE_URL = modern.url
process.env.VITE_SUPABASE_URL = modern.url
process.env.TELEGRAM_BOT_TOKEN = bot
process.env.TELEGRAM_MANAGER_BOT_TOKEN = manager
process.env.TELEGRAM_MANAGER_CHAT_ID = '900000399'
const originalFetch = globalThis.fetch
const bots = []
let gatewayCalls = []
globalThis.fetch = async (input, options) => {
  const url = new URL(input instanceof Request ? input.url : String(input))
  if (url.origin === modern.url) {
    gatewayCalls.push(new Headers(options?.headers ?? (input instanceof Request ? input.headers : undefined)).get('apikey'))
    return originalFetch(input, options)
  }
  if (url.origin === 'https://cbu.uz') return Response.json([{ Ccy: 'USD', Rate: '12000' }])
  if (url.origin === 'https://api.telegram.org') {
    assert.ok([bot, manager].some(token => url.pathname.startsWith('/bot' + token + '/')), 'Only test bot transports are allowed')
    bots.push(url.pathname.startsWith('/bot' + manager + '/') ? 'manager' : 'client')
    return Response.json({ ok: true, result: { message_id: 1 } })
  }
  throw new Error('Unexpected non-local request')
}

function applyKeys({ modernPublic, modernSecret, legacyKeys }) {
  for (const [name, value] of [
    ['VITE_SUPABASE_PUBLISHABLE_KEY', modernPublic],
    ['SUPABASE_SECRET_KEY', modernSecret],
    ['VITE_SUPABASE_ANON_KEY', legacyKeys ? legacy.anonKey : undefined],
    ['SUPABASE_ANON_KEY', legacyKeys ? legacy.anonKey : undefined],
    ['SUPABASE_SERVICE_ROLE_KEY', legacyKeys ? legacy.serviceKey : undefined],
  ]) {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
}

async function call(handler, { body = {}, token, method = 'POST' } = {}) {
  const res = {
    code: 200, body: null,
    setHeader() {},
    status(code) { this.code = code; return this },
    json(body) { this.body = body; return this },
  }
  await handler({
    method, headers: { 'content-type': 'application/json', authorization: token ? 'Bearer ' + token : undefined }, body,
  }, res)
  return res
}

function syntheticTelegramData() {
  const id = randomInt(910000000, 919999999)
  const params = new URLSearchParams({ auth_date: String(Math.floor(Date.now() / 1000)), user: JSON.stringify({ id, first_name: 'Fixture' }) })
  const secret = createHmac('sha256', 'WebAppData').update(bot).digest()
  const data = Array.from(params, ([key, value]) => key + '=' + value).join('\n')
  params.set('hash', createHmac('sha256', secret).update(data).digest('hex'))
  return params.toString()
}

try {
  for (const [label, useNew, useLegacy] of [['legacy-only', false, true], ['new-only', true, false], ['both', true, true]]) {
    applyKeys({ modernPublic: useNew ? modern.anonKey : undefined, modernSecret: useNew ? modern.serviceKey : undefined, legacyKeys: useLegacy })
    gatewayCalls = []
    const login = await call(validateTelegram, { body: { initData: syntheticTelegramData() } })
    assert.equal(login.code, 200, label + ' Telegram login')
    assert.equal((await call(store, { token: login.body.token, body: { action: 'orders' } })).code, 200, label + ' Store orders')
    assert.equal((await call(exchangeRate, { method: 'GET', token: session })).code, 200, label + ' Admin rate')
    const pair = useNew ? modern : legacy
    assert.ok(gatewayCalls.includes(pair.anonKey) && gatewayCalls.includes(pair.serviceKey))
    assert.ok(gatewayCalls.every(key => key === pair.anonKey || key === pair.serviceKey), label + ' single key family')
    console.log('PASS:', label, 'real gateway, Telegram login, authenticated Store and Admin API')
  }

  applyKeys({ modernPublic: 'sb_publishable_invalid_fixture', modernSecret: 'sb_secret_invalid_fixture', legacyKeys: true })
  gatewayCalls = []
  const denied = await call(validateTelegram, { body: { initData: syntheticTelegramData() } })
  assert.notEqual(denied.code, 200)
  assert.notEqual((await call(exchangeRate, { method: 'GET', token: session })).code, 200)
  assert.ok(gatewayCalls.length >= 2 && !gatewayCalls.includes(legacy.anonKey) && !gatewayCalls.includes(legacy.serviceKey))
  applyKeys({})
  gatewayCalls = []
  assert.equal((await call(validateTelegram, { body: { initData: syntheticTelegramData() } })).code, 503)
  assert.equal((await call(exchangeRate, { method: 'GET', token: session })).code, 503)
  assert.equal(gatewayCalls.length, 0)
  console.log('PASS: invalid new keys never fall back, missing keys fail before a gateway request')

  applyKeys({ modernPublic: modern.anonKey, modernSecret: modern.serviceKey })
  const recipient = String(randomInt(920000000, 929999999))
  sql(`insert into public.china_requests(user_id, product_name) values('${recipient}','Synthetic test request')`)
  const send = await call(sendNotification, { token: session, body: { chatId: recipient, message: 'Synthetic key migration check', botType: 'client', requestKey: randomUUID() } })
  assert.equal(send.code, 200, 'Admin client bot uses real RPCs and isolated delivery')
  assert.ok(bots.includes('client'))
  sql(`insert into private.store_outbox(event_key,user_id,kind,payload)
    values('security-keys:${randomUUID()}','${recipient}','custom','{"recipient":"manager","message":"Synthetic manager notification"}')`)
  assert.equal((await call(maintenance, { token: worker })).code, 200)
  assert.ok(bots.includes('manager'), 'Maintenance must deliver the manager event through the isolated transport')
  assert.equal((await call(campaignWorker, { token: worker })).code, 200)
  console.log('PASS: Admin notification isolation and Vault-authorized maintenance and campaign worker with new key')
  for (const [cycle, topic] of [['initial subscription', 'products'], ['reconnect', 'brands']]) {
    await admin.api.realtime.setAuth()
    const channel = admin.api.channel('security-keys-' + randomUUID())
    let receive
    const event = new Promise(resolve => { receive = resolve })
    channel.on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'store_data_revisions', filter: 'topic=eq.' + topic }, receive)
    try {
      await new Promise((resolve, reject) => {
        channel.subscribe(status => {
          if (status === 'SUBSCRIBED') resolve()
          else reject(new Error('Local Realtime channel ' + status))
        }, 5000)
      })
      const subscriptionCount = () => sql(`select count(*) from realtime.subscription
        where entity='public.store_data_revisions'::regclass and claims->>'aal'='aal2' and filters::text like '%${topic}%'`)
      for (let attempt = 0; attempt < 15 && subscriptionCount() === '0'; attempt++) await delay(200)
      assert.notEqual(subscriptionCount(), '0', 'Realtime registered the AAL2 claims')
      assert.match(sql(`update public.store_data_revisions set revision=revision+1 where topic='${topic}' returning revision`), /^\d+$/)
      let timeout
      try {
        await Promise.race([event, new Promise((_, reject) => {
          timeout = setTimeout(() => reject(new Error('Local Realtime event timed out')), 7000)
        })])
      } finally {
        clearTimeout(timeout)
      }
      console.log('PASS: authenticated Realtime', cycle)
    } finally {
      await admin.api.removeChannel(channel)
      await admin.api.realtime.disconnect()
    }
  }
} finally {
  globalThis.fetch = originalFetch
}
