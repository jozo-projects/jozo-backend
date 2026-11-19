import { MongoMemoryServer } from 'mongodb-memory-server'
import { MongoClient, ObjectId } from 'mongodb'
import { dispatchOperationalPush } from './operationalPush'

test('Mongo unique claim prevents concurrent replay and selects eligible staff plus admin', async () => {
  const mongo = await MongoMemoryServer.create()
  const client = await MongoClient.connect(mongo.getUri())
  try {
    const db = client.db('operational_test'), admin = new ObjectId(), staff = new ObjectId(), cancelled = new ObjectId()
    await db.collection('users').insertMany([{ _id: admin, role: 'admin' }, { _id: staff, role: 'staff' }])
    await db.collection('employee_schedules').insertMany([
      { userId: staff, date: new Date('2026-11-18T17:00:00Z'), shiftType: 'shift1', status: 'approved' },
      { userId: cancelled, date: new Date('2026-11-18T17:00:00Z'), shiftType: 'shift1', status: 'cancelled' }
    ])
    const send: any = jest.fn().mockResolvedValue('accepted'), sender: any = {}, config: any = {}
    const event = { id: 'support:abc', at: new Date('2026-11-19T03:00:00Z') }
    await Promise.all([dispatchOperationalPush(db, event, send, sender, config), dispatchOperationalPush(db, event, send, sender, config)])
    expect(send.mock.calls.map((x: any[]) => x[1]).sort()).toEqual([String(admin), String(staff)].sort())
    expect(await db.collection('operational_push_claims').countDocuments()).toBe(1)
  } finally { await client.close(); await mongo.stop() }
}, 30000)

test('only current staff on shift and admins receive operational alerts', async () => {
  const mongo = await MongoMemoryServer.create()
  const client = await MongoClient.connect(mongo.getUri())
  try {
    const db = client.db('operational_roles'), admin = new ObjectId(), staff = new ObjectId(), demoted = new ObjectId(), missing = new ObjectId(), offShift = new ObjectId(), clientUser = new ObjectId()
    await db.collection('users').insertMany([
      { _id: admin, role: 'admin' }, { _id: staff, role: 'staff' },
      { _id: demoted, role: 'user' }, { _id: clientUser, role: 'client' }, { _id: offShift, role: 'staff' }
    ])
    await db.collection('employee_schedules').insertMany([staff, demoted, missing, clientUser, admin].map(userId => ({
      userId, date: new Date('2026-11-18T17:00:00Z'), shiftType: 'shift1', status: 'approved'
    })))
    const send: any = jest.fn().mockResolvedValue('accepted')
    await dispatchOperationalPush(db, { id: 'support:roles', at: new Date('2026-11-19T03:00:00Z') }, send, {} as any, {} as any)
    expect(send.mock.calls.map((call: any[]) => call[1]).sort()).toEqual([String(admin), String(staff)].sort())
  } finally { await client.close(); await mongo.stop() }
}, 30000)
