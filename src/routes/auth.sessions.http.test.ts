import express from 'express'
import request from 'supertest'
import jwt from 'jsonwebtoken'
import { MongoMemoryServer } from 'mongodb-memory-server'
import { MongoClient, ObjectId } from 'mongodb'
import databaseService from '~/services/database.service'
import usersRouter from './users.routes'
import { createShiftReminderRouter } from './shiftReminder.routes'
import { protect } from '~/middlewares/auth.middleware'
import { UserRole, TokenType } from '~/constants/enum'
import { verifyToken } from '~/utils/jwt'

test('login creates independent durable sessions; logout revokes only its bearer in both authorization paths', async () => {
  const server = await MongoMemoryServer.create()
  const client = await MongoClient.connect(server.getUri())
  const db = client.db('auth_sessions_test')
  const old = { ...process.env }
  process.env.JWT_SECRET = 'isolated-auth-test-secret'
  process.env.ACCESS_TOKEN_EXPIRES_IN = '1h'
  process.env.REFRESH_TOKEN_EXPIRES_IN = '7d'
  const users = jest.spyOn(databaseService, 'users', 'get').mockReturnValue(db.collection('users') as any)
  const collection = jest.spyOn(databaseService, 'getCollection').mockImplementation((name: string) => db.collection(name) as any)
  try {
    await db.collection('users').insertOne({ _id: new ObjectId(), username: 'staff', password: 'secret', role: UserRole.Staff })
    const app = express().use(express.json())
    app.use('/users', usersRouter)
    app.use('/reminders', createShiftReminderRouter(db))
    app.get('/staff', protect([UserRole.Staff]), (_req, res) => res.sendStatus(204))
    app.get('/admin', protect([UserRole.Admin]), (_req, res) => res.sendStatus(204))
    app.use((err: any, _req: any, res: any, _next: any) => res.status(err.status || 500).json({ error: err.message }))
    const login = async () => (await request(app).post('/users/login').send({ username: 'staff', password: 'secret' }).expect(201)).body.result
    const a = await login(), b = await login()
    expect((jwt.decode(a.access_token) as any).session_id).toBeTruthy()
    const bearer = (t: string) => `Bearer ${t}`
    await request(app).get('/staff').set('Authorization', bearer(a.access_token)).expect(204)
    await request(app).get('/admin').set('Authorization', bearer(a.access_token)).expect(403)
    await request(app).get('/staff').set('Authorization', bearer(a.refresh_token)).expect(401)
    await request(app).get('/users/get-user').set('Authorization', bearer(a.refresh_token)).expect(401)
    await request(app).post('/users/logout').set('Authorization', bearer(a.access_token)).send({}).expect(200)
    await expect(verifyToken(a.refresh_token)).rejects.toThrow('SESSION_REVOKED')
    await request(app).get('/staff').set('Authorization', bearer(a.access_token)).expect(401)
    await request(app).get('/users/get-user').set('Authorization', bearer(a.access_token)).expect(401)
    await request(app).get('/staff').set('Authorization', bearer(b.access_token)).expect(204)
    await request(app).post('/users/logout').set('Authorization', bearer(a.access_token)).send({}).expect(401)
    const c = await login()
    const results = await Promise.all([1, 2].map(() => request(app).post('/users/logout').set('Authorization', bearer(c.access_token)).send({})))
    expect(results.map(r => r.status).sort()).toEqual([200, 401])
    const legacy = jwt.sign({ user_id: (jwt.decode(b.access_token) as any).user_id, token_type: TokenType.AccessToken }, process.env.JWT_SECRET!, { expiresIn: 60 })
    await request(app).get('/staff').set('Authorization', bearer(legacy)).expect(204)
    await request(app).get('/reminders/me/push').set('Authorization', bearer(legacy)).expect(401)
    await request(app).get('/reminders/me/push').set('Authorization', bearer(b.access_token)).expect(200)
    process.env.AUTH_REQUIRE_SESSION = 'true'
    await request(app).get('/staff').set('Authorization', bearer(legacy)).expect(401)
    delete process.env.AUTH_REQUIRE_SESSION
    const missing = jwt.sign({ user_id: (jwt.decode(b.access_token) as any).user_id, token_type: TokenType.AccessToken, session_id: 'a'.repeat(43) }, process.env.JWT_SECRET!, { expiresIn: 60 })
    await request(app).get('/staff').set('Authorization', bearer(missing)).expect(401)
    collection.mockImplementation(() => { throw new Error('database unavailable') })
    await request(app).get('/staff').set('Authorization', bearer(b.access_token)).expect(401)
    await request(app).post('/users/login').send({ username: 'staff', password: 'secret' }).expect(500)
  } finally {
    users.mockRestore(); collection.mockRestore(); process.env = old
    await client.close(); await server.stop()
  }
}, 30000)
