// Disposable, loopback-only test fixture. Never imports application configuration.
import express from 'express'
import { MongoMemoryServer } from 'mongodb-memory-server'
import { MongoClient, ObjectId } from 'mongodb'
import { createQuizRouter } from './quiz.routes'

async function main() {
  const mongo = await MongoMemoryServer.create()
  const client = await MongoClient.connect(mongo.getUri())
  const db = client.db('quiz_integration'), room = new ObjectId(), schedule = new ObjectId()
  await db.collection('fnb_menu_item').insertOne({ _id: new ObjectId('507f1f77bcf86cd799439011'), name: 'Trà', isActive: true, hasVariant: false })
  await db.collection('rooms').insertOne({ _id: room, roomId: 1, roomName: 'Phòng thử' })
  await db.collection('room_schedules').insertOne({ _id: schedule, roomId: room, status: 'in use', startTime: new Date(Date.now() - 1000), endTime: new Date(Date.now() + 600000) })
  const pass: any = (req: any, _res: any, next: any) => { req.decoded_authorization = { user_id: '507f1f77bcf86cd799439012' }; next() }
  const app = express().use(express.json()).use('/quiz', createQuizRouter(db, pass, pass, async (_req, id) => id === room.toString()))
  const server = app.listen(0, '127.0.0.1', () => console.log(JSON.stringify({ port: (server.address() as any).port, schedule: schedule.toString() })))
  process.on('SIGTERM', () => server.close(async () => { await client.close(); await mongo.stop(); process.exit(0) }))
}
main().catch(e => { console.error(e); process.exit(1) })
