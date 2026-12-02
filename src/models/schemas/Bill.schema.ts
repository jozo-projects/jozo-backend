// src/models/Bill.ts
import { ObjectId } from 'mongodb'
import { RoomType } from '~/constants/enum'
import { GiftBundleItem, GiftType } from '~/models/schemas/Gift.schema'
import type { FNBOrderLine } from '~/models/schemas/FNB.schema'
import type { RevenueCategory } from '~/constants/enum'
import type { RevenueClassificationSource } from '~/models/schemas/Revenue.schema'

export interface IBillItem {
  description: string
  price: number
  quantity: number
  originalPrice?: number
  discountPercentage?: number
  discountName?: string
  /** Internal immutable-accounting snapshot metadata; additive for API compatibility. */
  productId?: string
  sourceLineRef?: string
  revenueCategory?: RevenueCategory
  classificationSource?: RevenueClassificationSource
  inventoryTracked?: boolean
  grossAmount?: number
  discountAmount?: number
  netAmount?: number
  /** Line quà streak (0đ) — in bill nhóm theo mốc, không lặp prefix. */
  isStreakGift?: boolean
  isBirthdayGift?: boolean
  streakCount?: number
}

export interface IBill {
  quizGift?: { attemptId: string; confirmedBy?: string; confirmedAt?: Date; items: Array<{ menuItemId: string; name: string; quantity: number }> }
  checkoutFollowUp?: {
    status: 'pending' | 'complete'
    points: 'pending' | 'complete'
    streak: 'pending' | 'complete'
    updatedAt: Date
  }
  birthday?: {
    usageKey: string
    userId: string
    year: number
    appliedAt: Date
    confirmedBy: string
    discountPercentage: number
    discountAmount: number
    itemCount: number
    items: Array<{ itemId: string; name: string; quantity: number; inventoryTracked: boolean }>
  }
  _id?: ObjectId
  /** Nguồn doanh thu; bill phòng cũ không có field này nên mặc định là karaoke. */
  source?: 'karaoke' | 'retail' | string
  scheduleId: ObjectId | string
  roomId: ObjectId | string
  roomType?: RoomType | string
  items: IBillItem[]
  totalAmount: number
  promotionDiscountAmount?: number
  giftDiscountAmount?: number
  /** Số tiền giảm từ membership tier (đã trừ vào totalAmount). */
  membershipDiscountAmount?: number
  startTime: Date
  endTime: Date
  createdAt: Date
  createdBy?: string
  completedBy?: string
  paymentMethod?: string
  userId?: ObjectId | string
  customerPhone?: string
  note?: string
  /**
   * Thông tin membership áp vào bill khi nhập SĐT.
   * Checkout chỉ cần đọc field này từ GET /bill — không cần gọi /lookup riêng.
   */
  membership?: {
    found: boolean
    phone: string
    userId?: string
    name?: string | null
    tier?: string
    discountPercentage?: number
    discountAmount?: number
    note?: string
    /** Khi found=false: lý do không áp được (không tìm thấy / không có benefit...) */
    reason?: string
  }
  activePromotion?: {
    name: string
    discountPercentage: number
    appliesTo: 'sing' | 'all' | string[]
  }
  gift?: {
    giftId: ObjectId | string
    name: string
    type: GiftType
    discountPercentage?: number
    discountAmount?: number
    items?: GiftBundleItem[]
  }
  /** Quà streak đã phát trong session (snapshot; line 0đ cũng nằm trong items). */
  streakGifts?: Array<{
    streakCount: number
    itemCount: number
    items: Array<{
      itemId: string
      name: string
      category?: string
      quantity: number
    }>
  }>
  actualEndTime?: Date
  actualStartTime?: Date
  invoiceCode?: string // Mã hóa đơn: #DDMMHHmmss + 3 ký tự random
  fnbOrder?: {
    lines?: FNBOrderLine[]
    drinks: Record<string, number>
    snacks: Record<string, number>
    completedAt?: Date
    completedBy?: string
  }
}

/**
 * Bill model
 */
export class Bill {
  _id?: ObjectId
  scheduleId!: ObjectId
  roomId!: ObjectId
  items!: IBillItem[]
  totalAmount!: number
  giftDiscountAmount?: number
  membershipDiscountAmount?: number
  createdAt!: Date
  createdBy?: string
  completedBy?: string
  paymentMethod?: string
  userId?: ObjectId
  customerPhone?: string
  note?: string
  membership?: {
    found: boolean
    phone: string
    userId?: string
    name?: string | null
    tier?: string
    discountPercentage?: number
    discountAmount?: number
    note?: string
    reason?: string
  }
  activePromotion?: {
    name: string
    discountPercentage: number
    appliesTo: 'karaoke' | 'all'
  }
  gift?: {
    giftId: ObjectId | string
    name: string
    type: GiftType
    discountPercentage?: number
    discountAmount?: number
    items?: GiftBundleItem[]
  }
  streakGifts?: Array<{
    streakCount: number
    itemCount: number
    items: Array<{
      itemId: string
      name: string
      category?: string
      quantity: number
    }>
  }>
  actualEndTime!: Date
  invoiceCode?: string // Mã hóa đơn: #DDMMHHmmss + 3 ký tự random

  /**
   * Tạo mới một Bill
   *
   * @param {string} scheduleId - Id của RoomSchedule
   * @param {string} roomId - Id của phòng
   * @param {Array<{ description: string; price: number; quantity: number }>} items - Danh sách mục trong bill
   * @param {number} totalAmount - Tổng số tiền cần thanh toán
   * @param {string} paymentMethod - Phương thức thanh toán (vd: "cash", "bank_transfer")
   * @param {string} [note] - Ghi chú (nếu có)
   * @param {Object} [activePromotion] - Thông tin khuyến mãi đang áp dụng (nếu có)
   */
  constructor(
    scheduleId: string,
    roomId: string,
    items: Array<{
      description: string
      price: number
      quantity: number
      originalPrice?: number
      discountPercentage?: number
      discountName?: string
    }>,
    totalAmount: number,
    paymentMethod?: string,
    note?: string,
    activePromotion?: {
      name: string
      discountPercentage: number
      appliesTo: 'karaoke' | 'all'
    }
  ) {
    this.scheduleId = new ObjectId(scheduleId)
    this.roomId = new ObjectId(roomId)
    this.items = items
    this.totalAmount = totalAmount
    this.paymentMethod = paymentMethod
    this.createdAt = new Date()
    this.note = note
    this.activePromotion = activePromotion
    this.actualEndTime = new Date()
  }
}
