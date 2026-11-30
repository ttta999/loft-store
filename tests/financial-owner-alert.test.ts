import test from 'node:test'
import assert from 'node:assert/strict'
import { dispatchFinancialOwnerAlert } from '../server/financialOwnerAlerts.ts'

test('owner alert sends only a server-selected recipient and allowlisted fields; ambiguous transport is never retried automatically', async () => {
  const originalFetch = globalThis.fetch
  const originalChat = process.env.LOFT_SECURITY_OWNER_CHAT_ID
  const originalToken = process.env.TELEGRAM_MANAGER_BOT_TOKEN
  process.env.LOFT_SECURITY_OWNER_CHAT_ID = '800000004'
  process.env.TELEGRAM_MANAGER_BOT_TOKEN = 'fixture-only'
  const finishes: Record<string, unknown>[] = []
  const event = {id:41, lease:'fixture-lease', message:{
    actor:'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',time:'2030-01-01T00:00:00Z',masked:{USD:'•••• 0004',UZS:'bad input'},
    recipient:'unexpected-recipient', raw:'fixture-unmasked-value',
  }}
  const rpc = async (name: string, args?: Record<string, unknown>) => {
    if (name === 'store_claim_financial_owner_alert') return { data:event, error:null }
    assert.equal(name,'store_finish_financial_owner_alert')
    finishes.push(args!)
    return { data:true, error:null }
  }
  try {
    let phase = 0
    globalThis.fetch = async (input, init) => {
      const url = new URL(String(input))
      assert.equal(url.hostname,'api.telegram.org')
      const payload = JSON.parse(String(init?.body))
      assert.equal(payload.chat_id,'800000004')
      assert.match(payload.text,/USD •••• 0004/)
      assert.doesNotMatch(payload.text,/bad input|fixture-unmasked-value|unexpected-recipient/)
      if (phase++ === 0) return Response.json({ok:false,error_code:429,parameters:{retry_after:70}},{status:429})
      if (phase === 2) throw new TypeError('Synthetic network error')
      return Response.json({ok:true,result:{message_id:29}})
    }
    for (let i=0;i<3;i++) await dispatchFinancialOwnerAlert({rpc} as never)
    assert.deepEqual(finishes.map(({p_outcome,p_retry_after,p_message_id})=>[p_outcome,p_retry_after,p_message_id]),
      [['retry',70,undefined],['uncertain',undefined,undefined],['delivered',undefined,29]])
  } finally {
    globalThis.fetch=originalFetch
    if (originalChat===undefined) delete process.env.LOFT_SECURITY_OWNER_CHAT_ID
    else process.env.LOFT_SECURITY_OWNER_CHAT_ID=originalChat
    if (originalToken===undefined) delete process.env.TELEGRAM_MANAGER_BOT_TOKEN
    else process.env.TELEGRAM_MANAGER_BOT_TOKEN=originalToken
  }
})
