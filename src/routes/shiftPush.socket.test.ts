import express from 'express'
import request from 'supertest'
import { createShiftPushRouter } from './shiftPush.routes'

test('real HTTP rejects unauthenticated challenge before any provider access', async () => {
  const db = { collection: jest.fn(() => ({})) } as any
  const app = express().use(express.json()).use(createShiftPushRouter(db))
  await request(app).post('/me/push/challenge').send({}).expect(401)
})
