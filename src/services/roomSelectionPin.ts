import bcrypt from 'bcrypt'
import { Db } from 'mongodb'

const collection = 'room_device_authorization_config'
type Config = { _id: string; enabled?: boolean; roomSelectionPinHash?: unknown }
const validHash = (hash: unknown): hash is string => typeof hash === 'string' && /^\$2[ab]\$12\$[./A-Za-z0-9]{53}$/.test(hash)

export async function getRoomSelectionPinHash(db: Pick<Db, 'collection'>): Promise<string | null> {
  const config = await db.collection<Config>(collection).findOne({ _id: 'global' }, { projection: { roomSelectionPinHash: 1 }, readPreference: 'primary', maxTimeMS: 2000 })
  const hash = config?.roomSelectionPinHash
  if (hash === undefined) return null
  if (!validHash(hash)) throw new Error('INVALID_PIN_CONFIG')
  return hash
}

export async function setRoomSelectionPin(db: Pick<Db, 'collection'>, pin: string): Promise<void> {
  const hash = await bcrypt.hash(pin, 12)
  const configs = db.collection<Config>(collection)
  try {
    await configs.updateOne({ _id: 'global' }, { $set: { roomSelectionPinHash: hash }, $setOnInsert: { enabled: true } }, { upsert: true })
  } catch (error: any) {
    if (error?.code !== 11000) throw error
    await configs.updateOne({ _id: 'global' }, { $set: { roomSelectionPinHash: hash } })
  }
}

export async function verifyRoomSelectionPin(pin: string, hash: string): Promise<boolean> {
  return bcrypt.compare(pin, hash)
}
