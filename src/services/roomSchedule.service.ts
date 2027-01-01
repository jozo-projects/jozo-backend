import { hasBoardPending } from './boardPending'
import { acquireBoardGate, BoardGate } from './boardGameGate'
import { hasPendingFnbOrderForSchedule } from './fnbPendingOrder.service'
import { ObjectId, WithId } from 'mongodb'
import { parsePeopleCount } from '~/utils/peopleCount'
import { assertGameCapacity } from './gameCapacity'
import { withGameCapacityLock } from './gameCapacityLock'
import { planTimelineRelocation } from './timelineRelocation'
import { getGameCapacity } from './gameCapacity'
import { consumesMachineCapacity } from '~/utils/machineOccupancy'
import { hasMachineCapacity } from '~/utils/machineCapacity'
import { resolveBookingActivity } from '~/utils/bookingActivity'
// import { IRoomScheduleRequestBody, IRoomScheduleRequestQuery } from '~/models/requests/RoomSchedule.request'
import dayjs from 'dayjs'
import { RoomScheduleStatus, RoomStatus, RoomType } from '~/constants/enum'
import { HTTP_STATUS_CODE } from '~/constants/httpStatus'
import { ErrorWithStatus } from '~/models/Error'
import { IRoomScheduleRequestBody, IRoomScheduleRequestQuery } from '~/models/requests/RoomSchedule.request'
import { BookingSource, RoomSchedule } from '~/models/schemas/RoomSchdedule.schema'
import { generateUniqueBookingCode, parseDate, buildBookingCodeDuplicateFilter, getDateOfUseFromDate } from '~/utils/common'
import { pickCurrentRoomScheduleForClientFnb } from '~/utils/currentRoomSchedule'
import databaseService from './database.service'
import birthdayBenefitService from './birthdayBenefit.service'
import membershipService from './membership.service'
import fnbOrderService from './fnbOrder.service'
import { deleteImageFromCloudinary, uploadImageToCloudinary } from './cloudinary.service'
import redis from './redis.service'
import {
  assertRoomNotInMaintenance,
  emitScheduleChanged,
  resolveRoomIndex,
  roomEventEmitter,
  type ScheduleChangeAction
} from './room.service'

type ClientBooking = {
  peopleCount?: number
  _id?: string | ObjectId
  status: string
  room_type: string
  booking_date: string
  time_slots: string[]
  customer_name?: string
  customer_phone?: string
}

function validateObjectId(value: string) {
  if (typeof value !== 'string' || !ObjectId.isValid(value)) {
    throw new ErrorWithStatus({ message: 'Invalid ObjectId', status: HTTP_STATUS_CODE.BAD_REQUEST })
  }
}

function validateScheduleFields(schedule: IRoomScheduleRequestBody) {
  for (const value of [schedule.roomType, schedule.note, schedule.customerPhone]) {
    if (value != null && typeof value !== 'string') {
      throw new ErrorWithStatus({ message: 'Invalid schedule field type', status: HTTP_STATUS_CODE.BAD_REQUEST })
    }
  }
}

/**
 * RoomScheduleService
 * Cung cấp các hàm xử lý nghiệp vụ cho event lịch phòng.
 */
class RoomScheduleService {
  async relocateTimeline(id: string, body: { targetId?: string; roomId?: string; startTime?: string; expectedRoomId: string; expectedStartTime: string; targetExpectedRoomId?: string; targetExpectedStartTime?: string }) {
    const bad = () => { throw new ErrorWithStatus({ message: 'Lịch đã thay đổi hoặc không thể di chuyển. Vui lòng tải lại.', status: 409 }) }
    if (!ObjectId.isValid(id) || !ObjectId.isValid(body.expectedRoomId) || !Number.isFinite(Date.parse(body.expectedStartTime)) ||
      (body.targetId ? !ObjectId.isValid(body.targetId) || !body.targetExpectedRoomId || !ObjectId.isValid(body.targetExpectedRoomId) || !body.targetExpectedStartTime || !Number.isFinite(Date.parse(body.targetExpectedStartTime)) : !body.roomId || !ObjectId.isValid(body.roomId))) bad()
    const changed = await withGameCapacityLock(databaseService.roomDeviceAuthorizationStore, async () => {
      const capacity = await getGameCapacity(databaseService.roomDeviceAuthorizationStore)
      return databaseService.withRequiredTransaction(async session => {
        const source = await databaseService.roomSchedule.findOne({ _id: new ObjectId(id) }, { session })
        const target = body.targetId ? await databaseService.roomSchedule.findOne({ _id: new ObjectId(body.targetId) }, { session }) : null
        if (!source || !source.roomId.equals(new ObjectId(body.expectedRoomId)) || source.startTime.getTime() !== Date.parse(body.expectedStartTime) || (body.targetId && (!target || !target.roomId.equals(new ObjectId(body.targetExpectedRoomId!)) || target.startTime.getTime() !== Date.parse(body.targetExpectedStartTime!)))) return bad()
        // Resolve each booking against its source room before a move or a swap changes roomId.
        const destinationId = target?.roomId ?? new ObjectId(body.roomId!)
        const rooms = await databaseService.rooms.find({ _id: { $in: [source.roomId, destinationId] } }, { session }).toArray()
        const withSnapshot = (item: RoomSchedule): RoomSchedule => {
          const roomType = item.roomType || item.originalRoomType || rooms.find(r => r._id.equals(item.roomId))?.roomType
          if (!roomType || typeof roomType !== 'string' || !roomType.trim()) return bad()
          const type = roomType.trim().toLowerCase()
          const fixed = type === 'board_game' || type === 'dorm'
          return {
            ...item,
            roomType: roomType as RoomType,
            ...(fixed ? { activityType: resolveBookingActivity(type) } : {})
          }
        }
        const moving = withSnapshot(source)
        const destination = target ? { target: withSnapshot(target) } : { roomId: destinationId, startTime: source.startTime }
        const planned = planTimelineRelocation(moving, destination, [])
        if (planned.some((s, i) => getDateOfUseFromDate(s.startTime) !== getDateOfUseFromDate((i ? target! : source).startTime))) return bad()
        if (planned.some(s => !rooms.some(r => r._id.equals(s.roomId) && r.status !== RoomStatus.Maintenance))) return bad()
        const all = await databaseService.roomSchedule.find({ status: { $nin: [RoomScheduleStatus.Cancelled, RoomScheduleStatus.Finished] } }, { session }).toArray()
        planTimelineRelocation(moving, destination, all)
        const remaining = all.filter(s => !planned.some(p => p._id?.equals(s._id)))
        for (const item of planned) {
          if (consumesMachineCapacity(item) && !hasMachineCapacity(capacity, { start: item.startTime, end: item.endTime! }, [...remaining, ...planned.filter(p => !p._id?.equals(item._id))].filter(s => ['booked', 'in use'].includes(s.status) && consumesMachineCapacity(s)).map(s => ({ start: s.startTime, end: s.endTime ?? null })))) return bad()
        }
        for (const item of planned) {
          const original = item._id!.equals(source._id) ? source : target!
          const room = rooms.find(r => r._id.equals(item.roomId))!
          const snapshot = {
            ...(!original.roomType ? { roomType: item.roomType } : {}),
            ...(item.activityType !== original.activityType ? { activityType: item.activityType } : {})
          }
          const result = await databaseService.roomSchedule.updateOne({ _id: item._id, status: RoomScheduleStatus.Booked, roomId: original.roomId, startTime: original.startTime, endTime: original.endTime }, { $set: { ...snapshot, roomId: item.roomId, startTime: item.startTime, endTime: item.endTime, updatedAt: new Date(), actualRoomType: room.roomType as RoomType }, ...(item.roomId.equals(original.roomId) ? {} : { $push: { roomChangeLogs: { fromRoomId: original.roomId, toRoomId: item.roomId, changedAt: new Date(), changedBy: 'timeline' } } }) }, { session })
          if (result.matchedCount !== 1) return bad()
        }
        // A customer-origin schedule may be standalone (online booking) or linked to
        // a legacy booking. Synchronize every linked record, including legacy
        // schedules whose source was not set, in the same transaction.
        const ids = planned.map(item => item._id!)
        const linked = await databaseService.bookings.find({ room_schedules: { $in: [...ids.map(id => id.toHexString()), ...ids] as any } }, { session }).toArray()
        const time = (date: Date) => new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Ho_Chi_Minh', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(date)
        const slot = (item: RoomSchedule) => `${time(item.startTime)}-${time(item.endTime!)}`
        for (const booking of linked) {
          if (!['confirmed', 'pending'].includes(booking.status) || !Array.isArray(booking.time_slots) || !Array.isArray(booking.room_schedules)) return bad()
          const slots = [...booking.time_slots]
          const used = new Set<number>()
          for (const item of planned) {
            if (!booking.room_schedules.some(id => String(id) === item._id!.toHexString())) continue
            const original = item._id!.equals(source._id) ? source : target!
            if (!original.endTime || booking.booking_date !== getDateOfUseFromDate(original.startTime)) return bad()
            const matches = booking.time_slots.map((value, index) => value === slot(original) ? index : -1).filter(index => index >= 0 && !used.has(index))
            if (matches.length !== 1) return bad()
            used.add(matches[0])
            slots[matches[0]] = slot(item)
          }
          const result = await databaseService.bookings.updateOne({ _id: booking._id, status: booking.status, booking_date: booking.booking_date, room_schedules: booking.room_schedules, time_slots: booking.time_slots }, { $set: { time_slots: slots } }, { session })
          if (result.matchedCount !== 1) return bad()
        }
        return planned
      }).catch(error => {
        if (error?.code === 20 && /Transaction numbers are only allowed/.test(String(error.message))) throw new ErrorWithStatus({ message: 'Máy chủ chưa hỗ trợ transaction; không thể chuyển lịch.', status: 409 })
        throw error
      })
    })
    for (const item of changed) await this.notifyScheduleChanged('updated', item).catch(error => console.error('Timeline notification failed', error))
    return changed
  }
  async getCancellations(start: Date, end: Date, page: number, limit: number) {
    const range = { status: RoomScheduleStatus.Cancelled, cancelledAt: { $gte: start, $lt: end } }
    const [report, unknownTimestampCount] = await Promise.all([
      databaseService.roomSchedule.aggregate([
        { $match: range },
        { $facet: {
          items: [{ $sort: { cancelledAt: -1, _id: -1 } }, { $skip: (page - 1) * limit }, { $limit: limit }],
          totals: [{ $count: 'count' }],
          bySource: [{ $group: { _id: { $ifNull: ['$cancellationSource', 'unknown'] }, count: { $sum: 1 } } }, { $project: { _id: 0, source: '$_id', count: 1 } }, { $sort: { source: 1 } }]
        } }
      ]).toArray(),
      databaseService.roomSchedule.countDocuments({ status: RoomScheduleStatus.Cancelled, cancelledAt: { $not: { $type: 'date' } } })
    ])
    const data = report[0]
    return { items: data.items, total: data.totals[0]?.count || 0, page, limit, bySource: data.bySource, unknownTimestampCount }
  }
  /**
   * Lấy danh sách lịch phòng theo filter
   * @param filter - Đối tượng filter {IRoomScheduleRequestQuery}
   *    Có thể bao gồm: roomId, date (ISO string hoặc Date), status
   * @returns Mảng các lịch phòng
   */
  async getSchedules(filter: IRoomScheduleRequestQuery): Promise<RoomSchedule[]> {
    const query: {
      roomId?: ObjectId
      startTime?: { $gte: Date; $lt: Date }
      status?: RoomSchedule['status']
      source?: BookingSource
    } = {}

    if (filter.roomId) {
      query.roomId = new ObjectId(filter.roomId)
    }

    if (filter.date) {
      const timeZone = 'Asia/Ho_Chi_Minh'
      // FE truyền "2025-03-15T17:00:00.000Z" đại diện cho 00:00 ngày 16 theo giờ Việt Nam,
      // vì vậy ta tạo đối tượng dayjs từ UTC rồi chuyển sang múi giờ Việt Nam.
      const localDate = dayjs.utc(filter.date).tz(timeZone)
      const startOfDay = localDate.startOf('day').utc().toDate() // 00:00 ngày 16 VN → UTC: 2025-03-15T17:00:00.000Z
      const endOfDay = localDate.endOf('day').utc().toDate() // 23:59:59.999 ngày 16 VN → UTC: 2025-03-16T16:59:59.999Z
      query.startTime = { $gte: startOfDay, $lt: endOfDay }
    }

    if (filter.status) {
      query.status = filter.status
    }

    // Thêm lọc theo source nếu được chỉ định
    if (filter.source) {
      query.source = filter.source
    }

    console.log('Final query:', query)
    return await databaseService.roomSchedule.find(query).toArray()
  }

  /**
   * Tablet/client FNB chỉ có roomId. Ưu tiên phiên In Use đang chiếm phòng,
   * không gắn món vào booking tương lai chỉ vì createdAt mới hơn.
   */
  async findCurrentScheduleForClientFnb(
    roomObjectId: ObjectId,
    now = new Date()
  ): Promise<WithId<RoomSchedule> | null> {
    const candidates = await databaseService.roomSchedule
      .find({
        roomId: roomObjectId,
        status: { $in: [RoomScheduleStatus.Booked, RoomScheduleStatus.InUse] }
      })
      .toArray()
    return pickCurrentRoomScheduleForClientFnb(candidates, now)
  }

  /**
   * Lấy thông tin lịch phòng theo id
   * @param id - RoomSchedule id
   * @returns Một lịch phòng
   */
  async getScheduleById(id: string) {
    return await databaseService.roomSchedule.findOne({ _id: new ObjectId(id) })
  }

  /**
   * So sánh thời gian chỉ tính đến giờ và phút, bỏ qua giây
   * @param time1 - Thời gian thứ nhất
   * @param time2 - Thời gian thứ hai
   * @returns true nếu time1 >= time2 (chỉ tính giờ và phút)
   */
  private compareTimeIgnoreSeconds(time1: Date, time2: Date): boolean {
    const time1Minutes = time1.getHours() * 60 + time1.getMinutes()
    const time2Minutes = time2.getHours() * 60 + time2.getMinutes()
    return time1Minutes >= time2Minutes
  }

  /**
   * Parse time slot (HH:mm-HH:mm) với booking date, cho phép slot qua đêm (vd: 23:00-01:00).
   */
  private parseTimeSlotWithOvernight(
    bookingDate: string,
    timeSlot: string,
    timeZone: string
  ): { startTime: Date; endTime: Date } {
    const [startTimeStr, endTimeStr] = timeSlot.split('-')
    const startTime = dayjs.tz(`${bookingDate} ${startTimeStr}`, 'YYYY-MM-DD HH:mm', timeZone).toDate()
    let endTime = dayjs.tz(`${bookingDate} ${endTimeStr}`, 'YYYY-MM-DD HH:mm', timeZone).toDate()
    if (endTime.getTime() <= startTime.getTime()) {
      endTime = dayjs.tz(`${bookingDate} ${endTimeStr}`, 'YYYY-MM-DD HH:mm', timeZone).add(1, 'day').toDate()
    }
    return { startTime, endTime }
  }

  /**
   * Kiểm tra trùng lịch cho một phòng, cho phép loại trừ một schedule cụ thể.
   */
  private async ensureNoOverlap(roomId: ObjectId, startTime: Date, endTime: Date | null, excludeScheduleId?: ObjectId) {
    const effectiveEndTime = endTime || new Date('9999-12-31T23:59:59.999Z')

    const overlapQuery: Record<string, unknown> = {
      roomId,
      status: { $nin: [RoomScheduleStatus.Cancelled, RoomScheduleStatus.Finished] },
      $or: [
        {
          startTime: { $lt: effectiveEndTime },
          endTime: { $gt: startTime }
        },
        {
          endTime: null,
          startTime: { $lt: effectiveEndTime }
        }
      ]
    }

    if (excludeScheduleId) {
      overlapQuery._id = { $ne: excludeScheduleId }
    }

    const overlap = await databaseService.roomSchedule.findOne(overlapQuery)
    if (overlap) {
      throw new ErrorWithStatus({
        message: 'An overlapping event exists for the room.',
        status: HTTP_STATUS_CODE.CONFLICT
      })
    }
  }

  /**
   * Validate thời gian cho lịch phòng.
   * Đối với trạng thái "Booked":
   * - Bắt buộc phải có endTime.
   * - endTime phải lớn hơn hoặc bằng startTime (chỉ tính giờ và phút).
   * - Khoảng cách giữa startTime và endTime không vượt quá 8 tiếng.
   *
   * @param schedule - Đối tượng lịch phòng {IRoomScheduleRequestBody}
   * @returns Một object chứa startTime và endTime (có thể null nếu không được cung cấp)
   * @throws ErrorWithStatus nếu dữ liệu không hợp lệ
   */
  private validateScheduleTimes(schedule: IRoomScheduleRequestBody): { startTime: Date; endTime: Date | null } {
    const startTime = parseDate(schedule.startTime)
    const endTime = schedule.endTime ? parseDate(schedule.endTime) : null

    if (schedule.status === RoomScheduleStatus.Booked) {
      if (!endTime) {
        throw new ErrorWithStatus({
          message: 'For booked status, endTime is required.',
          status: HTTP_STATUS_CODE.UNPROCESSABLE_ENTITY
        })
      }

      const minDurationMs = 0 // Cho phép duration = 0 (startTime = endTime)
      const maxDurationMs = 8 * 60 * 60 * 1000 // 8 hours in milliseconds

      // FE sẽ gửi full datetime chính xác (cả ngày và giờ),
      // BE chỉ kiểm tra endTime > startTime và trong giới hạn thời lượng, dùng dayjs để nhất quán
      const start = dayjs(startTime)
      const end = dayjs(endTime)
      const diffMs = end.diff(start, 'millisecond')

      if (diffMs <= 0) {
        throw new ErrorWithStatus({
          message: 'endTime must be after startTime.',
          status: HTTP_STATUS_CODE.UNPROCESSABLE_ENTITY
        })
      }

      // Validate minimum duration (cho phép = 0)
      if (diffMs < minDurationMs) {
        throw new ErrorWithStatus({
          message: 'Booking duration cannot be negative.',
          status: HTTP_STATUS_CODE.UNPROCESSABLE_ENTITY
        })
      }

      // Validate maximum duration
      if (diffMs > maxDurationMs) {
        throw new ErrorWithStatus({
          message: 'For booked status, the maximum duration is 8 hours.',
          status: HTTP_STATUS_CODE.UNPROCESSABLE_ENTITY
        })
      }
    }
    return { startTime, endTime }
  }

  /**
   * Tạo mới một event lịch phòng
   * @param schedule - Đối tượng lịch phòng {IRoomScheduleRequestBody}
   * @returns id của lịch phòng vừa tạo
   */
  async createSchedule(schedule: IRoomScheduleRequestBody) {
    validateScheduleFields(schedule)
    validateObjectId(schedule.roomId)
    if (schedule.promotionId) validateObjectId(schedule.promotionId)
    return withGameCapacityLock(databaseService.roomDeviceAuthorizationStore, () => this.createScheduleLocked(schedule))
  }

  private async createScheduleLocked(schedule: IRoomScheduleRequestBody) {
    const peopleCount = parsePeopleCount(schedule.peopleCount)
    // Validate và parse startTime, endTime dựa trên nghiệp vụ
    const { startTime, endTime } = this.validateScheduleTimes(schedule)

    // Phòng đang bảo trì không được gán book/lịch sử dụng
    if (schedule.status !== RoomScheduleStatus.Maintenance) {
      await assertRoomNotInMaintenance(schedule.roomId)
    }

    // Kiểm tra trùng lịch tại phòng
    await this.ensureNoOverlap(new ObjectId(schedule.roomId), startTime, endTime)

    // Nếu không có overlap, tiến hành tạo event mới
    // Sinh bookingCode nếu status là Booked
    const dateOfUse = getDateOfUseFromDate(startTime)
    let bookingCode: string | undefined
    if (schedule.status === RoomScheduleStatus.Booked) {
      bookingCode = await generateUniqueBookingCode(async (code) => {
        const existingSchedule = await databaseService.roomSchedule.findOne(
          buildBookingCodeDuplicateFilter(dateOfUse, code)
        )
        return !!existingSchedule
      })
    }

    const scheduleData = new RoomSchedule(
      schedule.roomId,
      startTime,
      schedule.status,
      endTime,
      schedule.createdBy || 'system',
      schedule.updatedBy || 'system',
      schedule.note,
      schedule.source || BookingSource.Staff, // Sử dụng source được cung cấp hoặc mặc định là Staff
      bookingCode,
      schedule.customerName ?? undefined,
      schedule.customerPhone ?? undefined,
      schedule.customerEmail ?? undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      dateOfUse
    )

    // Đánh dấu lịch có quà nếu admin/staff chọn
    const giftEnabled = schedule.giftEnabled ?? false
    scheduleData.giftEnabled = !!giftEnabled

    if (schedule.promotionId) {
      scheduleData.promotionId = new ObjectId(schedule.promotionId)
    }

    // Chốt roomType riêng cho schedule: ưu tiên giá trị FE truyền, nếu không thì snapshot từ phòng hiện tại.
    // Nhờ vậy schedule giữ nguyên size dù phòng vật lý bị đổi roomType bởi schedule khác.
    if (schedule.roomType) {
      scheduleData.roomType = schedule.roomType
    } else {
      const room = await databaseService.rooms.findOne({ _id: scheduleData.roomId })
      scheduleData.roomType = (room?.roomType as RoomType | undefined) ?? undefined
    }

    if (schedule.birthdayDraft !== undefined) {
      const config = await membershipService.getConfig()
      scheduleData.birthdayDraft = await birthdayBenefitService.prepareDraft(schedule.customerPhone, schedule.birthdayDraft, config.birthday, schedule.status === RoomScheduleStatus.Booked ? startTime : new Date())
    }
    scheduleData.activityType = resolveBookingActivity(String(scheduleData.roomType ?? ''), schedule.activityType, schedule.note)
    if (peopleCount !== undefined) scheduleData.peopleCount = peopleCount
    await assertGameCapacity(scheduleData, databaseService.roomDeviceAuthorizationStore, databaseService.roomSchedule)
    const result = await databaseService.roomSchedule.insertOne(scheduleData)
    scheduleData._id = result.insertedId

    const room = await databaseService.rooms.findOne({ _id: scheduleData.roomId })
    const roomIndex = room?.roomId != null ? String(room.roomId) : undefined

    if (scheduleData.giftEnabled && roomIndex) {
      roomEventEmitter.emit('gift_enabled', {
        roomId: roomIndex,
        scheduleId: result.insertedId.toString()
      })
    }

    emitScheduleChanged('created', scheduleData, roomIndex)

    // Tự động tạo FNB order trống cho room schedule từ admin/staff
    try {
      await fnbOrderService.createFnbOrder(result.insertedId.toString(), { lines: [] }, schedule.createdBy || 'system')
      console.log(`Đã tạo FNB order tự động cho room schedule: ${result.insertedId}`)
    } catch (fnbOrderError) {
      console.error('Lỗi khi tạo FNB order tự động:', fnbOrderError)
      // Không fail toàn bộ request nếu chỉ lỗi tạo FNB order
    }

    return result.insertedId
  }

  /**
   * Xóa tất cả các cache liên quan đến phòng
   * @param roomId - ID của phòng cần xóa cache
   */
  async clearRoomCache(roomId: string): Promise<void> {
    try {
      console.log(`Clearing all cache for room ${roomId}`)

      // Xóa tất cả dữ liệu Redis liên quan đến phòng
      await Promise.all([
        // Bỏ các lệnh xóa cache bài hát
        // redis.del(`room_${roomId}_queue`),
        // redis.del(`room_${roomId}_now_playing`),
        // redis.del(`room_${roomId}_playback`),
        // redis.del(`room_${roomId}_current_time`),
        redis.del(`room_${roomId}_notification`)
      ])

      // Bỏ các lệnh emit events về bài hát
      // roomEventEmitter.emit('queue_updated', { roomId, queue: [] })
      // roomEventEmitter.emit('now_playing_cleared', { roomId })
      // roomEventEmitter.emit('now_playing', { roomId, nowPlaying: null })
      // roomEventEmitter.emit('playback_status', { roomId, playbackStatus: 'stopped' })
      // roomEventEmitter.emit('current_time', { roomId, currentTime: 0 })

      console.log(`Successfully cleared notification cache for room ${roomId}`)
    } catch (error) {
      console.error(`Error clearing cache for room ${roomId}:`, error)
    }
  }

  /**
   * Cập nhật event lịch phòng
   * @param id - RoomSchedule id
   * @param schedule - Đối tượng lịch phòng cần cập nhật {IRoomScheduleRequestBody}
   * @returns Số lượng bản ghi được cập nhật
   */
  async updateSchedule(id: string, schedule: IRoomScheduleRequestBody) {
    validateScheduleFields(schedule)
    validateObjectId(id)
    if (schedule.newRoomId) validateObjectId(schedule.newRoomId)
    if (schedule.promotionId != null && schedule.promotionId !== '') validateObjectId(schedule.promotionId)
    return withGameCapacityLock(databaseService.roomDeviceAuthorizationStore, async () => {
      const current = await databaseService.roomSchedule.findOne({ _id: new ObjectId(id) })
      if (!current) return this.updateScheduleLocked(id, schedule)
      const effectiveType = current.roomType || current.originalRoomType || (await databaseService.rooms.findOne({ _id: current.roomId }))?.roomType
      const isBoard = (value: unknown) => typeof value === "string" && value.trim().toLowerCase() === RoomType.BoardGame
      if (!isBoard(effectiveType) && !isBoard(schedule.roomType) && !schedule.newRoomId)
        return this.updateScheduleLocked(id, schedule)
      const release = await acquireBoardGate(id)
      try {
        const changesSession =
          schedule.newRoomId ||
          schedule.status !== undefined ||
          schedule.roomType !== undefined ||
          schedule.startTime !== undefined ||
          schedule.endTime !== undefined
        if (changesSession && ((await hasBoardPending(current._id)) || (await hasPendingFnbOrderForSchedule(id)))) {
          throw new ErrorWithStatus({ status: 409, message: 'Vui lòng xử lý đơn đang chờ trước khi sửa lịch.' })
        }
        return await this.updateScheduleLocked(id, schedule, release)
      } finally {
        await release()
      }
    })
  }

  private async updateScheduleLocked(id: string, schedule: IRoomScheduleRequestBody, gate?: BoardGate) {
    const updateData: Partial<RoomSchedule> = {}
    const updateOperations: Record<string, any> = { $set: updateData }
    const updatedAt = new Date()

    // Lấy thông tin hiện tại của lịch phòng
    const currentSchedule = await databaseService.roomSchedule.findOne({ _id: new ObjectId(id) })
    if (!currentSchedule) {
      throw new ErrorWithStatus({
        message: 'Schedule not found',
        status: HTTP_STATUS_CODE.NOT_FOUND
      })
    }

    const previousGiftEnabled = !!currentSchedule.giftEnabled
    const targetStartTime = schedule.startTime ? new Date(schedule.startTime) : currentSchedule.startTime
    const targetEndTime =
      schedule.endTime !== undefined
        ? schedule.endTime
          ? new Date(schedule.endTime)
          : null
        : currentSchedule.endTime || null

    // Đổi room nếu có yêu cầu newRoomId
    if (schedule.newRoomId) {
      if (
        currentSchedule.status === RoomScheduleStatus.Cancelled ||
        currentSchedule.status === RoomScheduleStatus.Finished
      ) {
        throw new ErrorWithStatus({
          message: 'Cannot change room for cancelled or finished schedules.',
          status: HTTP_STATUS_CODE.BAD_REQUEST
        })
      }

      const newRoomObjectId = new ObjectId(schedule.newRoomId)
      if (newRoomObjectId.equals(currentSchedule.roomId)) {
        throw new ErrorWithStatus({
          message: 'New roomId must be different from current roomId.',
          status: HTTP_STATUS_CODE.BAD_REQUEST
        })
      }

      await assertRoomNotInMaintenance(newRoomObjectId)
      await this.ensureNoOverlap(newRoomObjectId, targetStartTime, targetEndTime, currentSchedule._id)

      updateData.roomId = newRoomObjectId
      updateOperations.$push = {
        roomChangeLogs: {
          fromRoomId: currentSchedule.roomId,
          toRoomId: newRoomObjectId,
          changedAt: updatedAt,
          changedBy: schedule.updatedBy || 'system',
          note: schedule.roomChangeNote
        }
      }

      // Giữ nguyên roomType đã chốt trên schedule (size khách đặt / lúc tạo).
      // Không lấy theo phòng mới — tránh nhỏ→lớn làm đổi giá/bill theo Large.
      const newRoom = await databaseService.rooms.findOne({ _id: newRoomObjectId })
      if (newRoom?.roomType) {
        updateData.actualRoomType = newRoom.roomType as RoomType
      }
      if (!currentSchedule.roomType && currentSchedule.originalRoomType) {
        updateData.roomType = currentSchedule.originalRoomType
      }
    }

    // Time-only edits and reactivation can also create a room collision. This
    // runs under the same lock as creators and timeline relocation.
    const targetStatus = schedule.status ?? currentSchedule.status
    if (!schedule.newRoomId && ![RoomScheduleStatus.Cancelled, RoomScheduleStatus.Finished].includes(targetStatus) &&
      (schedule.startTime !== undefined || schedule.endTime !== undefined || schedule.status !== undefined)) {
      await this.ensureNoOverlap(currentSchedule.roomId, targetStartTime, targetEndTime, currentSchedule._id)
    }

    if (schedule.startTime) {
      updateData.startTime = targetStartTime
    }
    if (schedule.endTime !== undefined) {
      updateData.endTime = targetEndTime
    }
    if (schedule.status) {
      updateData.status = schedule.status
    }
    const cancelling = schedule.status === RoomScheduleStatus.Cancelled && currentSchedule.status !== RoomScheduleStatus.Cancelled
    if (cancelling) {
      updateData.cancelledAt = updatedAt
      if (schedule.updatedBy) updateData.cancelledBy = schedule.updatedBy
      if (schedule.updatedBy) updateData.cancellationSource = 'staff'
      if (typeof schedule.cancellationReason === 'string' && schedule.cancellationReason.trim()) updateData.cancellationReason = schedule.cancellationReason.trim()
      updateOperations.$unset = {
        ...(!schedule.updatedBy ? { cancelledBy: '', cancellationSource: '' } : {}),
        ...(!updateData.cancellationReason ? { cancellationReason: '' } : {})
      }
      if (!Object.keys(updateOperations.$unset).length) delete updateOperations.$unset
    }
    // Có thể cập nhật thêm thông tin audit như updatedBy nếu cần
    if (currentSchedule.roomType === RoomType.BoardGame && (
      schedule.newRoomId || (schedule.status && schedule.status !== currentSchedule.status) ||
      (schedule.roomType && schedule.roomType !== currentSchedule.roomType)
    )) {
      const bookingCheckIn = currentSchedule.status === RoomScheduleStatus.Booked && schedule.status === RoomScheduleStatus.InUse &&
        !schedule.newRoomId && (!schedule.roomType || schedule.roomType === currentSchedule.roomType)
      // Legacy BSON may contain null rather than an absent revision. $inc rejects null.
      // The per-schedule gate protects this read/modify/write. Keep the existing PIN on check-in.
      updateData.boardAccessRevision = (currentSchedule.boardAccessRevision ?? 0) + 1
      if (!bookingCheckIn) updateData.boardPinRevision = (currentSchedule.boardPinRevision ?? 0) + 1
    }
    updateData.updatedAt = updatedAt
    if (schedule.updatedBy) {
      updateData.updatedBy = schedule.updatedBy
    }

    // Khi đổi phòng: bỏ qua roomType từ FE — schedule giữ size đã chốt
    if (schedule.roomType && !schedule.newRoomId) {
      updateData.roomType = schedule.roomType
    }
    if (schedule.note !== undefined) {
      updateData.note = schedule.note
    }
    if (schedule.giftEnabled !== undefined) {
      updateData.giftEnabled = !!schedule.giftEnabled
    }
    if (schedule.customerName !== undefined) {
      updateData.customerName = schedule.customerName as string | undefined
    }
    if (schedule.peopleCount !== undefined) updateData.peopleCount = parsePeopleCount(schedule.peopleCount)
    if (schedule.customerPhone !== undefined) {
      updateData.customerPhone = schedule.customerPhone as string | undefined
    }
    if (schedule.customerEmail !== undefined) {
      updateData.customerEmail = schedule.customerEmail as string | undefined
    }
    if (schedule.promotionId !== undefined) {
      if (schedule.promotionId === null || schedule.promotionId === '') {
        updateOperations.$unset = { ...(updateOperations.$unset || {}), promotionId: '' }
      } else {
        updateData.promotionId = new ObjectId(schedule.promotionId)
      }
    }

    if (schedule.birthdayDraft !== undefined) {
      if ([RoomScheduleStatus.Finished, RoomScheduleStatus.Cancelled].includes(currentSchedule.status)) {
        throw new ErrorWithStatus({ message: 'Lịch đã kết thúc, không thể sửa bản nháp sinh nhật.', status: 409 })
      }
      const config = await membershipService.getConfig()
      updateData.birthdayDraft = await birthdayBenefitService.prepareDraft(
        schedule.customerPhone !== undefined ? schedule.customerPhone : currentSchedule.customerPhone,
        schedule.birthdayDraft, config.birthday,
        (schedule.status ?? currentSchedule.status) === RoomScheduleStatus.Booked ? targetStartTime : updatedAt
      )
    } else if (schedule.customerPhone !== undefined && (schedule.customerPhone ?? '').trim() !== (currentSchedule.customerPhone ?? '').trim()) {
      updateData.birthdayDraft = null
    }
    // Do not let a stale draft save race a member change or a completed checkout.
    const draftGuard = schedule.birthdayDraft !== undefined ? { customerPhone: currentSchedule.customerPhone !== undefined ? currentSchedule.customerPhone : { $exists: false }, status: currentSchedule.status } : {}
    const changesActivity =
      schedule.activityType !== undefined || schedule.roomType !== undefined ||
      schedule.status !== undefined || !!schedule.newRoomId
    if (changesActivity) {
      // A legacy move must use the source room, never the destination's pricing category.
      const snapshot = updateData.roomType || currentSchedule.roomType || currentSchedule.originalRoomType
      const type = snapshot || (await databaseService.rooms.findOne({ _id: currentSchedule.roomId }))?.roomType
      const normalized = String(type ?? '').trim().toLowerCase()
      const fixed = normalized === 'board_game' || normalized === 'dorm'
      if (!currentSchedule.roomType && type && (fixed || schedule.newRoomId)) updateData.roomType = type as RoomType
      if (fixed || schedule.activityType !== undefined) {
        updateData.activityType = resolveBookingActivity(normalized, schedule.activityType, schedule.note)
      } else if (updateData.roomType && currentSchedule.activityType === 'board-game') {
        updateOperations.$unset = { ...updateOperations.$unset, activityType: '' }
      }
    }
    // Recheck changed time, activity or status, excluding this schedule itself.
    if (schedule.startTime !== undefined || schedule.endTime !== undefined || changesActivity || schedule.note !== undefined) {
      await assertGameCapacity({ ...currentSchedule, ...updateData }, databaseService.roomDeviceAuthorizationStore, databaseService.roomSchedule, currentSchedule._id)
    }
    const save = () => databaseService.roomSchedule.updateOne({ _id: new ObjectId(id), ...draftGuard, ...(cancelling ? { status: currentSchedule.status } : {}) }, updateOperations)
    const result = await (gate ? gate.write(save) : save())
    if (schedule.birthdayDraft !== undefined && result.matchedCount === 0) throw new ErrorWithStatus({ message: 'Lịch đã thay đổi. Vui lòng tải lại.', status: 409 })
    if (cancelling && result.matchedCount === 0) throw new ErrorWithStatus({ message: 'Schedule changed; please try again', status: 409 })

    // Emit sự kiện khi giftEnabled thay đổi để FE ẩn/hiện nút mở quà
    const newGiftEnabled = schedule.giftEnabled !== undefined ? !!schedule.giftEnabled : previousGiftEnabled
    if (previousGiftEnabled !== newGiftEnabled) {
      const room = await databaseService.rooms.findOne({ _id: currentSchedule.roomId })
      if (room?.roomId !== undefined && room?.roomId !== null) {
        const roomIndex = String(room.roomId)
        roomEventEmitter.emit('gift_status_changed', {
          roomId: roomIndex,
          scheduleId: id,
          giftEnabled: newGiftEnabled
        })

        // Giữ nguyên event gift_enabled cho trường hợp bật quà (compatibility với client cũ)
        if (newGiftEnabled) {
          roomEventEmitter.emit('gift_enabled', { roomId: roomIndex, scheduleId: id })
        }
      }
    }

    // Nếu đang cập nhật trạng thái thành "Finished", chỉ xóa cache (không tự tạo bill)
    if (schedule.status === RoomScheduleStatus.Finished && currentSchedule.status !== RoomScheduleStatus.Finished) {
      await this.deleteSchedulePhotos(id)
      await this.clearRoomCache(currentSchedule.roomId.toString())
    }

    // Nếu đổi room, clear cache cho cả phòng cũ và mới
    if (schedule.newRoomId) {
      await Promise.all([
        this.clearRoomCache(currentSchedule.roomId.toString()),
        this.clearRoomCache(schedule.newRoomId)
      ])
    }

    if (result.modifiedCount > 0) {
      const updatedSchedule = await databaseService.roomSchedule.findOne({ _id: new ObjectId(id) })
      if (updatedSchedule) {
        let action: ScheduleChangeAction = 'updated'
        if (updatedSchedule.status === RoomScheduleStatus.Cancelled) action = 'cancelled'
        else if (updatedSchedule.status === RoomScheduleStatus.Finished) action = 'finished'
        await this.notifyScheduleChanged(action, updatedSchedule)
      }
    }

    return result.modifiedCount
  }

  /**
   * Hủy event lịch phòng: chỉ cho phép nếu event hiện tại đang ở trạng thái "booked"
   * @param id - RoomSchedule id
   * @returns Số lượng bản ghi được cập nhật
   */
  async cancelSchedule(id: string, updatedBy?: string, reason?: string) {
    // Lấy event hiện tại theo id
    const currentEvent = await databaseService.roomSchedule.findOne({ _id: new ObjectId(id) })
    if (!currentEvent) {
      throw new ErrorWithStatus({
        message: 'Event not found',
        status: HTTP_STATUS_CODE.NOT_FOUND
      })
    }
    // Kiểm tra trạng thái hiện tại
    if (currentEvent.status !== RoomScheduleStatus.Booked) {
      throw new ErrorWithStatus({
        message: 'Only events in "booked" status can be cancelled',
        status: HTTP_STATUS_CODE.BAD_REQUEST
      })
    }
    const now = new Date()
    const updateData = {
      status: RoomScheduleStatus.Cancelled,
      updatedAt: now,
      updatedBy: updatedBy || 'system',
      cancelledAt: now,
      ...(updatedBy ? { cancelledBy: updatedBy, cancellationSource: 'staff' as const } : {}),
      ...(typeof reason === 'string' && reason.trim() ? { cancellationReason: reason.trim() } : {})
    }
    const unset: Record<string, ''> = { ...(!updatedBy ? { cancelledBy: '', cancellationSource: '' } : {}), ...(!updateData.cancellationReason ? { cancellationReason: '' } : {}) }
    const result = await databaseService.roomSchedule.updateOne({ _id: new ObjectId(id), status: RoomScheduleStatus.Booked }, { $set: updateData, ...(Object.keys(unset).length ? { $unset: unset } : {}) })
    if (result.modifiedCount > 0) {
      await this.notifyScheduleChanged('cancelled', { ...currentEvent, ...updateData })
    }
    return result.modifiedCount
  }

  /**
   * Hàm tự động hủy các booking có trạng thái "booked" mà đã vượt quá 15 phút kể từ startTime.
   * Nó sẽ tìm các booking thoả điều kiện và cập nhật status thành "cancelled".
   */
  async autoCancelLateBookings(): Promise<void> {
    try {
      const now = new Date()
      // Tính thời gian 15 phút trước thời điểm hiện tại
      const fifteenMinutesAgo = new Date(now.getTime() - 15 * 60 * 1000)

      // Tìm các booking với status "booked" mà startTime <= fifteenMinutesAgo
      const lateBookings = await databaseService.roomSchedule
        .find({
          status: RoomScheduleStatus.Booked,
          startTime: { $lte: fifteenMinutesAgo }
        })
        .toArray()

      for (const booking of lateBookings) {
        const updatedAt = new Date()
        const result = await databaseService.roomSchedule.updateOne(
          { _id: booking._id, status: RoomScheduleStatus.Booked, startTime: { $lte: fifteenMinutesAgo } },
          { $set: { status: RoomScheduleStatus.Cancelled, updatedAt, cancelledAt: updatedAt, cancellationSource: 'system', cancellationReason: 'Late booking automatically cancelled' }, $unset: { cancelledBy: '' } }
        )
        if (!result.modifiedCount) continue
        console.log(`Booking ${booking._id} cancelled automatically.`)
        await this.notifyScheduleChanged('cancelled', {
          ...booking,
          status: RoomScheduleStatus.Cancelled,
          updatedAt,
          cancelledAt: updatedAt,
          cancellationSource: 'system' as const,
          cancellationReason: 'Late booking automatically cancelled'
        })
      }
    } catch (error) {
      console.error('Error in autoCancelLateBookings:', error)
    }
  }

  /**
   * autoFinishAllScheduleInADay
   * Finish (ho  c cancel) tất c  event c  trạng thái "booked" v  "ongoing" trong ng y
   */
  async autoFinishAllScheduleInADay(): Promise<void> {
    try {
      const now = new Date()
      // Tính điểm kết thúc của ngày hôm đó (ngày mai lúc 00:00)
      const endOfDay = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1)

      // Lấy danh sách các lịch phòng cần cập nhật trạng thái
      const schedulesToFinish = await databaseService.roomSchedule
        .find({
          startTime: { $lt: endOfDay },
          status: {
            $in: [
              RoomScheduleStatus.Booked,
              RoomScheduleStatus.InUse,
              RoomScheduleStatus.Locked,
              RoomScheduleStatus.Maintenance
            ]
          }
        })
        .toArray()

      // Cập nhật tất cả các event có startTime nhỏ hơn endOfDay và status là một trong các trạng thái cần tổng kết
      const result = await databaseService.roomSchedule.updateMany(
        {
          roomType: { $ne: RoomType.BoardGame },
          startTime: { $lt: endOfDay },
          status: {
            $in: [
              RoomScheduleStatus.Booked,
              RoomScheduleStatus.InUse,
              RoomScheduleStatus.Locked,
              RoomScheduleStatus.Maintenance
            ]
          }
        },
        { $set: { status: RoomScheduleStatus.Finished, updatedAt: new Date() } }
      )

      const updatedAt = new Date()
      for (const schedule of schedulesToFinish) {
        if (schedule.roomType === RoomType.BoardGame) {
          try {
            const release = await acquireBoardGate(String(schedule._id))
            try {
              if (await hasBoardPending(schedule._id) || await hasPendingFnbOrderForSchedule(schedule._id)) continue
              const closed = await release.write(() => databaseService.roomSchedule.updateOne(
                { _id: schedule._id, status: schedule.status, startTime: schedule.startTime, roomId: schedule.roomId },
                [{ $set: { status: RoomScheduleStatus.Finished, updatedAt,
                  boardAccessRevision: { $add: [{ $ifNull: ['$boardAccessRevision', 0] }, 1] },
                  boardPinRevision: { $add: [{ $ifNull: ['$boardPinRevision', 0] }, 1] } } }]
              ))
              if (!closed.modifiedCount) continue
              result.modifiedCount++
            } finally {
              await release()
            }
          } catch (error) {
            console.error('Could not auto-close Board Game schedule', schedule._id, error)
            continue
          }
        }
        await this.clearRoomCache(schedule.roomId.toString())
        await this.notifyScheduleChanged('finished', {
          ...schedule,
          status: RoomScheduleStatus.Finished,
          updatedAt
        })
      }

      console.log(`${result.modifiedCount} events finished automatically.`)
    } catch (error) {
      console.error('Error in autoFinishAllScheduleInADay:', error)
    }
  }

  /**
   * Tạo room schedules từ client bookings
   * @param bookingId - ID của booking cần chuyển đổi
   * @returns mảng các ObjectID của room schedules đã tạo
   */
  async createSchedulesFromBooking(bookingId: string) {
    validateObjectId(bookingId)
    return withGameCapacityLock(databaseService.roomDeviceAuthorizationStore, () => this.createSchedulesFromBookingLocked(bookingId))
  }

  private async createSchedulesFromBookingLocked(bookingId: string) {
    try {
      // Tìm booking với ID đã cho, sử dụng ObjectId
      const booking = await databaseService.bookings.findOne({ _id: new ObjectId(bookingId) })

      if (!booking) {
        throw new ErrorWithStatus({
          message: 'Booking not found',
          status: HTTP_STATUS_CODE.NOT_FOUND
        })
      }

      if (booking.status !== 'pending') {
        throw new ErrorWithStatus({
          message: 'Only pending bookings can be converted',
          status: HTTP_STATUS_CODE.BAD_REQUEST
        })
      }

      // Tìm room phù hợp với room_type
      const roomType = this.mapClientRoomTypeToEnum(booking.room_type)
      const room = await databaseService.rooms.findOne(this.physicalRoomQueryByEnum(roomType))

      if (!room) {
        throw new ErrorWithStatus({
          message: `No available room found for type: ${booking.room_type}`,
          status: HTTP_STATUS_CODE.NOT_FOUND
        })
      }

      // Mảng chứa ID của các room schedules đã tạo
      const createdScheduleIds: ObjectId[] = []

      const timeZone = 'Asia/Ho_Chi_Minh'

      // Check all slots before inserting any, under the shared creator lock.
      const intervals = booking.time_slots.map((slot) => this.parseTimeSlotWithOvernight(booking.booking_date, slot, timeZone))
      for (let i = 0; i < intervals.length; i++) {
        const { startTime, endTime } = intervals[i]
        await this.ensureNoOverlap(room._id, startTime, endTime)
        if (intervals.slice(0, i).some((other) => other.startTime < endTime && startTime < other.endTime)) {
          throw new ErrorWithStatus({ message: 'Booking time slots overlap.', status: HTTP_STATUS_CODE.CONFLICT })
        }
      }

      // Tạo room schedules cho từng time slot (hỗ trợ qua đêm, vd: 23:00-01:00)
      for (const timeSlot of booking.time_slots) {
        const { startTime, endTime } = this.parseTimeSlotWithOvernight(booking.booking_date, timeSlot, timeZone)
        const dateOfUse = getDateOfUseFromDate(startTime)

        // Sinh bookingCode cho booking từ web customer
        const bookingCode = await generateUniqueBookingCode(async (code) => {
          const existingSchedule = await databaseService.roomSchedule.findOne(
            buildBookingCodeDuplicateFilter(dateOfUse, code)
          )
          return !!existingSchedule
        })

        // Tạo đối tượng RoomSchedule mới đánh dấu là từ khách hàng
        const newSchedule = new RoomSchedule(
          room._id.toString(),
          startTime,
          RoomScheduleStatus.Booked,
          endTime,
          'web_customer', // createdBy - đánh dấu người tạo là khách web
          'web_customer', // updatedBy
          `Booking by ${booking.customer_name} (${booking.customer_phone})`, // note
          BookingSource.Customer, // đánh dấu nguồn đặt phòng là từ khách hàng
          bookingCode,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          dateOfUse
        )

        // Chốt roomType riêng cho schedule theo size khách đặt
        newSchedule.roomType = roomType
        const peopleCount = parsePeopleCount(booking.peopleCount)
        if (peopleCount !== undefined) newSchedule.peopleCount = peopleCount
        if (roomType === RoomType.BoardGame) newSchedule.activityType = 'board-game'

        // Lưu trực tiếp vào database không qua hàm createSchedule
        await assertGameCapacity(newSchedule, databaseService.roomDeviceAuthorizationStore, databaseService.roomSchedule)
        const result = await databaseService.roomSchedule.insertOne(newSchedule)
        newSchedule._id = result.insertedId
        createdScheduleIds.push(result.insertedId)

        // Tự động tạo FNB order trống cho mỗi room schedule từ booking
        try {
          await fnbOrderService.upsertFnbOrder(result.insertedId.toString(), { lines: [] }, 'web_customer', 'set')
          console.log(`Đã tạo FNB order tự động cho booking schedule: ${result.insertedId}`)
        } catch (fnbOrderError) {
          console.error('Lỗi khi tạo FNB order tự động:', fnbOrderError)
          // Không fail toàn bộ request nếu chỉ lỗi tạo FNB order
        }

        await this.notifyScheduleChanged(
          'created',
          newSchedule,
          room.roomId != null ? String(room.roomId) : undefined
        )
      }

      // Cập nhật trạng thái booking
      await databaseService.bookings.updateOne(
        { _id: new ObjectId(bookingId) },
        {
          $set: {
            status: 'confirmed',
            room_schedules: createdScheduleIds.map((id) => id.toString())
          }
        }
      )

      return createdScheduleIds
    } catch (error) {
      console.error('Error creating schedules from booking:', error)
      throw error
    }
  }

  /**
   * Chuyển đổi room_type của client sang RoomType enum
   */
  private mapClientRoomTypeToEnum(clientRoomType: string): RoomType {
    switch (clientRoomType.toLowerCase()) {
      case 'small':
        return RoomType.Small
      case 'medium':
        return RoomType.Medium
      case 'large':
        return RoomType.Large
      case 'dorm':
        return RoomType.Dorm
      case 'board_game':
        return RoomType.BoardGame
      default:
        throw new ErrorWithStatus({
          message: `Invalid room type: ${clientRoomType}`,
          status: HTTP_STATUS_CODE.BAD_REQUEST
        })
    }
  }

  /**
   * Tự động chuyển đổi booking mới thành room schedules
   * @param booking - Thông tin booking từ client
   * @returns mảng các ObjectId của room schedules đã tạo
   */
  async autoCreateSchedulesFromNewBooking(booking: ClientBooking) {
    return withGameCapacityLock(databaseService.roomDeviceAuthorizationStore, () => this.autoCreateSchedulesFromNewBookingLocked(booking))
  }

  private async autoCreateSchedulesFromNewBookingLocked(booking: ClientBooking) {
    try {
      // Kiểm tra booking phải có status là "pending"
      if (booking.status !== 'pending') {
        throw new ErrorWithStatus({
          message: 'Only pending bookings can be converted',
          status: HTTP_STATUS_CODE.BAD_REQUEST
        })
      }

      // Tìm room phù hợp với room_type
      const roomType = this.mapClientRoomTypeToEnum(booking.room_type)
      const room = await databaseService.rooms.findOne(this.physicalRoomQueryByEnum(roomType))

      if (!room) {
        throw new ErrorWithStatus({
          message: `No available room found for type: ${booking.room_type}`,
          status: HTTP_STATUS_CODE.NOT_FOUND
        })
      }

      // Mảng chứa ID của các room schedules đã tạo
      const createdScheduleIds: ObjectId[] = []

      const timeZone = 'Asia/Ho_Chi_Minh'

      // Tạo room schedules cho từng time slot (hỗ trợ qua đêm, vd: 23:00-01:00)
      for (const timeSlot of booking.time_slots) {
        const { startTime, endTime } = this.parseTimeSlotWithOvernight(booking.booking_date, timeSlot, timeZone)

        // Kiểm tra xem time slot đã được đặt chưa
        const existingSchedule = await databaseService.roomSchedule.findOne({
          roomId: room._id,
          status: { $nin: [RoomScheduleStatus.Cancelled, RoomScheduleStatus.Finished] },
          $or: [
            {
              startTime: { $lt: endTime },
              endTime: { $gt: startTime }
            },
            {
              endTime: null,
              startTime: { $lt: endTime }
            }
          ]
        })

        if (existingSchedule) {
          throw new ErrorWithStatus({
            message: `Time slot ${timeSlot} is already booked for this room`,
            status: HTTP_STATUS_CODE.CONFLICT
          })
        }

        const dateOfUse = getDateOfUseFromDate(startTime)

        // Sinh bookingCode cho auto booking từ web customer
        const bookingCode = await generateUniqueBookingCode(async (code) => {
          const existingSchedule = await databaseService.roomSchedule.findOne(
            buildBookingCodeDuplicateFilter(dateOfUse, code)
          )
          return !!existingSchedule
        })

        // Tạo đối tượng RoomSchedule mới đánh dấu là từ khách hàng
        const newSchedule = new RoomSchedule(
          room._id.toString(),
          startTime,
          RoomScheduleStatus.Booked,
          endTime,
          'web_customer', // createdBy - đánh dấu người tạo là khách web
          'web_customer', // updatedBy
          `Booking by ${booking.customer_name} (${booking.customer_phone})`, // note
          BookingSource.Customer, // đánh dấu nguồn đặt phòng là từ khách hàng
          bookingCode,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          dateOfUse
        )

        // Chốt roomType riêng cho schedule theo size khách đặt
        newSchedule.roomType = roomType
        const peopleCount = parsePeopleCount(booking.peopleCount)
        if (peopleCount !== undefined) newSchedule.peopleCount = peopleCount
        if (roomType === RoomType.BoardGame) newSchedule.activityType = 'board-game'

        // Lưu trực tiếp vào database không qua hàm createSchedule
        await assertGameCapacity(newSchedule, databaseService.roomDeviceAuthorizationStore, databaseService.roomSchedule)
        const result = await databaseService.roomSchedule.insertOne(newSchedule)
        newSchedule._id = result.insertedId
        createdScheduleIds.push(result.insertedId)

        // Tự động tạo FNB order trống cho mỗi room schedule từ auto booking
        try {
          await fnbOrderService.upsertFnbOrder(result.insertedId.toString(), { lines: [] }, 'web_customer', 'set')
          console.log(`Đã tạo FNB order tự động cho auto booking schedule: ${result.insertedId}`)
        } catch (fnbOrderError) {
          console.error('Lỗi khi tạo FNB order tự động:', fnbOrderError)
          // Không fail toàn bộ request nếu chỉ lỗi tạo FNB order
        }

        await this.notifyScheduleChanged(
          'created',
          newSchedule,
          room.roomId != null ? String(room.roomId) : undefined
        )
      }

      // Cập nhật trạng thái booking thành confirmed ngay
      if (booking._id) {
        await databaseService.bookings.updateOne(
          { _id: typeof booking._id === 'string' ? new ObjectId(booking._id) : booking._id },
          {
            $set: {
              status: 'confirmed',
              room_schedules: createdScheduleIds.map((id) => id.toString())
            }
          }
        )
      }

      return createdScheduleIds
    } catch (error) {
      console.error('Error auto-creating schedules from new booking:', error)
      throw error
    }
  }

  async hidePhotoDisplayByRoom(roomIndex: string) {
    const room = await databaseService.rooms.findOne({ roomId: Number(roomIndex) })
    if (!room) throw new ErrorWithStatus({ message: 'Room not found', status: HTTP_STATUS_CODE.NOT_FOUND })
    const schedule = await databaseService.roomSchedule.findOne({ roomId: room._id, status: { $in: [RoomScheduleStatus.Booked, RoomScheduleStatus.InUse] }, $or: [{ photos: { $exists: true, $ne: [] } }, { 'eventMedia.photoIds.0': { $exists: true } }], photoDisplayState: { $ne: 'deleted' } }, { sort: { startTime: -1 } })
    if (!schedule?._id) return { hidden: false, reason: 'no_active_photo_schedule' }
    await this.setPhotoDisplayState(schedule._id.toString(), 'hidden')
    return { hidden: true, scheduleId: schedule._id.toString() }
  }

  async getPhotoDisplayState(id: string) {
    const schedule = await databaseService.roomSchedule.findOne({ _id: new ObjectId(id) })
    if (!schedule) throw new ErrorWithStatus({ message: 'Schedule not found', status: HTTP_STATUS_CODE.NOT_FOUND })
    return { scheduleId: id, roomId: schedule.roomId.toString(), state: schedule.photoDisplayState ?? 'hidden', photos: schedule.photos ?? [] }
  }

  async setPhotoDisplayState(id: string, state: 'hidden' | 'showing', actorId?: string) {
    const schedule = await databaseService.roomSchedule.findOne({ _id: new ObjectId(id) })
    if (!schedule) throw new ErrorWithStatus({ message: 'Schedule not found', status: HTTP_STATUS_CODE.NOT_FOUND })
    if (schedule.photoDisplayState === 'deleted') throw new ErrorWithStatus({ message: 'Schedule photos have been deleted', status: HTTP_STATUS_CODE.GONE })
    const result = await databaseService.roomSchedule.updateOne({ _id: new ObjectId(id) }, { $set: { photoDisplayState: state, photoDisplayUpdatedAt: new Date(), ...(actorId ? { photoDisplayUpdatedBy: actorId } : {}) } })
    const room = await databaseService.rooms.findOne({ _id: schedule.roomId })
    const roomId = room?.roomId != null ? String(room.roomId) : schedule.roomId.toString()
    roomEventEmitter.emit(state === 'showing' ? 'photo_display_started' : 'photo_display_hidden', { roomId, scheduleId: id, state, photos: state === 'showing' ? schedule.photos ?? [] : [] })
    return result.modifiedCount > 0
  }

  async uploadSchedulePhoto(id: string, fileBuffer: Buffer, actorId?: string) {
    const schedule = await databaseService.roomSchedule.findOne({ _id: new ObjectId(id) })
    if (!schedule) throw new ErrorWithStatus({ message: 'Schedule not found', status: HTTP_STATUS_CODE.NOT_FOUND })
    if (schedule.photoDisplayState === 'deleted') throw new ErrorWithStatus({ message: 'Schedule photos have been deleted', status: HTTP_STATUS_CODE.GONE })
    const uploaded = await uploadImageToCloudinary(fileBuffer, `room-schedules/${id}/photos`) as { url?: string; publicId?: string }
    if (!uploaded.url || !uploaded.publicId) throw new ErrorWithStatus({ message: 'Image upload failed', status: HTTP_STATUS_CODE.INTERNAL_SERVER_ERROR })
    const photo = { id: uploaded.publicId, url: uploaded.url, publicId: uploaded.publicId, position: (schedule.photos ?? []).length }
    await databaseService.roomSchedule.updateOne({ _id: new ObjectId(id) }, { $set: { photos: [...(schedule.photos ?? []), photo], photoDisplayState: schedule.photoDisplayState ?? 'hidden', photoDisplayUpdatedAt: new Date(), ...(actorId ? { photoDisplayUpdatedBy: actorId } : {}) } })
    return photo
  }

  async deleteSchedulePhotos(id: string) {
    const schedule = await databaseService.roomSchedule.findOne({ _id: new ObjectId(id) })
    if (!schedule) return false
    // Revoke access first. If physical deletion fails, the endpoint can be retried.
    await databaseService.roomSchedule.updateOne({ _id: new ObjectId(id) }, { $set: { photoDisplayState: 'deleted', photoDisplayUpdatedAt: new Date(), ...(schedule.eventMedia ? { 'eventMedia.photoIds': [] } : {}) } })
    await databaseService.eventMedia.deleteOne({ _id: new ObjectId(id) })
    await Promise.all((schedule.photos ?? []).map((photo) => deleteImageFromCloudinary(photo.publicId)))
    await databaseService.roomSchedule.updateOne({ _id: new ObjectId(id) }, { $set: { photos: [] } })
    const room = await databaseService.rooms.findOne({ _id: schedule.roomId })
    const roomId = room?.roomId != null ? String(room.roomId) : schedule.roomId.toString()
    roomEventEmitter.emit('photo_display_deleted', { roomId, scheduleId: id, state: 'deleted', photos: [] })
    return true
  }

  /** Khớp field roomType trên physical room không phân biệt hoa thường (vd. dorm vs Dorm) */
  private physicalRoomQueryByEnum(roomType: RoomType) {
    return {
      roomType: { $regex: new RegExp(`^${roomType}$`, 'i') },
      status: { $ne: RoomStatus.Maintenance }
    }
  }

  private async notifyScheduleChanged(
    action: ScheduleChangeAction,
    schedule: RoomSchedule,
    roomIndex?: string
  ) {
    const resolvedRoomIndex = roomIndex ?? (await resolveRoomIndex(schedule.roomId))
    emitScheduleChanged(action, schedule, resolvedRoomIndex)
  }
}

export const roomScheduleService = new RoomScheduleService()
