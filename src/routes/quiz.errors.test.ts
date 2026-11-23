import express from 'express'
import request from 'supertest'
import { createQuizRouter } from './quiz.routes'

test('quiz errors have a stable code and a user-facing message', async () => {
  const pass: any = (_req: any, _res: any, next: any) => next()
  const db: any = { collection: () => ({}) }
  const app = express().use('/quiz', createQuizRouter(db, pass, pass, async () => true))
  const result = await request(app).post('/quiz/results/invalid/claim')
  expect(result.status).toBe(400)
  expect(result.body).toMatchObject({ error: 'INVALID_ID', message: expect.any(String) })
  expect(result.body.message.length).toBeGreaterThan(0)
})
