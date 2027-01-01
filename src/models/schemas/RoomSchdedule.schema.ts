import { ObjectId } from 'mongodb'
import { RoomScheduleStatus, RoomType } from '~/constants/enum'
import { AddSongRequestBody } from '~/models/requests/Song.request'
import { ScheduleGift } from '~/models/schemas/Gift.schema'

export type PhotoDisplayState = 'hidden' | 'showing' | 'deleted'

export interface SchedulePhoto {
  id: string
  url: string
  publicId: string
  position: number
}

export interface StreakGiftServedItem {
  itemId: ObjectId
  name: string
  category?: string
  quantity: number
}

export interface StreakGiftServed {
  rewardHistoryId: ObjectId
  streakCount: number
  itemCount: number
  items: StreakGiftServedItem[]
  servedBy: ObjectId
  servedAt: Date
}

/* eslint-disable no-unused-vars */
export enum BookingSource {
  Staff = 'staff',
  Customer = 'customer',
  System = 'system'
}
/* eslint-enable no-unused-vars */

type VirtualRoomInfo = {
  virtualRoomId: ObjectId
  virtualRoomName: string
  virtualSize: RoomType
  physicalSize: RoomType
  isVirtualBooking: boolean
}

type AdminNotes = {
  virtualSizeToUse: RoomType // Size admin cần chỉnh khi chuyển "in use"
  staffInstructions: string // Hướng dẫn cho staff
}

type RoomChangeLog = {
  fromRoomId: ObjectId
  toRoomId: ObjectId
  changedAt: Date
  changedBy?: string
  note?: string
}

export class RoomSchedule {
  birthdayDraft?: { userId: string; selection: import('~/utils/birthdayBenefit').BirthdaySelection } | null
  _id?: ObjectId
  roomId: ObjectId
  startTime: Date
  endTime?: Date | null
  status: RoomScheduleStatus
  createdAt: Date
  updatedAt?: Date
  createdBy?: string
  updatedBy?: string
  cancelledAt?: Date
  cancelledBy?: string
  cancellationSource?: 'staff' | 'customer' | 'system'
  cancellationReason?: string
  note?: string
  activityType?: 'nintendo-switch' | 'music-box' | 'music-box-and-nintendo-switch' | 'board-game'
  source?: BookingSource
  giftEnabled?: boolean
  photoDisplayState?: PhotoDisplayState
  photos?: SchedulePhoto[]
  eventMedia?: { youtubeVideoId: string | null; photoIds: string[] }
  photoDisplayUpdatedAt?: Date
  photoDisplayUpdatedBy?: string

  // Khuyến mãi đã chọn lúc booked — dùng lại khi mở modal thanh toán
  promotionId?: ObjectId

  // Loại phòng (size) được chốt riêng cho schedule này tại thời điểm tạo.
  // Dùng để tính tiền độc lập, không bị ảnh hưởng khi phòng vật lý đổi roomType về sau.
  roomType?: RoomType
  // Rotate guest access on lifecycle changes, not staff notes.
  boardAccessRevision?: number = 0
  // Keep the booking PIN when the guest checks in; rotate on session closure or relocation.
  boardPinRevision?: number = 0

  // 🆕 Mã booking 4 chữ số cho khách hàng (dễ nhớ, dễ tra cứu)
  bookingCode?: string // Mã 4 chữ số (0000-9999) - unique trong cùng ngày
  dateOfUse?: string // Ngày sử dụng (YYYY-MM-DD) - kết hợp với bookingCode để đảm bảo unique

  // Thông tin khách hàng cho online booking
  peopleCount?: number
  customerName?: string
  customerPhone?: string
  customerEmail?: string
  originalRoomType?: RoomType
  actualRoomType?: RoomType
  upgraded?: boolean

  // 🆕 Virtual Room Info (chỉ field cần thiết)
  virtualRoomInfo?: VirtualRoomInfo

  // 🆕 Admin Notification (chỉ field quan trọng)
  adminNotes?: AdminNotes

  // 🆕 Queue Songs cho preorder video
  queueSongs?: AddSongRequestBody[]

  // 🆕 Gift information (assigned/claimed per schedule/box)
  gift?: ScheduleGift
  
  // Streak gifts served this session
  streakGifts?: StreakGiftServed[]
  /** Confirmed quiz reward snapshot; the schedule is the bill's canonical source. */
  quizGift?: {
    attemptId: string
    confirmedBy?: string
    confirmedAt?: Date
    items: Array<{ menuItemId: string; name: string; quantity: number }>
  }


  // 🆕 Lịch sử đổi phòng
  roomChangeLogs?: RoomChangeLog[]

  constructor(
    roomId: string,
    startTime: Date,
    status: RoomScheduleStatus,
    endTime?: Date | null,
    createdBy?: string,
    updatedBy?: string,
    note?: string,
    source?: BookingSource,
    bookingCode?: string,
    customerName?: string,
    customerPhone?: string,
    customerEmail?: string,
    originalRoomType?: RoomType,
    actualRoomType?: RoomType,
    upgraded?: boolean,
    virtualRoomInfo?: VirtualRoomInfo,
    adminNotes?: AdminNotes,
    queueSongs?: AddSongRequestBody[],
    dateOfUse?: string,
    gift?: ScheduleGift,
    giftEnabled?: boolean
  ) {
    this.roomId = new ObjectId(roomId)
    this.startTime = startTime
    this.endTime = endTime !== undefined ? endTime : null
    this.status = status
    this.createdAt = new Date()
    this.createdBy = createdBy || 'system'
    this.updatedAt = new Date()
    this.updatedBy = updatedBy || 'system'
    this.note = note
    this.source = source || BookingSource.Staff

    // Mã booking 4 chữ số
    this.bookingCode = bookingCode
    this.dateOfUse = dateOfUse

    // Thông tin khách hàng
    this.customerName = customerName
    this.customerPhone = customerPhone
    this.customerEmail = customerEmail
    this.originalRoomType = originalRoomType
    this.actualRoomType = actualRoomType
    this.upgraded = upgraded || false

    // Virtual room info
    this.virtualRoomInfo = virtualRoomInfo
    this.adminNotes = adminNotes
    this.queueSongs = queueSongs || []
    this.gift = gift

    // Cờ quà tặng: chỉ còn giftEnabled
    this.giftEnabled = giftEnabled ?? false
    this.photoDisplayState = 'hidden'
    this.photos = []

    // Khởi tạo lịch sử đổi phòng
    this.roomChangeLogs = []
  }
}
