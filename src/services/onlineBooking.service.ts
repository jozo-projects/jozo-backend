import { ObjectId } from 'mongodb'
import { parsePeopleCount } from '~/utils/peopleCount'
import dayjs from 'dayjs'
import timezone from 'dayjs/plugin/timezone'
import utc from 'dayjs/plugin/utc'
import { RoomType, RoomScheduleStatus, RoomStatus } from '~/constants/enum'
import { HTTP_STATUS_CODE } from '~/constants/httpStatus'
import { ErrorWithStatus } from '~/models/Error'
import { RoomSchedule, BookingSource } from '~/models/schemas/RoomSchdedule.schema'
import { AddSongRequestBody } from '~/models/requests/Song.request'
import {
  generateUniqueBookingCode,
  buildBookingCodeDuplicateFilter,
  buildBookingCodeLookupFilter,
  getCurrentDateOfUse,
  getDateOfUseFromDate,
  normalizeBookingCode
} from '~/utils/common'
import { parseClientRoomTypeString, roomTypeFieldToEnum } from '~/utils/roomType'
import { resolveBookingActivity } from '~/utils/bookingActivity'
import { assertGameCapacity } from './gameCapacity'
import { assertOnlineGameBookingAllowed } from './onlineGameBooking.config'
import { withGameCapacityLock } from './gameCapacityLock'
import databaseService from './database.service'
import { emitBookingNotification, emitScheduleChanged } from './room.service'
import fnbOrderService from './fnbOrder.service'
import { persistEventBooking, prepareEvent } from './eventBooking'
import { createBookingOwnerProof } from './bookingOwnerProof'
import { uploadImageToCloudinary } from './cloudinary.service'

dayjs.extend(utc)
dayjs.extend(timezone)

interface OnlineBookingRequest {
  peopleCount?: number
  customerName: string
  customerPhone: string
  customerEmail?: string
  roomType: RoomType // Sử dụng RoomType để phù hợp với frontend
  startTime: string // ISO string hoặc datetime format (YYYY-MM-DD HH:mm:ss) - sẽ được parse theo timezone Việt Nam
  endTime: string // ISO string hoặc datetime format (YYYY-MM-DD HH:mm:ss) - sẽ được parse theo timezone Việt Nam
  note?: string
  activityType?: string
  photoConsent?: boolean
  photoFiles?: Express.Multer.File[]
  eventYoutubeVideoId?: string
  eventEnabled?: boolean
}

interface RoomAvailabilityResult {
  room: any
  originalRequest: RoomType
  assignedRoomType: RoomType
  upgraded: boolean
}

const DEFAULT_LARGE_ROOM_IDS = new Set([1, 6, 8, 9, 10, 12])
const DEFAULT_SMALL_ROOM_IDS = new Set([2, 3])

class OnlineBookingService {
  /**
   * Parse thời gian với timezone Việt Nam
   */
  private parseDateTimeWithTimezone(dateTimeStr: string, roomType?: RoomType): Date {
    // New Board Game bookings must preserve explicit offsets/UTC. Keep the
    // historical karaoke/Dorm parser unchanged for this scoped rollout.
    if (roomType === RoomType.BoardGame) {
      return /(?:Z|[+-]\d{2}:?\d{2})$/i.test(dateTimeStr)
        ? dayjs(dateTimeStr).toDate()
        : dayjs.tz(dateTimeStr, 'Asia/Ho_Chi_Minh').toDate()
    }
    let processedStr = dateTimeStr

    // Nếu không có timezone info, thêm timezone Việt Nam
    if (!processedStr.includes('+') && !processedStr.includes('Z') && !processedStr.includes('T')) {
      // Format: "2024-01-15 20:00:00" -> "2024-01-15T20:00:00+07:00"
      processedStr = processedStr.replace(' ', 'T') + '+07:00'
    } else if (!processedStr.includes('+') && !processedStr.includes('Z')) {
      // Format: "2024-01-15T20:00:00" -> "2024-01-15T20:00:00+07:00"
      processedStr = processedStr + '+07:00'
    }

    // Parse với dayjs để xử lý timezone đúng cách
    return dayjs.tz(processedStr, 'Asia/Ho_Chi_Minh').toDate()
  }

  /**
   * Validate thông tin booking
   */
  private validateBookingRequest(request: OnlineBookingRequest): void {
    // Validate thông tin khách hàng
    if (!request.customerName || request.customerName.trim().length < 2) {
      throw new ErrorWithStatus({
        message: 'Tên khách hàng phải có ít nhất 2 ký tự',
        status: HTTP_STATUS_CODE.BAD_REQUEST
      })
    }

    if (!request.customerPhone) {
      throw new ErrorWithStatus({
        message: 'Số điện thoại là bắt buộc',
        status: HTTP_STATUS_CODE.BAD_REQUEST
      })
    }

    // Validate SĐT format
    const phoneRegex = /^[0-9]{10,11}$/
    const cleanPhone = request.customerPhone.replace(/[\s\-\(\)]/g, '')
    if (!phoneRegex.test(cleanPhone)) {
      throw new ErrorWithStatus({
        message: 'Số điện thoại không hợp lệ',
        status: HTTP_STATUS_CODE.BAD_REQUEST
      })
    }

    // Validate email nếu có
    if (request.customerEmail) {
      const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
      if (!emailRegex.test(request.customerEmail)) {
        throw new ErrorWithStatus({
          message: 'Email không hợp lệ',
          status: HTTP_STATUS_CODE.BAD_REQUEST
        })
      }
    }

    // Validate thời gian
    let startTime: Date
    let endTime: Date

    try {
      // Parse thời gian với timezone Việt Nam
      startTime = this.parseDateTimeWithTimezone(request.startTime, request.roomType)
      endTime = this.parseDateTimeWithTimezone(request.endTime, request.roomType)

      // Kiểm tra xem có phải invalid date không
      if (isNaN(startTime.getTime()) || isNaN(endTime.getTime())) {
        throw new Error('Invalid date format')
      }
    } catch (error) {
      throw new ErrorWithStatus({
        message: 'Invalid date format. Use ISO string format or datetime format (YYYY-MM-DD HH:mm:ss)',
        status: HTTP_STATUS_CODE.BAD_REQUEST
      })
    }

    const now = new Date()

    // Không cho đặt quá khứ (ít nhất 30 phút trước)
    const minAdvanceTime = 30 * 60 * 1000 // 30 phút
    if (startTime < new Date(now.getTime() + minAdvanceTime)) {
      throw new ErrorWithStatus({
        message: 'Không thể đặt phòng trong vòng 30 phút tới',
        status: HTTP_STATUS_CODE.BAD_REQUEST
      })
    }

    // Không cho đặt quá xa (tối đa 30 ngày)
    const maxAdvanceTime = 30 * 24 * 60 * 60 * 1000 // 30 ngày
    if (startTime > new Date(now.getTime() + maxAdvanceTime)) {
      throw new ErrorWithStatus({
        message: 'Chỉ có thể đặt phòng trước tối đa 30 ngày',
        status: HTTP_STATUS_CODE.BAD_REQUEST
      })
    }

    // Thời gian kết thúc phải sau thời gian bắt đầu
    if (endTime <= startTime) {
      throw new ErrorWithStatus({
        message: 'Thời gian kết thúc phải sau thời gian bắt đầu',
        status: HTTP_STATUS_CODE.BAD_REQUEST
      })
    }

    // Thời gian đặt phòng tối thiểu 30 phút, tối đa 8 giờ
    const duration = endTime.getTime() - startTime.getTime()
    const minDuration = 30 * 60 * 1000 // 30 phút
    const maxDuration = 8 * 60 * 60 * 1000 // 8 giờ

    if (duration < minDuration) {
      throw new ErrorWithStatus({
        message: 'Thời gian đặt phòng tối thiểu là 30 phút',
        status: HTTP_STATUS_CODE.BAD_REQUEST
      })
    }

    if (duration > maxDuration) {
      throw new ErrorWithStatus({
        message: 'Thời gian đặt phòng tối đa là 8 giờ',
        status: HTTP_STATUS_CODE.BAD_REQUEST
      })
    }

    // Không cho đặt vào giờ nghỉ - sử dụng timezone Việt Nam
    const vietnamTime = dayjs.tz(startTime, 'Asia/Ho_Chi_Minh')
    const hour = vietnamTime.hour()
    if (hour < 9 || hour > 23) {
      throw new ErrorWithStatus({
        message: 'Chỉ có thể đặt phòng từ 10:00 đến 23:00',
        status: HTTP_STATUS_CODE.BAD_REQUEST
      })
    }
  }

  /**
   * Tìm phòng trống với hardcode logic theo roomId.
   * Phòng lớn mặc định: 1, 6, 8, 9, 10, 12.
   */
  private async findAvailableRoomWithHardcode(
    requestedSize: RoomType,
    startTime: Date,
    endTime: Date
  ): Promise<RoomAvailabilityResult | null> {
    console.log(`🔍 Tìm phòng ${requestedSize} với hardcode logic...`)

    // Lấy phòng không đang bảo trì và sắp xếp theo roomId
    const allRooms = await databaseService.rooms
      .find({ status: { $ne: RoomStatus.Maintenance } })
      .sort({ roomId: 1 })
      .toArray()
    console.log(`📋 Tìm thấy ${allRooms.length} phòng có thể book (đã loại maintenance)`)

    // Karaoke box: hardcode theo roomId. Dorm: chỉ các phòng có roomType dorm trên DB.
    const dormRooms = allRooms.filter((r) => roomTypeFieldToEnum(r.roomType) === RoomType.Dorm)
    const karaokeRooms = allRooms.filter((r) => ![RoomType.Dorm, RoomType.BoardGame].includes(roomTypeFieldToEnum(r.roomType) as RoomType))
    const roomMapping: Record<RoomType, typeof allRooms> = {
      [RoomType.Small]: karaokeRooms.filter((r) => DEFAULT_SMALL_ROOM_IDS.has(r.roomId)),
      [RoomType.Medium]: karaokeRooms.filter(
        (r) => !DEFAULT_SMALL_ROOM_IDS.has(r.roomId) && !DEFAULT_LARGE_ROOM_IDS.has(r.roomId)
      ),
      [RoomType.Large]: karaokeRooms.filter((r) => DEFAULT_LARGE_ROOM_IDS.has(r.roomId)),
      [RoomType.Dorm]: dormRooms,
      [RoomType.BoardGame]: allRooms.filter((r) => roomTypeFieldToEnum(r.roomType) === RoomType.BoardGame)
    }

    // 1. Tìm phòng có size đúng yêu cầu
    const targetRooms = roomMapping[requestedSize]
    console.log(
      `🎯 Phòng ${requestedSize}: ${targetRooms.length} phòng (${targetRooms.map((r) => r.roomName).join(', ')})`
    )

    for (const room of targetRooms) {
      const isAvailable = await this.checkRoomAvailability(room._id, startTime, endTime)
      if (isAvailable) {
        console.log(`✅ Tìm thấy phòng trống: ${room.roomName}`)
        return {
          room,
          originalRequest: requestedSize,
          assignedRoomType: requestedSize,
          upgraded: false
        }
      }
    }

    // 2. Nếu không có phòng size đúng, tìm upgrade
    console.log(`❌ Không có phòng ${requestedSize} trống, tìm upgrade...`)

    const upgradeMap: Record<RoomType, RoomType[]> = {
      [RoomType.Small]: [RoomType.Medium, RoomType.Large],
      [RoomType.Medium]: [RoomType.Large],
      [RoomType.Large]: [],
      [RoomType.Dorm]: [],
      [RoomType.BoardGame]: []
    }

    const upgradeOptions = upgradeMap[requestedSize]

    for (const upgradeSize of upgradeOptions) {
      const upgradeRooms = roomMapping[upgradeSize]
      console.log(`🔄 Thử upgrade lên ${upgradeSize}: ${upgradeRooms.length} phòng`)

      for (const room of upgradeRooms) {
        const isAvailable = await this.checkRoomAvailability(room._id, startTime, endTime)
        if (isAvailable) {
          console.log(`✅ Tìm thấy phòng upgrade: ${room.roomName} (${upgradeSize})`)
          return {
            room,
            originalRequest: requestedSize,
            assignedRoomType: upgradeSize,
            upgraded: true
          }
        }
      }
    }

    console.log(`❌ Không tìm thấy phòng nào trống`)
    return null
  }

  /**
   * Kiểm tra phòng có trống không
   */
  private async checkRoomAvailability(roomId: ObjectId, startTime: Date, endTime: Date): Promise<boolean> {
    const room = await databaseService.rooms.findOne({ _id: roomId })
    if (!room || room.status === RoomStatus.Maintenance) {
      return false
    }

    const existingSchedule = await databaseService.roomSchedule.findOne({
      roomId: roomId,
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

    return !existingSchedule
  }

  /**
   * Tạo booking online với Virtual Room system
   */
  async checkAvailability(roomType: string, start: string, end: string) {
    let normalizedRoomType: RoomType
    let startTime: Date
    let endTime: Date
    try {
      normalizedRoomType = parseClientRoomTypeString(roomType)
      startTime = this.parseDateTimeWithTimezone(start, normalizedRoomType)
      endTime = this.parseDateTimeWithTimezone(end, normalizedRoomType)
      if (!Number.isFinite(startTime.getTime()) || !Number.isFinite(endTime.getTime()) || endTime <= startTime) throw new Error('Invalid interval')
    } catch {
      throw new ErrorWithStatus({ message: 'Loại phòng hoặc thời gian không hợp lệ', status: HTTP_STATUS_CODE.BAD_REQUEST })
    }
    const result = await this.findAvailableRoomWithHardcode(normalizedRoomType, startTime, endTime)
    // Advisory physical-room availability only; creation rechecks inside the lock.
    return { success: true, roomType: normalizedRoomType, available: !!result, assignedRoomType: result?.assignedRoomType ?? null, upgraded: result?.upgraded ?? false }
  }

  async createOnlineBooking(request: OnlineBookingRequest): Promise<any> {
    if (typeof request.customerName !== 'string' || typeof request.customerPhone !== 'string') {
      throw new ErrorWithStatus({ message: 'Tên hoặc số điện thoại không hợp lệ', status: HTTP_STATUS_CODE.BAD_REQUEST })
    }
    if (request.note != null && typeof request.note !== 'string') {
      throw new ErrorWithStatus({ message: 'Ghi chú không hợp lệ', status: HTTP_STATUS_CODE.BAD_REQUEST })
    }
    return withGameCapacityLock(databaseService.roomDeviceAuthorizationStore, () => this.createOnlineBookingLocked(request))
  }

  private async createOnlineBookingLocked(request: OnlineBookingRequest): Promise<any> {
    request = { ...request, peopleCount: parsePeopleCount(request.peopleCount) }
    try {
      const event = request.eventEnabled ? prepareEvent(request.eventYoutubeVideoId, !!request.photoConsent, request.photoFiles ?? []) : { photos: [], youtubeVideoId: null }
      let normalizedRoomType: RoomType
      try {
        normalizedRoomType = parseClientRoomTypeString(String(request.roomType))
      } catch {
        throw new ErrorWithStatus({
          message: 'Loại phòng không hợp lệ. Chấp nhận: Small, Medium, Large, Dorm, board_game (hoặc dạng API: small, medium, large, dorm)',
          status: HTTP_STATUS_CODE.BAD_REQUEST
        })
      }

      const requestWithType: OnlineBookingRequest = { ...request, roomType: normalizedRoomType }

      let activityType
      try {
        activityType = resolveBookingActivity(String(normalizedRoomType), request.activityType, request.note)
      } catch {
        throw new ErrorWithStatus({ message: 'Dịch vụ không hợp lệ', status: HTTP_STATUS_CODE.BAD_REQUEST })
      }


      await assertOnlineGameBookingAllowed(databaseService.roomDeviceAuthorizationStore, activityType)

      // Validate request
      this.validateBookingRequest(requestWithType)

      // Parse dates từ request với timezone Việt Nam
      const startTime = this.parseDateTimeWithTimezone(requestWithType.startTime, normalizedRoomType)
      const endTime = this.parseDateTimeWithTimezone(requestWithType.endTime, normalizedRoomType)

      // Tìm phòng trống với hardcode logic
      const roomResult = await this.findAvailableRoomWithHardcode(normalizedRoomType, startTime, endTime)

      if (!roomResult) {
        throw new ErrorWithStatus({
          message: `Xin lỗi, không còn box ${normalizedRoomType} trống trong khung giờ này`,
          status: HTTP_STATUS_CODE.CONFLICT
        })
      }

      // Tạo booking note đơn giản + gộp ghi chú khách (nếu có)
      const autoNote = `Booking by ${requestWithType.customerName} (${requestWithType.customerPhone})${roomResult.upgraded ? ` - UPGRADE to ${roomResult.assignedRoomType}` : ''}`
      const customerNoteTrimmed = requestWithType.note?.trim()
      const mergedNote = customerNoteTrimmed ? `${autoNote} | ${customerNoteTrimmed}` : autoNote

      // Sinh mã booking 4 chữ số và dateOfUse
      const dateOfUse = getDateOfUseFromDate(startTime)
      const bookingCode = await generateUniqueBookingCode(async (code) => {
        const existingSchedule = await databaseService.roomSchedule.findOne(
          buildBookingCodeDuplicateFilter(dateOfUse, code)
        )
        return !!existingSchedule
      })

      // Tạo RoomSchedule (sử dụng constructor ngắn gọn, set thêm field sau)
      const newSchedule = new RoomSchedule(
        roomResult.room._id.toString(),
        startTime,
        RoomScheduleStatus.Booked,
        endTime,
        'online_customer',
        'online_customer',
        mergedNote,
        BookingSource.Customer,
        bookingCode, // Mã 4 chữ số
        requestWithType.customerName,
        requestWithType.customerPhone,
        requestWithType.customerEmail,
        normalizedRoomType,
        roomResult.assignedRoomType,
        roomResult.upgraded,
        undefined, // virtualRoomInfo
        undefined, // adminNotes
        [], // queueSongs - luôn khởi tạo là mảng rỗng
        dateOfUse // Ngày sử dụng
      )

      // Gán thêm thông tin cho booking online
      newSchedule.customerName = requestWithType.customerName
      newSchedule.customerPhone = requestWithType.customerPhone
      newSchedule.customerEmail = requestWithType.customerEmail
      if (requestWithType.peopleCount !== undefined) newSchedule.peopleCount = requestWithType.peopleCount
      // Chốt roomType theo size khách đặt — không đổi khi staff chuyển phòng vật lý sau này
      newSchedule.roomType = normalizedRoomType
      newSchedule.activityType = activityType
      newSchedule.originalRoomType = normalizedRoomType
      newSchedule.actualRoomType = roomResult.assignedRoomType
      newSchedule.upgraded = roomResult.upgraded
      newSchedule.queueSongs = []
      newSchedule.dateOfUse = dateOfUse

      // Recheck against all active staff and customer schedules immediately before saving.
      await assertGameCapacity(newSchedule, databaseService.roomDeviceAuthorizationStore, databaseService.roomSchedule)
      const scheduleId = new ObjectId()
      newSchedule._id = scheduleId
      const hasEvent = event.photos.length > 0 || event.youtubeVideoId !== null
      if (hasEvent) {
        newSchedule.eventMedia = { youtubeVideoId: event.youtubeVideoId, photoIds: event.photos.map((p) => p.id) }
        if (event.photos.length) newSchedule.photoDisplayState = 'showing'
      }
      // Keep the digest isolated from schedule/lookup/socket reads. Ordinary bookings
      // must not depend on the optional owner-credential store being available.
      let ownerToken: string | undefined
      try {
        const ownerProof = createBookingOwnerProof(scheduleId.toString())
        const credential = await databaseService.bookingOwnerCredentials.insertOne({ _id: scheduleId, digest: ownerProof.digest, createdAt: new Date() })
        if (!credential.acknowledged) throw new Error('Owner credential write was not acknowledged')
        ownerToken = ownerProof.token
      } catch (error) {
        if (request.eventEnabled) throw new Error('Owner credential unavailable')
        // Do not log the error: database errors may contain credential material.
        console.error('Booking owner credential unavailable; continuing without owner proof')
      }
      let result!: { insertedId: ObjectId }
      try {
        result = event.photos.length
          ? await persistEventBooking(databaseService.roomSchedule, databaseService.eventMedia, newSchedule, event.photos)
          : await databaseService.roomSchedule.insertOne(newSchedule)
      } catch (error) {
        // If acknowledgement is ambiguous, retain the digest unless absence is certain.
        const saved = await databaseService.roomSchedule.findOne({ _id: scheduleId })
        if (!saved && ownerToken) await databaseService.bookingOwnerCredentials.deleteOne({ _id: scheduleId })
        else if (saved) result = { insertedId: scheduleId }
        if (!saved) throw error
      }

      if (!request.eventEnabled && request.photoConsent && request.photoFiles?.length) {
        try {
          const uploadedPhotos = await Promise.all(request.photoFiles.map(async (file, position) => {
            const uploaded = await uploadImageToCloudinary(file.buffer, `room-schedules/${result.insertedId.toString()}/photos`) as { url?: string; publicId?: string }
            if (!uploaded.url || !uploaded.publicId) throw new Error('Photo upload failed')
            return { id: uploaded.publicId, url: uploaded.url, publicId: uploaded.publicId, position }
          }))
          await databaseService.roomSchedule.updateOne({ _id: result.insertedId }, { $set: { photos: uploadedPhotos, photoDisplayState: 'hidden' } })
          newSchedule.photos = uploadedPhotos
          newSchedule.photoDisplayState = 'hidden'
        } catch (error) { console.error('Legacy booking photo upload failed:', error) }
      }

      // Tự động tạo FNB order trống cho booking online
      try {
        await fnbOrderService.upsertFnbOrder(result.insertedId.toString(), { lines: [] }, 'online_customer', 'set')
      } catch (fnbOrderError) {
        console.error('Lỗi khi tạo FNB order tự động:', fnbOrderError)
      }

      // Emit notification
      const bookingNotification = {
        action: 'booked',
        bookingId: result.insertedId.toString(),
        bookingCode: bookingCode, // Mã 4 chữ số
        dateOfUse: dateOfUse, // Ngày sử dụng
        roomId: roomResult.room._id.toString(),
        roomName: roomResult.room.roomName,
        customerName: requestWithType.customerName,
        customerPhone: requestWithType.customerPhone,
        customerEmail: requestWithType.customerEmail,
        peopleCount: requestWithType.peopleCount,
        startTime: startTime.toISOString(),
        endTime: endTime.toISOString(),
        note: mergedNote,
        source: 'online_booking',
        createdAt: new Date().toISOString(),
        upgraded: roomResult.upgraded,
        originalRequest: roomResult.originalRequest,
        assignedRoomType: roomResult.assignedRoomType,
        queueSongs: []
      }

      try { emitBookingNotification(roomResult.room._id.toString(), bookingNotification) } catch (error) { console.error('Booking notification failed:', error) }

      newSchedule._id = result.insertedId
      try { emitScheduleChanged(
        'created',
        newSchedule,
        roomResult.room.roomId != null ? String(roomResult.room.roomId) : undefined
      ) } catch (error) { console.error('Schedule notification failed:', error) }

      return {
        success: true,
        ...(ownerToken ? { bookingOwnerProof: ownerToken } : {}),
        booking: {
          _id: result.insertedId.toString(),
          bookingCode: bookingCode, // Mã 4 chữ số (0000-9999)
          dateOfUse: dateOfUse, // Ngày sử dụng (YYYY-MM-DD)
          roomName: roomResult.room.roomName,
          originalRequest: roomResult.originalRequest,
          assignedRoomType: roomResult.assignedRoomType,
          upgraded: roomResult.upgraded,
          activityType,
          startTime: startTime.toISOString(),
          endTime: endTime.toISOString(),
          note: mergedNote,
          queueSongs: []
        },
        schedule: {
          _id: result.insertedId.toString(),
          roomId: roomResult.room._id.toString(),
          roomName: roomResult.room.roomName,
          bookingCode,
          dateOfUse,
          status: RoomScheduleStatus.Booked,
          startTime: startTime.toISOString(),
          endTime: endTime.toISOString(),
          note: mergedNote,
          customerName: requestWithType.customerName,
          customerPhone: requestWithType.customerPhone,
          customerEmail: requestWithType.customerEmail,
          peopleCount: requestWithType.peopleCount,
          originalRoomType: normalizedRoomType,
          actualRoomType: roomResult.assignedRoomType,
          upgraded: roomResult.upgraded,
          roomType: normalizedRoomType,
          activityType,
          queueSongs: []
        }
      }
    } catch (error) {
      console.error('Error creating online booking:', error)

      // Nếu error đã là ErrorWithStatus thì throw lại
      if (error instanceof ErrorWithStatus) {
        throw error
      }

      // Nếu là error khác thì wrap thành ErrorWithStatus
      throw new ErrorWithStatus({
        message: error instanceof Error ? error.message : 'Error creating online booking',
        status: HTTP_STATUS_CODE.INTERNAL_SERVER_ERROR
      })
    }
  }

  /**
   * Tra cứu booking bằng số điện thoại
   */
  async lookupBookingByPhone(phone: string): Promise<any> {
    try {
      // Clean phone number
      const cleanPhone = phone.replace(/[\s\-\(\)]/g, '')

      // Tìm room schedules theo SĐT (bao gồm cả cancelled để hiển thị lịch sử)
      const schedules = await databaseService.roomSchedule
        .find({
          customerPhone: { $regex: new RegExp(cleanPhone, 'i') },
          status: { $in: [RoomScheduleStatus.Booked, RoomScheduleStatus.InUse, RoomScheduleStatus.Cancelled] }
        })
        .toArray()

      // Sắp xếp theo createdAt giảm dần (gần nhất trước) - sắp xếp thủ công để đảm bảo đúng
      schedules.sort((a, b) => {
        const dateA = new Date(a.createdAt || 0).getTime()
        const dateB = new Date(b.createdAt || 0).getTime()
        return dateB - dateA // Giảm dần (mới nhất trước)
      })

      if (schedules.length === 0) {
        return {
          success: true,
          phone: phone,
          bookings: [],
          message: 'Không tìm thấy booking nào cho số điện thoại này'
        }
      }

      // Lấy thông tin phòng cho mỗi schedule
      const bookingsWithDetails = await Promise.all(
        schedules.map(async (schedule) => {
          const room = await databaseService.rooms.findOne({
            _id: schedule.roomId
          })

          // Kiểm tra có thể chỉnh sửa/hủy không
          const now = new Date()
          const canModify = schedule.startTime > now
          const canCancel = canModify && schedule.status === RoomScheduleStatus.Booked

          return {
            _id: schedule._id?.toString(),
            bookingCode: schedule.bookingCode, // Mã 4 chữ số
            dateOfUse: schedule.dateOfUse, // Ngày sử dụng
            roomId: schedule.roomId.toString(),
            startTime: schedule.startTime.toISOString(),
            endTime: schedule.endTime?.toISOString(),
            status: schedule.status,
            createdAt: schedule.createdAt?.toISOString(),
            createdBy: schedule.createdBy,
            updatedAt: schedule.updatedAt?.toISOString(),
            updatedBy: schedule.updatedBy,
            note: schedule.note,
            peopleCount: schedule.peopleCount,
            source: schedule.source,
            customerName: schedule.customerName,
            customerPhone: schedule.customerPhone,
            customerEmail: schedule.customerEmail,
            originalRoomType: schedule.originalRoomType,
            actualRoomType: schedule.actualRoomType,
            roomType: schedule.roomType,
            activityType: schedule.activityType,
            upgraded: schedule.upgraded,
            queueSongs: schedule.queueSongs || [],
            // Thêm thông tin phòng và trạng thái cho frontend
            roomName: room?.roomName,
            canModify,
            canCancel
          }
        })
      )

      return {
        success: true,
        data: bookingsWithDetails,
        message: `Tìm thấy ${bookingsWithDetails.length} đặt phòng`
      }
    } catch (error) {
      console.error('Error looking up booking:', error)
      throw error
    }
  }

  /**
   * Hủy booking
   */
  async cancelBooking(bookingId: string, phone: string): Promise<any> {
    try {
      if (!ObjectId.isValid(bookingId)) {
        throw new ErrorWithStatus({
          message: 'Invalid booking ID',
          status: HTTP_STATUS_CODE.BAD_REQUEST
        })
      }

      // Tìm booking
      const schedule = await databaseService.roomSchedule.findOne({
        _id: new ObjectId(bookingId),
        customerPhone: { $regex: new RegExp(phone.replace(/[\s\-\(\)]/g, ''), 'i') }
      })

      if (!schedule) {
        throw new ErrorWithStatus({
          message: 'Booking not found or phone number does not match',
          status: HTTP_STATUS_CODE.NOT_FOUND
        })
      }

      // Kiểm tra có thể hủy không
      const now = new Date()
      if (schedule.startTime <= now) {
        throw new ErrorWithStatus({
          message: 'Cannot cancel past bookings',
          status: HTTP_STATUS_CODE.BAD_REQUEST
        })
      }

      if (schedule.status !== RoomScheduleStatus.Booked) {
        throw new ErrorWithStatus({
          message: 'Only booked schedules can be cancelled',
          status: HTTP_STATUS_CODE.BAD_REQUEST
        })
      }

      // Cập nhật status thành cancelled
      const updatedAt = new Date()
      const result = await databaseService.roomSchedule.updateOne(
        { _id: new ObjectId(bookingId), status: RoomScheduleStatus.Booked, startTime: { $gt: updatedAt } },
        {
          $set: {
            status: RoomScheduleStatus.Cancelled,
            updatedAt,
            updatedBy: 'customer',
            cancelledAt: updatedAt,
            cancelledBy: 'customer',
            cancellationSource: 'customer'
          },
          $unset: { cancellationReason: '' }
        }
      )
      if (!result.modifiedCount) throw new ErrorWithStatus({ message: 'Booking changed; please try again', status: HTTP_STATUS_CODE.BAD_REQUEST })

      // Emit socket notification cho admin về việc hủy booking
      const cancelNotification = {
        bookingId: bookingId,
        roomId: schedule.roomId.toString(),
        action: 'cancelled',
        customerName: schedule.customerName,
        customerPhone: schedule.customerPhone,
        startTime: schedule.startTime.toISOString(),
        endTime: schedule.endTime?.toISOString(),
        cancelledAt: updatedAt.toISOString(),
        source: 'online_booking'
      }

      emitBookingNotification(schedule.roomId.toString(), cancelNotification)

      emitScheduleChanged('cancelled', {
        ...schedule,
        status: RoomScheduleStatus.Cancelled,
        updatedAt,
        updatedBy: 'customer',
        cancelledAt: updatedAt,
        cancelledBy: 'customer',
        cancellationSource: 'customer'
      })

      return {
        success: true,
        message: 'Booking cancelled successfully',
        bookingId: bookingId
      }
    } catch (error) {
      console.error('Error cancelling booking:', error)
      throw error
    }
  }

  /**
   * Thêm bài hát vào queue songs của booking
   */
  async updateQueueSongs(bookingId: string, songData: AddSongRequestBody): Promise<any> {
    try {
      if (!ObjectId.isValid(bookingId)) {
        throw new ErrorWithStatus({
          message: 'Invalid booking ID',
          status: HTTP_STATUS_CODE.BAD_REQUEST
        })
      }

      // Validate songData
      if (!songData || typeof songData !== 'object') {
        throw new ErrorWithStatus({
          message: 'Song data is required',
          status: HTTP_STATUS_CODE.BAD_REQUEST
        })
      }

      // Validate required fields
      if (!songData.video_id || !songData.title || !songData.author) {
        throw new ErrorWithStatus({
          message: 'Song must have video_id, title, and author',
          status: HTTP_STATUS_CODE.BAD_REQUEST
        })
      }

      // Tìm booking
      const schedule = await databaseService.roomSchedule.findOne({
        _id: new ObjectId(bookingId)
      })

      if (!schedule) {
        throw new ErrorWithStatus({
          message: 'Booking not found',
          status: HTTP_STATUS_CODE.NOT_FOUND
        })
      }

      if (![RoomScheduleStatus.Booked, RoomScheduleStatus.InUse].includes(schedule.status)) {
        throw new ErrorWithStatus({
          message: 'Cannot add songs to a cancelled or finished booking',
          status: HTTP_STATUS_CODE.BAD_REQUEST
        })
      }

      const pushPayload =
        songData.position === 'top'
          ? { queueSongs: { $each: [songData], $position: 0 } }
          : { queueSongs: songData }

      await databaseService.roomSchedule.updateOne(
        { _id: new ObjectId(bookingId) },
        {
          $push: pushPayload,
          $set: {
            updatedAt: new Date(),
            updatedBy: 'customer'
          }
        }
      )

      const updatedSchedule = await databaseService.roomSchedule.findOne({
        _id: new ObjectId(bookingId)
      })

      const updatedQueueSongs = updatedSchedule?.queueSongs || []

      return {
        success: true,
        message: 'Song added to queue successfully',
        bookingId: bookingId,
        queueSongs: updatedQueueSongs
      }
    } catch (error) {
      console.error('Error updating queue songs:', error)
      throw error
    }
  }

  /**
   * Xóa bài hát khỏi queue songs của booking theo index
   */
  async removeSongFromQueue(bookingId: string, index: number): Promise<any> {
    try {
      if (!ObjectId.isValid(bookingId)) {
        throw new ErrorWithStatus({
          message: 'Invalid booking ID',
          status: HTTP_STATUS_CODE.BAD_REQUEST
        })
      }

      if (index < 0) {
        throw new ErrorWithStatus({
          message: 'Index must be a non-negative number',
          status: HTTP_STATUS_CODE.BAD_REQUEST
        })
      }

      // Tìm booking
      const schedule = await databaseService.roomSchedule.findOne({
        _id: new ObjectId(bookingId)
      })

      if (!schedule) {
        throw new ErrorWithStatus({
          message: 'Booking not found',
          status: HTTP_STATUS_CODE.NOT_FOUND
        })
      }

      // Lấy queueSongs hiện tại
      const currentQueueSongs = schedule.queueSongs || []

      // Kiểm tra index có hợp lệ không
      if (index >= currentQueueSongs.length) {
        throw new ErrorWithStatus({
          message: 'Index out of range',
          status: HTTP_STATUS_CODE.BAD_REQUEST
        })
      }

      // Lưu thông tin bài hát sẽ bị xóa
      const removedSong = currentQueueSongs[index]

      // Xóa bài hát theo index
      const updatedQueueSongs = currentQueueSongs.filter((_, i) => i !== index)

      // Cập nhật queueSongs
      await databaseService.roomSchedule.updateOne(
        { _id: new ObjectId(bookingId) },
        {
          $set: {
            queueSongs: updatedQueueSongs,
            updatedAt: new Date(),
            updatedBy: 'customer'
          }
        }
      )

      return {
        success: true,
        message: 'Song removed from queue successfully',
        bookingId: bookingId,
        removedIndex: index,
        removedSong: removedSong,
        queueSongs: updatedQueueSongs
      }
    } catch (error) {
      console.error('Error removing song from queue:', error)
      throw error
    }
  }

  /**
   * Get videos by booking code
   */
  async getVideosByBookingCode(bookingCode: string, dateOfUse?: string): Promise<AddSongRequestBody[]> {
    try {
      const normalizedCode = normalizeBookingCode(bookingCode)
      const now = new Date()
      const targetDateOfUse = dateOfUse || getCurrentDateOfUse()
      const dateLookupFilter = buildBookingCodeLookupFilter(bookingCode, targetDateOfUse)

      // Khung giờ thực tế quanh thời điểm hiện tại — không phụ thuộc chuỗi dateOfUse
      // (xử lý booking qua đêm, server UTC, lệch múi giờ)
      const lookBack = dayjs(now).subtract(6, 'hour').toDate()
      const lookAhead = dayjs(now).add(12, 'hour').toDate()

      const schedules = await databaseService.roomSchedule
        .find({
          bookingCode: normalizedCode,
          status: { $in: [RoomScheduleStatus.Booked, RoomScheduleStatus.InUse] },
          $or: [
            {
              startTime: { $gte: lookBack, $lte: lookAhead },
              $or: [{ endTime: { $gt: now } }, { endTime: null }, { endTime: { $exists: false } }]
            },
            ...dateLookupFilter.$or
          ]
        })
        .toArray()

      if (schedules.length === 0) {
        throw new ErrorWithStatus({
          message: 'Booking not found',
          status: HTTP_STATUS_CODE.NOT_FOUND
        })
      }

      const inSession = schedules.find(
        (schedule) =>
          schedule.startTime <= now && (schedule.endTime === null || schedule.endTime === undefined || schedule.endTime > now)
      )

      const schedule =
        inSession ||
        schedules.sort((a, b) => {
          const distanceA = Math.abs(a.startTime.getTime() - now.getTime())
          const distanceB = Math.abs(b.startTime.getTime() - now.getTime())
          return distanceA - distanceB
        })[0]

      return schedule.queueSongs || []
    } catch (error) {
      console.error('Error getting videos by booking code:', error)
      throw error
    }
  }
}

export const onlineBookingService = new OnlineBookingService()
