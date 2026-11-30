import type { database } from './http.ts'

type Outcome = { p_outcome: 'delivered'; p_message_id: number } |
  { p_outcome: 'retry'; p_retry_after: number } | { p_outcome: 'failed' | 'uncertain' }

async function sendAlert(token: string, chat: string, message: string): Promise<Outcome> {
  try {
    const response = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chat, text: message, link_preview_options: { is_disabled: true } }),
      signal: AbortSignal.timeout(8000),
      redirect: 'error',
    })
    const result = await response.json()
    const id = result?.result?.message_id
    if (response.ok && result?.ok === true && Number.isSafeInteger(id) && id > 0) {
      return { p_outcome: 'delivered', p_message_id: id }
    }
    if (response.status === 429 && result?.ok === false && result.error_code === 429) {
      const wait = result.parameters?.retry_after
      if (Number.isInteger(wait) && wait > 86400) return { p_outcome: 'failed' }
      return { p_outcome: 'retry', p_retry_after: Number.isInteger(wait) && wait > 0 ? wait : 60 }
    }
    if (response.status >= 400 && response.status < 500 && result?.ok === false && result.error_code === response.status) {
      return { p_outcome: 'failed' }
    }
  } catch { /* Network or response failure can follow accepted delivery. */ }
  return { p_outcome: 'uncertain' }
}

export async function dispatchFinancialOwnerAlert(db: ReturnType<typeof database>) {
  const chat = process.env.LOFT_SECURITY_OWNER_CHAT_ID?.trim()
  const token = process.env.TELEGRAM_MANAGER_BOT_TOKEN
  if (!chat || !/^-?[1-9]\d{0,15}$/.test(chat) || !token) return
  const result = await db.rpc('store_claim_financial_owner_alert')
  if (result.error) throw new Error('Financial alert queue unavailable')
  const event = result.data
  if (!event) return
  const payload = event.message
  // Render only projected fields. Do not forward payload text or config values.
  const actor = typeof payload?.actor === 'string' && /^[a-f0-9-]{36}$/i.test(payload.actor) ? payload.actor : '—'
  const date = typeof payload?.time === 'string' ? new Date(payload.time) : null
  const changes = ['USD', 'UZS'].flatMap(currency => {
    const mask = payload?.masked?.[currency]
    return typeof mask === 'string' && /^•••• [0-9]{4}$/.test(mask) ? [currency + ' ' + mask] : []
  })
  const text = ['Изменены платёжные реквизиты', date && Number.isFinite(+date) ? date.toISOString() : '',
    'Администратор ' + actor, ...changes, 'Если изменение неожиданное, проверьте реквизиты.'].filter(Boolean).join('\n')
  const outcome: Outcome = changes.length ? await sendAlert(token, chat, text) : { p_outcome: 'failed' }
  const completed = await db.rpc('store_finish_financial_owner_alert', { p_id: event.id, p_lease: event.lease, ...outcome })
  if (completed.error) throw new Error('Financial alert result unavailable')
}
