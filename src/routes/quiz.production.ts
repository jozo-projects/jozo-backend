import { RequestHandler } from 'express'
import { TokenType, UserRole } from '~/constants/enum'
import { protect } from '~/middlewares/auth.middleware'
import { authorizeRoomControl } from '~/middlewares/roomHttpAuthorization'
import databaseService from '~/services/database.service'

import { RoomDeviceAuthorizationFoundation } from '~/services/roomDeviceAuthorization.foundation'
import { verifyToken } from '~/utils/jwt'
import { createQuizRouter } from './quiz.routes'

const access = (roles: UserRole[]): RequestHandler => async (req, res, next) => {
  const match = /^Bearer ([^\s]+)$/.exec(req.get('Authorization') || '')
  if (!match) return res.status(401).json({ error: 'UNAUTHORIZED' })
  try {
    const token = await verifyToken(match[1])
    if (token.token_type !== TokenType.AccessToken) return res.status(401).json({ error: 'UNAUTHORIZED' })
    return protect(roles)(req, res, next)
  } catch { return res.status(401).json({ error: 'UNAUTHORIZED' }) }
}
const deviceStore = databaseService.roomDeviceAuthorizationStore
const foundation = new RoomDeviceAuthorizationFoundation(deviceStore)
export default createQuizRouter(databaseService.quizStore, access([UserRole.Admin]), access([UserRole.Admin, UserRole.Staff]), async (req, room) => {
  try { return await authorizeRoomControl(req, room, foundation) } catch { return false }
}, async event => {
  // Native import() does not use tsconfig-paths in NodeNext; resolve lazily through the same CommonJS loader as index.ts.
  const { default: serverService } = require('~/services/server.service') as typeof import('~/services/server.service')
  serverService.io.to('management').emit('quiz_reward_earned', event)
}, true)
