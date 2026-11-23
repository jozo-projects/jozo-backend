import express from 'express'
import request from 'supertest'
import jwt from 'jsonwebtoken'
import { createHash } from 'crypto'
import { ObjectId } from 'mongodb'
import { TokenType } from '~/constants/enum'

const roomA = new ObjectId('aaaaaaaaaaaaaaaaaaaaaaaa')
const roomB = new ObjectId('bbbbbbbbbbbbbbbbbbbbbbbb')
const proof = Buffer.alloc(32, 7).toString('base64url')
const proofHash = createHash('sha256').update(proof).digest('hex')
let active = true
const getUser = jest.fn(async (id: string) => ({ role: id }))
const store = {
  collection: (name: string) => {
    if (name === 'rooms') return { findOne: async (q: any) => q.roomId === 1 ? { _id: roomA } : q.roomId === 2 ? { _id: roomB } : null, find: () => ({ toArray: async () => [] }) }
    if (name === 'quiz_attempts') return { find: () => ({ sort: () => ({ limit: () => ({ toArray: async () => [] }) }) }) }
    if (name === 'room_schedules') return { find: () => ({ limit: () => ({ toArray: async () => [] }), toArray: async () => [] }) }
    if (name === 'room_device_authorization_foundation') return { findOne: async (q: any) => active && q._id === `${roomA}:control` && q['active.proofHash'] === proofHash ? { _id: q._id } : null }
    return { findOne: async () => null }
  }
}
jest.mock('~/services/database.service', () => ({ __esModule: true, default: { quizStore: store, roomDeviceAuthorizationStore: store } }))
jest.mock('~/services/roomDeviceAuthorization.config', () => ({ getDeviceAuthorizationEnabled: async () => false }))
jest.mock('~/services/users.services', () => ({ usersServices: { getUserById: getUser } }))
jest.mock('~/services/authSession.service', () => ({ isAuthSessionActive: async () => false }))
import quiz from './quiz.production'

const app = express().use(express.json()).use('/quiz', quiz).use((err: any, _req: any, res: any, _next: any) => res.status(err.status || 500).json({ error: 'AUTH_ERROR' }))
const key = 'synthetic-test-key-not-a-secret'
const oldKey = process.env.JWT_SECRET
const oldSession = process.env.AUTH_REQUIRE_SESSION
beforeAll(() => { process.env.JWT_SECRET = key; delete process.env.AUTH_REQUIRE_SESSION })
afterAll(() => { if (oldKey === undefined) delete process.env.JWT_SECRET; else process.env.JWT_SECRET = oldKey; if (oldSession === undefined) delete process.env.AUTH_REQUIRE_SESSION; else process.env.AUTH_REQUIRE_SESSION = oldSession })
beforeEach(() => { active = true })
const token = (role: string, type = TokenType.AccessToken, expiresIn: number = 60) => jwt.sign({ user_id: role, token_type: type }, key, { expiresIn })
const paths = [ ['get', '/quiz/rooms/1/current'], ['post', '/quiz/rooms/1/start'], ['post', '/quiz/rooms/1/answer'] ] as const
const body = { questionIndex: 0, optionIndex: 0 }

test('production room routes reject missing proof despite disabled global device authorization', async () => {
  for (const [method, path] of paths) expect((await request(app)[method](path).send(body)).status).toBe(401)
})
test('approved control proof resolves the Mongo room id, and wrong-room or revoked proof is denied', async () => {
  for (const [method, path] of paths) expect((await request(app)[method](path).set('X-Jozo-Device-Proof', proof).send(body)).status).toBe(method === 'get' ? 200 : 409)
  expect((await request(app).get('/quiz/rooms/2/current').set('X-Jozo-Device-Proof', proof)).status).toBe(401)
  active = false
  expect((await request(app).get('/quiz/rooms/1/current').set('X-Jozo-Device-Proof', proof)).status).toBe(401)
})
test('room routes require valid access tokens for staff or admin; expired, refresh and client tokens are denied', async () => {
  for (const role of ['staff', 'admin']) expect((await request(app).get('/quiz/rooms/1/current').set('Authorization', `Bearer ${token(role)}`)).status).toBe(200)
  for (const t of [token('client'), token('staff', TokenType.RefreshToken), token('staff', TokenType.AccessToken, -1)]) expect((await request(app).get('/quiz/rooms/1/current').set('Authorization', `Bearer ${t}`)).status).toBe(401)
})
test('production staff/admin middleware enforces roles and access token expiry', async () => {
  for (const role of ['staff', 'admin']) expect((await request(app).get('/quiz/campaign').set('Authorization', `Bearer ${token(role)}`)).status).toBe(role === 'admin' ? 200 : 403)
  for (const t of [token('client'), token('admin', TokenType.RefreshToken), token('admin', TokenType.AccessToken, -1)]) expect((await request(app).get('/quiz/campaign').set('Authorization', `Bearer ${t}`)).status).not.toBe(200)
  for (const role of ['staff', 'admin']) expect((await request(app).get('/quiz/results').set('Authorization', `Bearer ${token(role)}`)).status).toBe(200)
  for (const t of [token('client'), token('staff', TokenType.RefreshToken), token('staff', TokenType.AccessToken, -1)]) expect((await request(app).get('/quiz/results').set('Authorization', `Bearer ${t}`)).status).not.toBe(200)
})
