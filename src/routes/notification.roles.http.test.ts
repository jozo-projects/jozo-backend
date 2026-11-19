import express from 'express'
import request from 'supertest'
import jwt from 'jsonwebtoken'
import { MongoClient, ObjectId } from 'mongodb'
import { MongoMemoryServer } from 'mongodb-memory-server'
import { TokenType, UserRole } from '~/constants/enum'
import databaseService from '~/services/database.service'
import { usersServices } from '~/services/users.services'
import notificationRoutes from './notification.routes'

jest.mock('~/services/redis.service', () => ({ __esModule: true, default: {} }))

test('notification routes enforce persisted roles, token type, and owner scope', async () => {
  const server = await MongoMemoryServer.create(), client = await MongoClient.connect(server.getUri())
  const db = client.db('notification_roles'), admin = new ObjectId(), staff = new ObjectId(), other = new ObjectId()
  const a = new ObjectId(), s = new ObjectId(), o = new ObjectId()
  const oldSecret = process.env.JWT_SECRET
  process.env.JWT_SECRET = 'synthetic-notification-test-secret'
  const lookup = jest.spyOn(usersServices, 'getUserById').mockImplementation(async id => ({ role: id === admin.toString() ? UserRole.Admin : UserRole.Staff } as any))
  const collection = jest.spyOn(databaseService, 'notifications', 'get').mockReturnValue(db.collection('notifications') as any)
  try {
    await db.collection('notifications').insertMany([{ _id: a, userId: admin, isRead: false, createdAt: new Date() }, { _id: s, userId: staff, isRead: false, createdAt: new Date() }, { _id: o, userId: other, isRead: false, createdAt: new Date() }])
    const token = (id: ObjectId, type = TokenType.AccessToken) => `Bearer ${jwt.sign({ user_id: id.toString(), token_type: type, role: UserRole.Admin }, process.env.JWT_SECRET!, { expiresIn: 60 })}`
    const app = express().use(express.json()).use('/notifications', notificationRoutes).use((err: any, _req: any, res: any, _next: any) => res.status(err.status || 500).end())
    await request(app).delete(`/notifications/${s}`).expect(401)
    await request(app).delete(`/notifications/${s}`).set('Authorization', token(staff)).expect(403)
    await request(app).delete(`/notifications/${s}`).set('Authorization', token(admin, TokenType.RefreshToken)).expect(401)
    await request(app).delete('/notifications/manual/anything').set('Authorization', token(staff)).send({ mode: 'all' }).expect(403)
    await request(app).get('/notifications').set('Authorization', token(staff)).expect(200)
    await request(app).put(`/notifications/${s}/read`).set('Authorization', token(staff)).expect(200)
    await request(app).put('/notifications/read-all').set('Authorization', token(staff)).expect(200)
    await request(app).delete(`/notifications/${o}`).set('Authorization', token(admin)).expect(403)
    await request(app).delete(`/notifications/${a}`).set('Authorization', token(admin)).expect(200)
    expect(await db.collection('notifications').countDocuments()).toBe(2)
  } finally {
    if (oldSecret === undefined) delete process.env.JWT_SECRET; else process.env.JWT_SECRET = oldSecret
    lookup.mockRestore(); collection.mockRestore(); await client.close(); await server.stop()
  }
}, 30000)
