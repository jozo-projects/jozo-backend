import { Router, RequestHandler } from 'express'
import { Db } from 'mongodb'
import { createPushPossession } from '~/services/shiftReminderPossession'
import { createPushQuota } from '~/services/shiftReminderPushQuota'
import { readPushIdentity } from '~/services/vapidIdentity'
import { exactKeys, transport, validEndpoint, validProof, validSubscription } from '~/services/shiftReminderPush'
import { requireManagementAccessToken } from './roomDeviceAuthorization.routes'

export function createShiftPushRouter(db: Pick<Db, 'collection'>, protocol?: ReturnType<typeof createPushPossession> | null, auth: RequestHandler = requireManagementAccessToken) {
  const router = Router(), quota = createPushQuota(db)
  for (const action of ['challenge', 'confirm'] as const) router.post(`/me/push/${action}`, auth, async (req, res) => {
    const identity = (req as typeof req & { decoded_authorization?: { user_id: string; exp?: number; session_id?: string } }).decoded_authorization
    const user = identity?.user_id?.toLowerCase(), session = res.locals.pushSessionHash
    // JWT verification alone accepts signed tokens without exp. Push must never
    // start or confirm with an unbounded credential.
    if (!user || !/^[a-f0-9]{24}$/.test(user) || !identity?.session_id || !Number.isSafeInteger(identity?.exp) || (identity?.exp ?? 0) <= Date.now() / 1000 || typeof session !== 'string' || !/^[a-f0-9]{64}$/.test(session)) return res.status(401).json({ error: 'UNAUTHORIZED' })
    const b = req.body
    if (Object.keys(req.query).length || !exactKeys(b, action === 'challenge' ? 'proof,requestId,subscription' : 'endpoint,nonce,proof,requestId') || !validProof(b.proof) || !validProof(b.requestId) || (action === 'challenge' ? !validSubscription(b.subscription) : !validEndpoint(b.endpoint) || !validProof(b.nonce))) return res.status(400).json({ error: 'INVALID_INPUT' })
    try {
      const config = protocol === undefined ? await readPushIdentity(db) : null, sender = transport()
      const activeProtocol = protocol === undefined ? (config && sender ? createPushPossession(db, sender, config) : null) : protocol
      if (!activeProtocol) return res.status(503).json({ error: 'PUSH_NOT_READY' })
      // Use the socket peer; untrusted forwarded headers must not reset quotas.
      await quota(user, req.socket.remoteAddress || 'unknown', action)
      if (action === 'challenge') return res.json(await activeProtocol.begin(user, session, b.subscription, b.proof, b.requestId, identity.session_id))
      await activeProtocol.confirm(user, session, b.endpoint, b.proof, b.requestId, b.nonce, identity.session_id)
      return res.sendStatus(204)
    } catch (error: any) {
      const message = error?.message
      if (message === 'RATE_LIMITED') return res.set('Retry-After', '60').status(429).json({ error: message })
      if (message === 'INVALID_CHALLENGE' || message === 'ENDPOINT_UNAVAILABLE') return res.status(409).json({ error: message })
      return res.status(503).json({ error: 'PUSH_UNAVAILABLE' })
    }
  })
  return router
}
