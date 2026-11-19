import { ObjectId } from 'mongodb'
import { RoomSchedule } from '~/models/schemas/RoomSchdedule.schema'
import { ErrorWithStatus } from '~/models/Error'

type Destination = { target: RoomSchedule } | { roomId: ObjectId; startTime: Date }
const reject = (): never => { throw new ErrorWithStatus({ message: 'Lịch không hợp lệ hoặc bị trùng. Vui lòng tải lại.', status: 409 }) }

/** Pure planning only: caller must re-read and commit under a real transaction and shared lock. */
export function planTimelineRelocation(source: RoomSchedule, destination: Destination, others: RoomSchedule[]): RoomSchedule[] {
  const relocate = (item: RoomSchedule, roomId: ObjectId, startTime: Date): RoomSchedule => {
    if (item.status !== 'booked' || !item.endTime || !Number.isFinite(startTime.getTime())) return reject()
    const duration = item.endTime.getTime() - item.startTime.getTime()
    if (!Number.isFinite(duration) || duration <= 0) return reject()
    return { ...item, roomId, startTime, endTime: new Date(startTime.getTime() + duration) }
  }
  let planned: RoomSchedule[]
  if ('target' in destination) {
    const target = destination.target
    if (source._id?.equals(target._id)) return reject()
    planned = [relocate(source, target.roomId, source.startTime), relocate(target, source.roomId, target.startTime)]
  } else {
    planned = [relocate(source, destination.roomId, source.startTime)]
  }
  const activeOthers = others.filter(item => !['cancelled', 'finished'].includes(item.status) && !planned.some(p => p._id?.equals(item._id)))
  for (const [index, item] of planned.entries()) {
    for (const other of [...activeOthers, ...planned.slice(index + 1)]) {
      if (item.roomId.equals(other.roomId) && item.startTime.getTime() < (other.endTime?.getTime() ?? Infinity) && other.startTime.getTime() < item.endTime!.getTime()) return reject()
    }
  }
  return planned
}
