import type { database } from './http.ts'

const canonicalAdmin = 'https://loft-store-admin.vercel.app/'
const translations = {
  ru: {
    status: ['Обычное', 'Важное', 'Критическое'],
    descriptions: {
      mfa_login: 'Вход в Admin с одобренным TOTP',
      password_changed: 'Изменён пароль администратора',
      email_changed: 'Изменён адрес входа администратора',
      factor_added: 'Подтверждён новый фактор MFA',
      factor_removed: 'Удалён подтверждённый фактор MFA',
      admin_access_changed: 'Изменены права доступа к Admin',
      owner_recovery: 'Владелец начал восстановление доступа',
      sessions_revoked: 'Владелец отозвал административные сессии',
    },
    count: 'Событий', time: 'Время (Рига)', open: 'Открыть LOFT Admin',
  },
  uz: {
    status: ['Oddiy', 'Muhim', 'Jiddiy'],
    descriptions: {
      mfa_login: 'Tasdiqlangan TOTP bilan Admin’ga kirildi',
      password_changed: 'Administrator paroli o‘zgartirildi',
      email_changed: 'Administratorning kirish email manzili o‘zgartirildi',
      factor_added: 'Yangi MFA faktori tasdiqlandi',
      factor_removed: 'Tasdiqlangan MFA faktori olib tashlandi',
      admin_access_changed: 'Admin’ga kirish huquqlari o‘zgartirildi',
      owner_recovery: 'Egasi kirishni tiklashni boshladi',
      sessions_revoked: 'Egasi administrator seanslarini bekor qildi',
    },
    count: 'Hodisalar', time: 'Vaqt (Riga)', open: 'LOFT Admin’ni ochish',
  },
} as const

type SecurityClaim = {
  id: string; lease: string; kind: keyof typeof translations.ru.descriptions
  severity: 1 | 2 | 3; occurred_at: string; count: number; chat: string; locale: keyof typeof translations
}
type Result = { outcome: 'accepted' | 'permanent' | 'unknown' | 'not_sent' } |
  { outcome: 'throttled'; retryAfter: number }
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/

export function securityTelegramBody(event: SecurityClaim) {
  if (typeof event.chat !== 'string' || !/^[1-9][0-9]{0,15}$/.test(event.chat)
    || !uuid.test(event.id) || !uuid.test(event.lease) || !Object.hasOwn(translations, event.locale)
    || !Object.hasOwn(translations.ru.descriptions, event.kind)
    || ![1, 2, 3].includes(event.severity) || !Number.isSafeInteger(event.count) || event.count < 1) {
    throw new Error('Invalid security notification claim')
  }
  const copy = translations[event.locale]
  const time = new Intl.DateTimeFormat(event.locale === 'uz' ? 'uz-UZ' : 'ru-LV', {
    dateStyle: 'medium', timeStyle: 'short', timeZone: 'Europe/Riga', hourCycle: 'h23',
  }).format(new Date(event.occurred_at))
  return {
    chat_id: event.chat,
    text: [
      '🔐 <b>LOFT SECURITY</b>',
      `<b>${copy.status[event.severity - 1]}</b> · ${copy.descriptions[event.kind]}`,
      `${copy.time}: ${time}`,
      ...(event.count > 1 ? [`${copy.count}: ${event.count}`] : []),
      `SEC-${event.id.slice(0, 8).toUpperCase()}`,
    ].join('\n\n'),
    parse_mode: 'HTML',
    link_preview_options: { is_disabled: true },
    reply_markup: { inline_keyboard: [[{ text: copy.open, url: canonicalAdmin }]] },
  }
}

export async function deliverSecurityTelegram(token: string, event: SecurityClaim, transport: typeof fetch = fetch): Promise<Result> {
  const body = securityTelegramBody(event)
  try {
    const response = await transport(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body), signal: AbortSignal.timeout(8000), redirect: 'error',
    })
    const payload = await response.json()
    if (response.ok && payload?.ok === true && payload.result?.chat?.type === 'private'
      && String(payload.result.chat.id) === event.chat) return { outcome: 'accepted' }
    if (response.status === 429 && payload?.ok === false && payload.error_code === 429) {
      const retryAfter = payload.parameters?.retry_after
      return { outcome: 'throttled', retryAfter: Number.isInteger(retryAfter) && retryAfter > 0 && retryAfter <= 2147483647 ? retryAfter : 60 }
    }
    if ([400, 401, 403, 404].includes(response.status) && payload?.ok === false
      && payload.error_code === response.status) return { outcome: 'permanent' }
  } catch (error) {
    // The following failures precede request delivery. Timeouts and resets can
    // also happen after Telegram accepts the message, so do not resend those.
    const cause = error instanceof Error ? error.cause : undefined
    if (cause && typeof cause === 'object' && 'code' in cause
      && ['ENOTFOUND','EAI_AGAIN','ECONNREFUSED','UND_ERR_CONNECT_TIMEOUT'].includes(String(cause.code))) {
      return { outcome: 'not_sent' }
    }
  }
  return { outcome: 'unknown' }
}

export async function processSecurityNotifications(
  db: Pick<ReturnType<typeof database>, 'rpc'>, token = process.env.TELEGRAM_MANAGER_BOT_TOKEN,
  transport: typeof fetch = fetch,
) {
  const collection = await db.rpc('loft_security_collect')
  if (collection.error) throw new Error('Security notification collection failed')
  if (!token) throw new Error('Security notification transport is not configured')
  const claim = await db.rpc('loft_security_claim')
  if (claim.error) throw new Error('Security notification claim failed')
  if (!claim.data) return
  const event: SecurityClaim = claim.data
  let result: Result
  try {
    result = await deliverSecurityTelegram(token, event, transport)
  } catch {
    // Invalid database projections never cause an outbound request.
    result = { outcome: 'permanent' }
  }
  const complete = await db.rpc('loft_security_finish', {
    p_id: event.id, p_lease: event.lease, p_result: result.outcome,
    p_retry: result.outcome === 'throttled' ? result.retryAfter : 0,
  })
  if (complete.error || complete.data !== true) throw new Error('Security notification result was not recorded')
}
