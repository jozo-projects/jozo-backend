import { expirePendingSupportRequests } from '~/services/supportRequest.service'
import { Logger } from '~/utils/logger'

const SUPPORT_REQUEST_EXPIRY_INTERVAL_MS = 10_000
const logger = new Logger('SupportRequestScheduler')

let sweeping = false
let expiryTimer: ReturnType<typeof setInterval> | undefined

export async function processExpiredSupportRequests() {
  const timedOutRequests = await expirePendingSupportRequests()
  if (timedOutRequests.length > 0) {
    logger.info(`Timed out ${timedOutRequests.length} support request(s) without hiding them`)
  }
  return timedOutRequests
}

export function startSupportRequestScheduler() {
  if (expiryTimer) {
    return
  }

  expiryTimer = setInterval(async () => {
    if (sweeping) return
    sweeping = true
    try {
      await processExpiredSupportRequests()
    } catch (error) {
      logger.error('Failed to expire support requests', error)
    } finally {
      sweeping = false
    }
  }, SUPPORT_REQUEST_EXPIRY_INTERVAL_MS)
}

export function stopSupportRequestScheduler() {
  if (!expiryTimer) {
    return
  }

  clearInterval(expiryTimer)
  expiryTimer = undefined
}
