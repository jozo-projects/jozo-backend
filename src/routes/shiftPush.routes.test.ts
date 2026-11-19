import { createECDH, randomBytes } from 'crypto'
import jwt from 'jsonwebtoken'
import { createShiftPushRouter } from './shiftPush.routes'
import { usersServices } from '~/services/users.services'
import { TokenType, UserRole } from '~/constants/enum'
import { proofHash } from '~/services/shiftReminderPush'
import * as authSession from '~/services/authSession.service'

// Execute the actual Express route middleware without binding a socket.
const user = '507f1f77bcf86cd799439011'
const secret = () => randomBytes(32).toString('base64url')
const sessionId = secret()
const ec = createECDH('prime256v1'); ec.generateKeys()
const body = { subscription: { endpoint: 'https://a.push.apple.com/token', keys: { p256dh: ec.getPublicKey().toString('base64url'), auth: randomBytes(16).toString('base64url') } }, proof: secret(), requestId: secret() }
const store = { createIndex: jest.fn().mockResolvedValue('index'), findOneAndUpdate: jest.fn().mockResolvedValue({ count: 1 }) }
const db = { collection: jest.fn(() => store) } as any
const protocol = { begin: jest.fn().mockResolvedValue({ requestId: body.requestId }), confirm: jest.fn().mockResolvedValue(undefined) }
let lookup: jest.SpyInstance, sessionLookup: jest.SpyInstance
const prior = process.env.JWT_SECRET
beforeAll(() => { process.env.JWT_SECRET = 'push-http-test'; lookup = jest.spyOn(usersServices, 'getUserById'); sessionLookup = jest.spyOn(authSession, 'isAuthSessionActive') })
afterAll(() => { lookup.mockRestore(); sessionLookup.mockRestore(); if (prior === undefined) delete process.env.JWT_SECRET; else process.env.JWT_SECRET = prior })
beforeEach(() => { jest.clearAllMocks(); lookup.mockResolvedValue({ role: UserRole.Staff }); sessionLookup.mockResolvedValue(true); store.findOneAndUpdate.mockResolvedValue({ count: 1 }) })
const token = (type = TokenType.AccessToken) => jwt.sign({ user_id: user, token_type: type, session_id: sessionId }, process.env.JWT_SECRET!, { expiresIn: 60 })
async function invoke(payload: any = body, bearer = token(), action = 'challenge', active = true) {
  const router = createShiftPushRouter(db, active ? protocol : null)
  const stack = (router as any).stack.find((layer: any) => layer.route.path === `/me/push/${action}`).route.stack
  const req = { body: payload, query: {}, socket: { remoteAddress: '127.0.0.1' }, headers: { authorization: `Bearer ${bearer}` }, get: () => `Bearer ${bearer}` }
  let finish: () => void = () => {}
  const finished = new Promise<void>(resolve => { finish = resolve })
  const res: any = { locals: {}, statusCode: 200, status(n: number) { this.statusCode = n; return this }, set() { return this }, json(data: any) { this.body = data; finish(); return this }, sendStatus(n: number) { this.statusCode = n; finish(); return this } }
  let index = 0
  const next = async (error?: any): Promise<any> => { if (error) { res.statusCode = error.status || 500; finish(); return }; if (index < stack.length) return stack[index++].handle(req, res, next) }
  await next()
  await finished
  return res
}
test('verified bearer supplies session identity; untrusted session fields are rejected', async () => {
  const bearer = token()
  expect((await invoke(body, bearer)).statusCode).toBe(200)
  expect(protocol.begin).toHaveBeenCalledWith(user, proofHash(bearer), body.subscription, body.proof, body.requestId, sessionId)
  expect((await invoke({ ...body, sessionHash: proofHash('attacker') })).statusCode).toBe(400)
  expect(protocol.begin).toHaveBeenCalledTimes(1)
})
test('rejects refresh, invalid token, missing current account and non-management role', async () => {
  expect((await invoke(body, token(TokenType.RefreshToken))).statusCode).toBe(401)
  expect((await invoke(body, 'bad')).statusCode).toBe(401)
  const legacy = jwt.sign({ user_id: user, token_type: TokenType.AccessToken }, process.env.JWT_SECRET!, { expiresIn: 60 })
  expect((await invoke(body, legacy)).statusCode).toBe(401)
  sessionLookup.mockResolvedValueOnce(false)
  expect((await invoke()).statusCode).toBe(401)
  lookup.mockResolvedValue(null)
  expect((await invoke()).statusCode).toBe(401)
  lookup.mockResolvedValue({ role: 'customer' })
  expect((await invoke()).statusCode).toBe(403)
  expect(protocol.begin).not.toHaveBeenCalled()
})
test('production gate and quota/storage failures never dispatch', async () => {
  expect((await invoke(body, token(), 'challenge', false)).statusCode).toBe(503)
  expect(store.findOneAndUpdate).not.toHaveBeenCalled()
  store.findOneAndUpdate.mockResolvedValue({ count: 6 })
  expect((await invoke()).statusCode).toBe(429)
  store.findOneAndUpdate.mockRejectedValueOnce(new Error('uncertain'))
  expect((await invoke()).statusCode).toBe(503)
  expect(protocol.begin).not.toHaveBeenCalled()
})
test('confirmation binds the same authenticated identity and returns no nonce', async () => {
  const bearer = token(), input = { endpoint: body.subscription.endpoint, proof: body.proof, requestId: body.requestId, nonce: secret() }
  expect((await invoke(input, bearer, 'confirm')).statusCode).toBe(204)
  expect(protocol.confirm).toHaveBeenCalledWith(user, proofHash(bearer), input.endpoint, input.proof, input.requestId, input.nonce, sessionId)
})
