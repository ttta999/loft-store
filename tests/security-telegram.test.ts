import test from 'node:test'
import assert from 'node:assert/strict'
import { deliverSecurityTelegram, securityTelegramBody } from '../server/securityNotifications.ts'

const claim = {
  chat: '123456789', kind: 'password_changed', severity: 3, locale: 'ru', count: 1,
  id: '148db432-5169-4be7-86dc-cdf013ef6a1e', lease: 'c3f5b5e3-bf31-47c2-a658-f3e9a7161845',
  occurred_at: '2026-12-04T18:00:00Z',
} as const
const telegram = (code: number, body: unknown) => async () => Response.json(body, { status: code })

test('LOFT RU/UZ Telegram copy only uses projected fields and canonical Admin button', () => {
  for (const locale of ['ru','uz'] as const) {
    const body = securityTelegramBody({...claim, locale, ...{password: 'fixture-secret-marker'}})
    assert.equal(body.chat_id, claim.chat)
    assert.match(body.text, /LOFT SECURITY/)
    assert.match(body.text, locale === 'ru' ? /пароль/ : /paroli/)
    assert.match(body.text, /20:00/)
    assert.doesNotMatch(JSON.stringify(body), /fixture-secret-marker/)
    assert.equal(body.reply_markup.inline_keyboard[0][0].url, 'https://loft-store-admin.vercel.app/')
  }
  assert.throws(() => securityTelegramBody({...claim, chat: '-123456789'}))
})

test('verified Telegram result, Retry-After, hard reject and ambiguous response', async () => {
  const deliver = (mock: typeof fetch) => deliverSecurityTelegram('synthetic-token',claim,mock)
  assert.deepEqual(await deliver(telegram(200,{ok:true,result:{chat:{id:123456789,type:'private'}}})),{outcome:'accepted'})
  assert.deepEqual(await deliver(telegram(200,{ok:true,result:{chat:{id:1,type:'group'}}})),{outcome:'unknown'})
  assert.deepEqual(await deliver(telegram(429,{ok:false,error_code:429,parameters:{retry_after:42}})),{outcome:'throttled',retryAfter:42})
  assert.deepEqual(await deliver(telegram(403,{ok:false,error_code:403})),{outcome:'permanent'})
  assert.deepEqual(await deliver(telegram(503,{ok:false,error_code:503})),{outcome:'unknown'})
  assert.deepEqual(await deliver(async () => { throw new Error('test',{cause:{code:'EAI_AGAIN'}}) }),{outcome:'not_sent'})
  assert.deepEqual(await deliver(async () => { throw new Error('test',{cause:{code:'ECONNRESET'}}) }),{outcome:'unknown'})
  let attempted = false
  await assert.rejects(deliverSecurityTelegram('synthetic-token',{...claim,chat:'-123'},async () => {
    attempted = true
    return Response.json({})
  }))
  assert.equal(attempted,false)
})
