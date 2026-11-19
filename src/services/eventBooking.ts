import { randomUUID } from 'crypto'
import { ErrorWithStatus } from '~/models/Error'

export type EventPhoto = { id: string; data: Buffer; contentType: string }
export async function persistEventBooking(schedules: any, media: any, schedule: any, photos: EventPhoto[]): Promise<{ insertedId: import('mongodb').ObjectId }> {
  const id = schedule._id
  if (photos.length) {
    try { await media.insertOne({ _id: id, photos, createdAt: new Date() }) }
    catch (error) {
      // An unacknowledged media insert might have committed; no booking exists yet.
      await media.deleteOne({ _id: id }).catch(() => undefined)
      throw error
    }
  }
  try { return await schedules.insertOne(schedule) }
  catch (error) {
    // Do not delete bytes if the schedule write may have committed.
    const saved = await schedules.findOne({ _id: id })
    if (saved) return { insertedId: id }
    if (photos.length) await media.deleteOne({ _id: id })
    throw error
  }
}
export function prepareEvent(video: unknown, consent: boolean, files: Express.Multer.File[]): { photos: EventPhoto[]; youtubeVideoId: string | null } {
  const invalid = () => { throw new ErrorWithStatus({ message: 'Invalid event media', status: 400 }) }
  if (video !== undefined && video !== '' && (typeof video !== 'string' || !/^[A-Za-z0-9_-]{11}$/.test(video))) invalid()
  if (files.length > 10 || (files.length > 0 && !consent)) invalid()
  const photos = files.map((file) => {
    const b = file.buffer
    if (!Buffer.isBuffer(b) || !b.length || b.length > 1024 * 1024) return invalid()
    let contentType = ''
    if (b.length >= 8 && b.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) contentType = 'image/png'
    else if (b.length >= 3 && b.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex'))) contentType = 'image/jpeg'
    else if (b.length >= 12 && b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP') contentType = 'image/webp'
    if (!contentType || file.mimetype !== contentType) return invalid()
    return { id: randomUUID(), data: b, contentType }
  })
  return { photos, youtubeVideoId: typeof video === 'string' && video ? video : null }
}
