import { storeApi, uploadPrivateImage } from './api'

import type { PaymentCard } from './paymentCards'
export { formatCardNumber } from './paymentCards'
export type { PaymentCards, PaymentCard } from './paymentCards'

export const MANAGER_TELEGRAM_LINK = 'https://t.me/loft_corneli'
export async function getCheckoutPaymentVersion(): Promise<number> {
  const data = await storeApi('checkoutPaymentVersion')
  if (!Number.isSafeInteger(data?.version) || data.version < 1) throw new Error('Реквизиты временно недоступны')
  return data.version
}

export async function getPaymentInstructions(orderId: string): Promise<PaymentCard | null> {
  const data = await storeApi('paymentInstructions', { orderId })
  if (data?.state === 'review_required') return null
  const card = data?.card
  if (data?.state !== 'ready' || typeof card?.number !== 'string' || !/^[0-9]{16}$/.test(card.number) ||
      typeof card.holder !== 'string' || !card.holder.trim()) throw new Error('Реквизиты временно недоступны')
  return { number: card.number, holder: card.holder }
}

// The upload endpoint verifies ownership and attaches the receipt atomically.
export const uploadPaymentScreenshot = async (orderId: string, file: File): Promise<string> => {
  const result = await uploadPrivateImage('payment-screenshots', file, orderId)
  return result.url
}
export const cancelOrder = async (orderId: string): Promise<boolean> => {
  try { await storeApi('cancelOrder', { orderId }); return true } catch { return false }
}
