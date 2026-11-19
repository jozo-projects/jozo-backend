import express from 'express'
import request from 'supertest'
import jwt from 'jsonwebtoken'
import { protect } from './auth.middleware'
import { TokenType, UserRole } from '~/constants/enum'
import { usersServices } from '~/services/users.services'

test('protect rejects refresh and other typed tokens while retaining legacy untyped access and persisted roles', async () => {
  const previous = process.env.JWT_SECRET
  process.env.JWT_SECRET = 'isolated-test-only-key'
  const lookup = jest.spyOn(usersServices, 'getUserById').mockResolvedValue({ role: UserRole.Staff } as any)
  const app = express()
  app.get('/staff', protect([UserRole.Staff]), (_req, res) => res.sendStatus(204))
  app.get('/admin', protect([UserRole.Admin]), (_req, res) => res.sendStatus(204))
  app.use((err: any, _req: any, res: any, _next: any) => res.status(err.status || 500).json({ message: err.message }))
  const bearer = (type?: number) => `Bearer ${jwt.sign({ user_id: '507f1f77bcf86cd799439011', ...(type === undefined ? {} : { token_type: type }) }, process.env.JWT_SECRET!, { expiresIn: 60 })}`
  try {
    await request(app).get('/staff').set('Authorization', bearer(TokenType.AccessToken)).expect(204)
    await request(app).get('/staff').set('Authorization', bearer()).expect(204)
    await request(app).get('/admin').set('Authorization', bearer(TokenType.AccessToken)).expect(403)
    await request(app).get('/staff').set('Authorization', bearer(TokenType.RefreshToken)).expect(401)
    await request(app).get('/staff').set('Authorization', bearer(999)).expect(401)
  } finally {
    lookup.mockRestore()
    if (previous === undefined) delete process.env.JWT_SECRET; else process.env.JWT_SECRET = previous
  }
})
