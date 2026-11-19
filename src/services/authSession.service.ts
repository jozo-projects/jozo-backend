import { randomBytes } from 'crypto'
import databaseService from './database.service'

// Single-document writes work on standalone Mongo as well as replica sets.
export const newSessionId = () => randomBytes(32).toString('base64url')
export async function createAuthSession(sessionId: string, userId: string, expiresAt: Date) {
  await databaseService.getCollection('auth_sessions').insertOne({ _id: sessionId as any, userId, expiresAt, revokedAt: null, createdAt: new Date() }, { writeConcern: { w: 'majority' } })
}
export async function isAuthSessionActive(sessionId: unknown, userId: unknown): Promise<boolean> {
  if (typeof sessionId !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(sessionId) || typeof userId !== 'string') return false
  return !!(await databaseService.getCollection('auth_sessions').findOne({ _id: sessionId as any, userId, revokedAt: null, expiresAt: { $gt: new Date() } }, { readPreference: 'primary' }))
}
export async function revokeAuthSession(sessionId: string, userId: string): Promise<boolean> {
  const result = await databaseService.getCollection('auth_sessions').updateOne(
    { _id: sessionId as any, userId, revokedAt: null, expiresAt: { $gt: new Date() } },
    { $set: { revokedAt: new Date() } },
    { writeConcern: { w: 'majority' } }
  )
  return result.modifiedCount === 1
}
