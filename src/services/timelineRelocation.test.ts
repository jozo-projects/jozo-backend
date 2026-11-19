import { ObjectId } from 'mongodb'
import { planTimelineRelocation } from './timelineRelocation'

const roomA = new ObjectId(), roomB = new ObjectId()
const make = (roomId: ObjectId, start: string, minutes: number) => ({
  _id: new ObjectId(), roomId, status: 'booked', startTime: new Date(start),
  endTime: new Date(new Date(start).getTime() + minutes * 60000), note: 'unchanged'
})

test('swap exchanges rooms while preserving each interval and attributes', () => {
  const a = make(roomA, '2030-01-01T10:00:00Z', 60)
  const b = make(roomB, '2030-01-01T12:00:00Z', 90)
  const [movedA, movedB] = planTimelineRelocation(a as never, { target: b as never }, [])
  expect(movedA).toMatchObject({ roomId: roomB, startTime: a.startTime, endTime: a.endTime, note: 'unchanged' })
  expect(movedB).toMatchObject({ roomId: roomA, startTime: b.startTime, endTime: b.endTime })
})

test('rejects a swap that overlaps a third schedule after durations are preserved', () => {
  const a = make(roomA, '2030-01-01T10:00:00Z', 60)
  const b = make(roomB, '2030-01-01T12:00:00Z', 90)
  const conflict = make(roomA, '2030-01-01T12:00:00Z', 60)
  expect(() => planTimelineRelocation(a as never, { target: b as never }, [conflict as never])).toThrow()
})

test('rejects non-booked source or target', () => {
  const a = make(roomA, '2030-01-01T10:00:00Z', 60)
  const b = { ...make(roomB, '2030-01-01T12:00:00Z', 60), status: 'in use' }
  expect(() => planTimelineRelocation(a as never, { target: b as never }, [])).toThrow()
})

test('move to empty ignores requested time and preserves exact interval', () => {
  const a = make(roomA, '2030-01-01T10:00:00Z', 60)
  const [moved] = planTimelineRelocation(a as never, { roomId: roomB, startTime: new Date('2030-01-01T15:00:00Z') }, [])
  expect(moved).toMatchObject({ roomId: roomB, startTime: a.startTime, endTime: a.endTime })
})
