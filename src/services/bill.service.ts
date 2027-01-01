import { hasBoardPending } from './boardPending'
import { acquireBoardGate } from './boardGameGate'
import { boardOptionPrice } from '~/utils/boardOptionPrice'
import { resolveEffectiveCustomizationGroups } from './fnbMenuCustomization.service'
/* eslint-disable @typescript-eslint/no-explicit-any */
/* eslint-disable no-unused-vars */
import axios from 'axios'
import { createHash } from 'crypto'
import dayjs from 'dayjs'
import isBetween from 'dayjs/plugin/isBetween'
import isSameOrBefore from 'dayjs/plugin/isSameOrBefore'
import timezone from 'dayjs/plugin/timezone'
import utc from 'dayjs/plugin/utc'
import { ObjectId } from 'mongodb'
import { DayType, PaymentMethod, RevenueCategory, RoomScheduleStatus, RoomType, UserRole } from '~/constants/enum'
import { HTTP_STATUS_CODE } from '~/constants/httpStatus'
import { ErrorWithStatus } from '~/models/Error'
import { IBill } from '~/models/schemas/Bill.schema'
import { IBillPaymentMethodLog } from '~/models/schemas/BillPaymentMethodLog.schema'
import { aggregateLinesToLegacyMaps, collapsePlainOrderLines, normalizeFnbOrder } from '~/utils/fnbOrderLines'
import {
  buildUserPhoneLookupFilter,
  isValidMemberEmail,
  isValidVietnamPhone,
  normalizeVietnamPhone
} from '~/utils/common'
import { normalizePaymentMethod } from '~/utils/paymentMethod'
import { buildStreakGiftBillLines, wrapBillItemName } from '~/utils/streakGiftBillLines'
import databaseService from './database.service'
import fnbMenuItemService from './fnbMenuItem.service'
import fnbOrderService from './fnbOrder.service'
import { hasPendingFnbOrderForSchedule } from './fnbPendingOrder.service'
import { holidayService } from './holiday.service'
import { createRoomBillRevenuePersistence } from './revenueCheckout.persistence'
import birthdayBenefitService from './birthdayBenefit.service'
import type { BirthdaySelection } from '~/utils/birthdayBenefit'
import memberUsageService from './memberUsage.service'
import { persistRoomBillWithRevenue } from './roomBillRevenue.service'
import {
  addRevenueCategoryTotals,
  emptyRevenueCategoryTotals,
  enrichBillItemsForRevenue,
  fnbRevenueTotal,
  isPositiveRevenueBillItem,
  summarizeBillRevenueByCategory,
  type RevenueCategoryTotals
} from '~/utils/revenueBillClassification'

// Cấu hình timezone và plugins cho dayjs
dayjs.extend(utc)
dayjs.extend(timezone)
dayjs.extend(isBetween)
dayjs.extend(isSameOrBefore)
dayjs.tz.setDefault('Asia/Ho_Chi_Minh')

// Ensure all date objects are using the correct timezone
function ensureVNTimezone(date: Date | string | null | undefined): Date {
  if (!date) {
    // Return current date as fallback if date is null or undefined
    return dayjs().tz('Asia/Ho_Chi_Minh').toDate()
  }

  // FIX: Luôn xử lý như UTC nếu có 'Z' trong string hoặc là Date object
  const dateStr = String(date)
  if (dateStr.includes('Z') || date instanceof Date) {
    // Nếu là UTC string hoặc Date object, parse như UTC rồi chuyển về VN time
    return dayjs.utc(date).tz('Asia/Ho_Chi_Minh').toDate()
  }

  // Nếu không phải UTC, sử dụng timezone hiện tại
  return dayjs(date).tz('Asia/Ho_Chi_Minh').toDate()
}

function buildPaymentMethodHash(payload: {
  billId: string
  fromPaymentMethod: string | null
  toPaymentMethod: string
  changedBy: string
  changedByRole: string
  changedAt: Date
  previousHash: string | null
}) {
  return createHash('sha256')
    .update(
      JSON.stringify({
        ...payload,
        changedAt: payload.changedAt.toISOString()
      })
    )
    .digest('hex')
}

// Khai báo biến toàn cục để lưu USB adapter
let usbAdapter: any = null

// Extend the escpos Printer type to include custom methods
declare module 'escpos' {
  interface Printer {
    tableCustom(data: Array<{ text: string; width: number; align: string }>): Printer
    feed(n: number): Printer
    style(type: 'b' | 'i' | 'u' | 'normal'): Printer
  }
}

// Fix USB.findPrinter overloads
declare module 'escpos-usb' {
  function findPrinter(deviceId?: any): any[]
  function findPrinter(deviceId: any, callback: (err: any, device: any) => void): void
}

// TextPrinter class để giả lập printer
export class TextPrinter {
  private content: string[] = []
  private currentAlign: 'lt' | 'ct' | 'rt' = 'lt'
  private currentStyle: 'normal' | 'b' | 'i' = 'normal'
  private currentSize: [number, number] = [0, 0]
  private readonly PAPER_WIDTH = 48 // Độ rộng chuẩn cho giấy 80mm

  constructor() {}

  font(_: string) {
    return this
  }

  align(alignment: 'lt' | 'ct' | 'rt') {
    this.currentAlign = alignment
    return this
  }

  style(style: 'normal' | 'b' | 'i') {
    this.currentStyle = style
    return this
  }

  size(width: number, height: number) {
    this.currentSize = [width, height]
    return this
  }

  text(str: string) {
    // Xử lý xuống dòng từ \n
    const lines = str.split('\n')

    for (let i = 0; i < lines.length; i++) {
      let line = lines[i]

      // Nếu là dòng gạch ngang, chuẩn hóa độ dài
      if (/^-+$/.test(line)) {
        line = '-'.repeat(this.PAPER_WIDTH)
      } else {
        // Cắt chuỗi nếu dài hơn độ rộng giấy
        if (line.length > this.PAPER_WIDTH) {
          line = line.substring(0, this.PAPER_WIDTH)
        }

        // Xử lý căn lề
        if (this.currentAlign === 'ct') {
          // Tính toán padding trái và phải để căn giữa chính xác
          const totalPadding = this.PAPER_WIDTH - line.length
          const leftPadding = Math.floor(totalPadding / 2)
          const rightPadding = totalPadding - leftPadding
          line = ' '.repeat(leftPadding) + line + ' '.repeat(rightPadding)
        } else if (this.currentAlign === 'rt') {
          line = line.padStart(this.PAPER_WIDTH)
        } else {
          // Căn trái (lt)
          line = line.padEnd(this.PAPER_WIDTH)
        }
      }

      this.content.push(line)
    }

    return this
  }

  feed(lines: number) {
    for (let i = 0; i < lines; i++) {
      this.content.push('')
    }
    return this
  }

  tableCustom(data: Array<{ text: string; width: number; align: string }>) {
    let line = ''
    let currentWidth = 0

    data.forEach((col, index) => {
      const isLastColumn = index === data.length - 1
      const colWidth = isLastColumn ? this.PAPER_WIDTH - currentWidth : Math.floor(this.PAPER_WIDTH * col.width)

      currentWidth += colWidth
      let text = col.text

      // Chỉ cắt text nếu không phải là phí dịch vụ thu âm
      if (text.length > colWidth && !text.includes('Phi dich vu thu am')) {
        text = text.substring(0, colWidth - 3) + '...'
      }

      // Nếu là phí dịch vụ thu âm và quá dài, tạo dòng mới
      if (text.includes('Phi dich vu thu am') && text.length > colWidth) {
        // Xử lý sau trong phần in chi tiết
        text = text
      }

      // Căn lề cho từng cột
      if (col.align === 'right') {
        text = text.padStart(colWidth)
      } else if (col.align === 'center') {
        const padding = Math.floor((colWidth - text.length) / 2)
        text = ' '.repeat(padding) + text.padEnd(colWidth - padding)
      } else {
        text = text.padEnd(colWidth)
      }

      line += text
    })

    // Đảm bảo dòng không vượt quá độ rộng giấy
    if (line.length > this.PAPER_WIDTH) {
      // Nếu dòng chứa phí dịch vụ thu âm, giữ nguyên
      if (!line.includes('Phi dich vu thu am')) {
        line = line.substring(0, this.PAPER_WIDTH)
      }
    }

    this.content.push(line)
    return this
  }

  getText(): string {
    return this.content.join('\n') + '\n'
  }
}

/** Loại phòng trên bill: ưu tiên snapshot trên bill → schedule → phòng vật lý (legacy). */
export function resolveBillRoomType(
  bill?: { roomType?: RoomType | string },
  schedule?: { roomType?: RoomType | string },
  room?: { roomType?: RoomType | string }
): string {
  return bill?.roomType ?? schedule?.roomType ?? room?.roomType ?? 'Unknown Type'
}

/** Khớp room_type trong bảng giá với snapshot schedule (vd. Medium vs medium) — không phân biệt hoa thường. */
function findPriceEntryByRoomType(
  prices: Array<{ room_type?: string; price?: number }> | undefined,
  roomType: string | RoomType | undefined
): { room_type?: string; price?: number } | undefined {
  if (!prices?.length || roomType === undefined || roomType === null) return undefined
  const needle = String(roomType).trim().toLowerCase()
  return prices.find(
    (p) =>
      String(p.room_type ?? '')
        .trim()
        .toLowerCase() === needle
  )
}

/** Express query/body đôi khi là string | string[]; chuỗi rỗng coi như không gửi — tránh rơi nhánh schedule.endTime khi admin đã truyền ISO. */
function pickBillTimeParam(v: unknown): string | undefined {
  if (v === undefined || v === null) return undefined
  const raw = Array.isArray(v) ? v[0] : v
  if (typeof raw !== 'string') return undefined
  const t = raw.trim()
  return t === '' ? undefined : t
}

// Additive checkout input/output: retain the selected promotion identity, never
// trust the client-supplied promotion percentage or financial snapshot.
type CheckoutBillData = IBill & { promotionId?: string | ObjectId; birthdaySelection?: BirthdaySelection }

function checkoutTimeParam(value: unknown): string | undefined {
  if (value instanceof Date) return dayjs(value).isValid() ? value.toISOString() : 'Invalid Date'
  return pickBillTimeParam(value)
}

export class BillService {
  private deviceData: any // Lưu thông tin thiết bị USB được tìm thấy
  private transactionHistory: Array<IBill> = [] // Lưu lịch sử giao dịch
  private printer: any
  private lastPrintTime: number = 0 // Thời gian in lần cuối
  private printQueue: Array<() => Promise<any>> = [] // Queue để tránh conflict
  private isPrinting: boolean = false // Flag đang in

  private async attachRevenueAuditInfo<T extends IBill>(bills: T[]): Promise<T[]> {
    if (bills.length === 0) {
      return bills
    }

    const scheduleIds = bills
      .map((bill) => bill.scheduleId?.toString())
      .filter((scheduleId): scheduleId is string => !!scheduleId && ObjectId.isValid(scheduleId))

    if (scheduleIds.length === 0) {
      return bills
    }

    const schedules = await databaseService.roomSchedule
      .find({ _id: { $in: Array.from(new Set(scheduleIds)).map((scheduleId) => new ObjectId(scheduleId)) } })
      .project({ createdBy: 1, updatedBy: 1, status: 1 })
      .toArray()
    const scheduleMap = new Map(schedules.map((schedule) => [schedule._id?.toString(), schedule]))

    return bills.map((bill) => {
      const schedule = scheduleMap.get(bill.scheduleId?.toString())
      const completedByFromSchedule = schedule?.status === RoomScheduleStatus.Finished ? schedule.updatedBy : undefined

      return {
        ...bill,
        createdBy: bill.createdBy || schedule?.createdBy,
        completedBy: bill.completedBy || completedByFromSchedule || bill.fnbOrder?.completedBy
      }
    })
  }

  private filterRevenueBillsForUser<T extends IBill>(bills: T[], viewerUserId?: string): T[] {
    if (!viewerUserId) {
      return bills
    }

    return bills.filter(
      (bill) =>
        bill.createdBy === viewerUserId ||
        bill.completedBy === viewerUserId ||
        bill.createdBy === 'system' ||
        bill.completedBy === 'system'
    )
  }

  private async attachRevenueUserNames<T extends IBill>(bills: T[]): Promise<T[]> {
    const userIds = bills
      .flatMap((bill) => [bill.createdBy, bill.completedBy])
      .filter((userId): userId is string => !!userId && userId !== 'system' && ObjectId.isValid(userId))

    if (userIds.length === 0) {
      return bills
    }

    const users = await databaseService.users
      .find({ _id: { $in: Array.from(new Set(userIds)).map((userId) => new ObjectId(userId)) } })
      .project({ name: 1, username: 1 })
      .toArray()
    const userNameMap = new Map(users.map((user) => [user._id?.toString(), user.name || user.username]))

    return bills.map((bill) => ({
      ...bill,
      createdBy: bill.createdBy && userNameMap.has(bill.createdBy) ? userNameMap.get(bill.createdBy) : bill.createdBy,
      completedBy:
        bill.completedBy && userNameMap.has(bill.completedBy) ? userNameMap.get(bill.completedBy) : bill.completedBy
    }))
  }

  private async prepareRevenueBills<T extends IBill>(bills: T[], viewerUserId?: string): Promise<T[]> {
    const billsWithAuditInfo = await this.attachRevenueAuditInfo(bills)
    const filteredBills = this.filterRevenueBillsForUser(billsWithAuditInfo, viewerUserId)
    return this.attachRevenueUserNames(await memberUsageService.attachMembers(filteredBills))
  }

  private revenueBillBenefitScore(bill: IBill): number {
    const candidate = bill as IBill & {
      gift?: unknown
      giftDiscountAmount?: number
      streakGifts?: unknown[]
    }
    return (
      (candidate.membershipDiscountAmount ||
      candidate.membership?.discountAmount ||
      candidate.membership?.discountPercentage
        ? 4
        : 0) +
      (candidate.gift || candidate.giftDiscountAmount ? 3 : 0) +
      (candidate.streakGifts?.length ? 3 : 0)
    )
  }

  /** Gộp các bill trùng scheduleId: giữ bản đã thanh toán và ưu tiên bản có metadata ưu đãi đầy đủ. */
  private dedupeBillsByScheduleForRevenue(bills: IBill[]): IBill[] {
    const uniqueBills = new Map<string, IBill>()
    for (const bill of bills) {
      const scheduleId = bill.scheduleId.toString()
      if (!uniqueBills.has(scheduleId)) {
        uniqueBills.set(scheduleId, bill)
        continue
      }
      const existingBill = uniqueBills.get(scheduleId)!
      const billIsPaid = !!bill.paymentMethod
      const existingBillIsPaid = !!existingBill.paymentMethod
      let shouldReplace = false

      if (billIsPaid !== existingBillIsPaid) {
        shouldReplace = billIsPaid
      } else {
        const benefitScore = this.revenueBillBenefitScore(bill)
        const existingBenefitScore = this.revenueBillBenefitScore(existingBill)
        if (benefitScore !== existingBenefitScore) {
          shouldReplace = benefitScore > existingBenefitScore
        } else if (
          bill.createdAt &&
          existingBill.createdAt &&
          new Date(bill.createdAt) > new Date(existingBill.createdAt)
        ) {
          shouldReplace = true
        }
      }

      if (shouldReplace) {
        uniqueBills.set(scheduleId, bill)
      }
    }
    return Array.from(uniqueBills.values())
  }

  /**
   * Inclusive by default; exact ranges opt into an exclusive end for both sources.
   * Các API tuần/tháng/khoảng tùy chỉnh dùng chung pipeline này để tránh trùng logic.
   */
  private async aggregateRevenueInStartTimeRange(
    startDateObj: Date,
    endDateObj: Date,
    viewerUserId?: string,
    options: { floorBillAmountsToThousand?: boolean; exclusiveEnd?: boolean } = {}
  ): Promise<{
    totalRevenue: number
    serviceRoomRevenue: number
    fnbRevenue: number
    byCategory: RevenueCategoryTotals
    bills: Array<IBill & { revenueBreakdown: RevenueCategoryTotals }>
    startDate: Date
    endDate: Date
  }> {
    const { floorBillAmountsToThousand = true, exclusiveEnd = false } = options
    const timeBounds = { $gte: startDateObj, ...(exclusiveEnd ? { $lt: endDateObj } : { $lte: endDateObj }) }
    const [bills, retailSales] = await Promise.all([
      databaseService.bills
        .find({
          startTime: timeBounds
        })
        .sort({ startTime: -1 })
        .toArray(),
      databaseService.retailSales
        .find({
          createdAt: timeBounds
        })
        .sort({ createdAt: -1 })
        .toArray()
    ])

    const retailRevenueBills = retailSales.map(
      (sale) =>
        ({
          _id: sale._id,
          source: 'retail',
          // Retail không thuộc phòng/lịch phòng; giữ giá trị rỗng để tương thích kiểu IBill cũ.
          scheduleId: '',
          roomId: '',
          items: Array.isArray(sale.items)
            ? sale.items.map((item: any, index: number) => ({
                description: item.name,
                price: item.price,
                quantity: item.quantity,
                productId: item.itemId,
                sourceLineRef: `retail:${item.itemId}:${index}`,
                classificationSource: 'PRODUCT_SNAPSHOT' as const
              }))
            : [],
          totalAmount: Number(sale.totalAmount) || 0,
          startTime: sale.createdAt,
          endTime: sale.createdAt,
          createdAt: sale.createdAt,
          createdBy: sale.createdBy,
          paymentMethod: sale.paymentMethod,
          invoiceCode: sale.invoiceCode
        }) as unknown as IBill
    )

    if (bills.length === 0 && retailRevenueBills.length === 0) {
      return {
        totalRevenue: 0,
        serviceRoomRevenue: 0,
        fnbRevenue: 0,
        byCategory: emptyRevenueCategoryTotals(),
        bills: [],
        startDate: startDateObj,
        endDate: endDateObj
      }
    }

    const deduped = this.dedupeBillsByScheduleForRevenue(bills)
    const finalBills = (await this.prepareRevenueBills([...deduped, ...retailRevenueBills], viewerUserId)).sort(
      (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
    )

    if (floorBillAmountsToThousand) {
      finalBills.forEach((bill) => {
        bill.totalAmount = Math.floor(bill.totalAmount / 1000) * 1000
      })
    }

    const billsWithBreakdown = finalBills.map((bill) => ({
      ...bill,
      revenueBreakdown: summarizeBillRevenueByCategory(bill)
    }))
    const byCategory = billsWithBreakdown.reduce(
      (totals, bill) => addRevenueCategoryTotals(totals, bill.revenueBreakdown),
      emptyRevenueCategoryTotals()
    )
    const totalRevenue = billsWithBreakdown.reduce((sum, bill) => sum + bill.totalAmount, 0)
    return {
      totalRevenue,
      serviceRoomRevenue: byCategory[RevenueCategory.SERVICE_ROOM],
      fnbRevenue: fnbRevenueTotal(byCategory),
      byCategory,
      bills: billsWithBreakdown,
      startDate: startDateObj,
      endDate: endDateObj
    }
  }

  /** Hai mốc ngày (VN): cả ngày đầu và ngày cuối đều tính trọn (startOfDay → endOfDay). */
  private parseInclusiveVnDayRange(startDateStr: string, endDateStr: string): { start: Date; end: Date } {
    const start = dayjs(startDateStr).tz('Asia/Ho_Chi_Minh').startOf('day')
    const end = dayjs(endDateStr).tz('Asia/Ho_Chi_Minh').endOf('day')
    if (!start.isValid() || !end.isValid()) {
      throw new ErrorWithStatus({
        message: 'Định dạng ngày không hợp lệ. Vui lòng sử dụng định dạng ISO date string',
        status: HTTP_STATUS_CODE.BAD_REQUEST
      })
    }
    if (start.isAfter(end)) {
      throw new ErrorWithStatus({
        message: 'Ngày bắt đầu phải trước hoặc cùng ngày kết thúc',
        status: HTTP_STATUS_CODE.BAD_REQUEST
      })
    }
    return { start: start.toDate(), end: end.toDate() }
  }

  /** Exact timestamps require UTC/offset; reject rollover and local-only strings. */
  private parseExactRevenueRange(startDate: string, endDate: string): { start: Date; end: Date } {
    const parse = (value: string): Date => {
      const iso = /^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/
      const match = iso.exec(value)
      const date = new Date(value)
      const calendar = match ? new Date(`${match[1]}T00:00:00Z`) : new Date(NaN)
      if (
        !match ||
        !Number.isFinite(date.getTime()) ||
        !Number.isFinite(calendar.getTime()) ||
        calendar.toISOString().slice(0, 10) !== match[1]
      ) {
        throw new ErrorWithStatus({
          message: 'Exact range yêu cầu ngày giờ ISO hợp lệ có UTC hoặc offset.',
          status: HTTP_STATUS_CODE.BAD_REQUEST
        })
      }
      return date
    }
    const start = parse(startDate)
    const end = parse(endDate)
    if (end.getTime() <= start.getTime()) {
      throw new ErrorWithStatus({ message: 'Kết thúc phải sau bắt đầu.', status: HTTP_STATUS_CODE.BAD_REQUEST })
    }
    return { start, end }
  }

  constructor() {
    this.initEscPos()
  }

  private async initEscPos() {
    try {
      // Lazy load escpos-usb để tránh lỗi khi khởi tạo
      usbAdapter = require('escpos-usb')

      // Tìm kiếm các thiết bị máy in
      const devices = usbAdapter.findPrinter()
      if (devices && devices.length > 0) {
        this.deviceData = devices[0]
        console.log('Tìm thấy máy in:', this.deviceData)
      } else {
        console.log('Không tìm thấy máy in USB nào')
      }
    } catch (error) {
      console.error('Không thể khởi tạo escpos:', error)
    }
  }

  private async determineDayType(date: Date): Promise<DayType> {
    // Convert to Vietnam timezone before checking type
    const vnDate = ensureVNTimezone(date)

    // Check if it's a holiday first
    const isHoliday = await holidayService.isHoliday(vnDate)
    if (isHoliday) {
      return DayType.Holiday
    }

    // If not a holiday, check if it's weekend
    const day = vnDate.getDay()
    if (day === 0 || day === 6) {
      return DayType.Weekend
    } else {
      return DayType.Weekday
    }
  }

  /**
   * Calculate hours between two dates based only on clock hours and minutes (mốc đầu phút VN), bỏ giây/ms.
   * @param start Start date
   * @param end End date
   * @returns Number of hours
   */
  calculateHours(start: Date | string, end: Date | string): number {
    const startDate = dayjs(start).tz('Asia/Ho_Chi_Minh').startOf('minute')
    const endDate = dayjs(end).tz('Asia/Ho_Chi_Minh').startOf('minute')

    if (!endDate.isAfter(startDate)) {
      return 0
    }

    const diffMinutes = endDate.diff(startDate, 'minute')
    const diffHours = diffMinutes / 60
    return Math.round(diffHours * 100) / 100
  }

  private normalizeActualEndDateNearStart(startTime: Date, endTime: Date): Date {
    const startVn = dayjs(startTime).tz('Asia/Ho_Chi_Minh').startOf('minute')
    const endVn = dayjs(endTime).tz('Asia/Ho_Chi_Minh').startOf('minute')
    const maxReasonablePreviewMinutes = 12 * 60

    if (endVn.diff(startVn, 'minute') <= maxReasonablePreviewMinutes) {
      return endVn.toDate()
    }

    const endPreviousDay = endVn.subtract(1, 'day')
    if (!endPreviousDay.isBefore(startVn)) {
      return endPreviousDay.toDate()
    }

    return endVn.toDate()
  }

  private async getServiceUnitPrice(startTime: Date, dayType: DayType, roomType: string): Promise<number> {
    const priceDoc = await databaseService.price.findOne({ day_type: dayType })
    if (!priceDoc || !priceDoc.time_slots) {
      throw new ErrorWithStatus({
        message: 'Không tìm thấy cấu hình giá',
        status: HTTP_STATUS_CODE.NOT_FOUND
      })
    }

    // Sử dụng timezone Vietnam/Asia
    if (!dayjs.tz) {
      dayjs.extend(require('dayjs/plugin/utc'))
      dayjs.extend(require('dayjs/plugin/timezone'))
    }

    // Lấy thời gian bắt đầu dưới dạng HH:mm để so sánh với khung giờ, sử dụng múi giờ Việt Nam
    const time = dayjs(startTime).tz('Asia/Ho_Chi_Minh').format('HH:mm')

    // Tìm khung giờ phù hợp với thời gian bắt đầu
    const timeSlot = priceDoc.time_slots.find((slot: any) => {
      const slotStart = slot.start
      const slotEnd = slot.end

      // Xử lý trường hợp khung giờ bắt đầu > khung giờ kết thúc (qua ngày)
      if (slotStart > slotEnd) {
        return time >= slotStart || time <= slotEnd
      }
      // Trường hợp bình thường
      return time >= slotStart && time <= slotEnd
    })

    if (!timeSlot) {
      // Nếu không tìm thấy khung giờ, lấy khung giờ mặc định hoặc khung giờ đầu tiên
      const defaultTimeSlot = priceDoc.time_slots[0] // Lấy khung giờ đầu tiên làm mặc định

      if (!defaultTimeSlot) {
        throw new ErrorWithStatus({
          message: 'Không tìm thấy khung giá phù hợp cho thời gian ' + time,
          status: HTTP_STATUS_CODE.NOT_FOUND
        })
      }

      const priceEntry = findPriceEntryByRoomType(defaultTimeSlot.prices, roomType)
      if (!priceEntry || priceEntry.price === undefined) {
        throw new ErrorWithStatus({
          message: 'Không tìm thấy giá cho loại phòng ' + roomType,
          status: HTTP_STATUS_CODE.NOT_FOUND
        })
      }

      return priceEntry.price
    }

    const priceEntry = findPriceEntryByRoomType(timeSlot.prices, roomType)
    if (!priceEntry || priceEntry.price === undefined) {
      throw new ErrorWithStatus({
        message: 'Không tìm thấy giá cho loại phòng ' + roomType,
        status: HTTP_STATUS_CODE.NOT_FOUND
      })
    }

    return priceEntry.price
  }

  async getBill(
    scheduleId: string,
    actualEndTime?: string | string[],
    paymentMethod?: string,
    promotionId?: string,
    actualStartTime?: string | string[],
    customerPhone?: string,
    birthdaySelection?: BirthdaySelection,
    birthdayActor?: string
  ): Promise<CheckoutBillData> {
    // Validate ObjectId format for scheduleId
    if (!ObjectId.isValid(scheduleId)) {
      throw new ErrorWithStatus({
        message: 'Invalid scheduleId format - must be a valid 24 character hex string',
        status: HTTP_STATUS_CODE.BAD_REQUEST
      })
    }

    const rawActualEndTime = pickBillTimeParam(actualEndTime)
    const rawActualStartTime = pickBillTimeParam(actualStartTime)

    if (!rawActualStartTime) {
      throw new ErrorWithStatus({
        message: 'Vui lòng truyền actualStartTime (thời gian bắt đầu thực tế)',
        status: HTTP_STATUS_CODE.BAD_REQUEST
      })
    }
    if (!rawActualEndTime) {
      throw new ErrorWithStatus({
        message: 'Vui lòng truyền actualEndTime (thời gian kết thúc thực tế)',
        status: HTTP_STATUS_CODE.BAD_REQUEST
      })
    }

    const id = new ObjectId(scheduleId)
    const schedule = await databaseService.roomSchedule.findOne({ _id: id })

    // Lấy FNB order từ collection hiện tại trước
    let order = await fnbOrderService.getFnbOrdersByRoomSchedule(scheduleId)

    if (!order) {
      // Thử lấy từ history nếu không có order hiện tại
      const orderHistory = await fnbOrderService.getOrderHistoryByRoomSchedule(scheduleId)

      if (orderHistory.length > 0) {
        const historyOrder = orderHistory[orderHistory.length - 1]
        // Convert history record to RoomScheduleFNBOrder format
        order = {
          _id: historyOrder._id,
          roomScheduleId: historyOrder.roomScheduleId,
          order: historyOrder.order,
          createdBy: historyOrder.completedBy,
          updatedBy: historyOrder.completedBy
        } as any
      }
    }

    const room = await databaseService.rooms.findOne({ _id: schedule?.roomId })
    const menu = await databaseService.fnbMenu.find({}).toArray()

    if (!schedule) {
      throw new ErrorWithStatus({
        message: 'Không tìm thấy lịch đặt phòng',
        status: HTTP_STATUS_CODE.NOT_FOUND
      })
    }

    // Ưu tiên roomType được chốt riêng trên schedule (snapshot lúc tạo) để không bị ảnh hưởng
    // khi phòng vật lý bị đổi roomType bởi schedule khác. Fallback về roomType hiện tại của phòng
    // cho các schedule cũ chưa có field này.
    const effectiveRoomType = schedule.roomType ?? room?.roomType
    const dayType = await this.determineDayType(dayjs.utc(schedule.startTime).tz('Asia/Ho_Chi_Minh').toDate())

    // Parse actualStartTime (bắt buộc — HH:mm neo theo ngày của schedule.startTime, hoặc ISO datetime)
    let validatedStartTime: Date
    if (/^\d{2}:\d{2}$/.test(rawActualStartTime)) {
      const [hours, minutes] = rawActualStartTime.split(':')
      const baseDate = dayjs.utc(schedule.startTime).tz('Asia/Ho_Chi_Minh')
      validatedStartTime = baseDate.hour(parseInt(hours)).minute(parseInt(minutes)).second(0).millisecond(0).toDate()
    } else {
      validatedStartTime = dayjs(rawActualStartTime).tz('Asia/Ho_Chi_Minh').second(0).millisecond(0).toDate()

      if (!dayjs(validatedStartTime).isValid()) {
        throw new ErrorWithStatus({
          message: 'Thời gian bắt đầu không hợp lệ',
          status: HTTP_STATUS_CODE.BAD_REQUEST
        })
      }
    }

    // Parse actualEndTime (bắt buộc)
    let validatedEndTime: Date

    if (/^\d{2}:\d{2}$/.test(rawActualEndTime)) {
      // Nếu là định dạng HH:mm — bắt buộc làm việc trong Asia/Ho_Chi_Minh (dayjs(...).hour() không có .tz() sẽ theo TZ máy chủ → lệch phút / +1 phút)
      const [hours, minutes] = rawActualEndTime.split(':')
      const h = parseInt(hours, 10)
      const m = parseInt(minutes, 10)
      const startVn = dayjs(validatedStartTime).tz('Asia/Ho_Chi_Minh')
      validatedEndTime = startVn.hour(h).minute(m).second(0).millisecond(0).toDate()

      // Khi end (HH:mm) trước start (HH:mm) trên cùng ngày => session qua đêm, coi end là ngày hôm sau
      // VD: start 23:00, end "01:00" => end = ngày tiếp theo 01:00 (không còn bị ép về 00:00 hay 23:59)
      if (!this.compareTimeIgnoreSeconds(validatedEndTime, validatedStartTime)) {
        validatedEndTime = dayjs(validatedEndTime).tz('Asia/Ho_Chi_Minh').add(1, 'day').toDate()
      }
    } else {
      const parsedEnd = dayjs(rawActualEndTime).tz('Asia/Ho_Chi_Minh')
      if (!parsedEnd.isValid()) {
        throw new ErrorWithStatus({
          message: 'Thời gian kết thúc không hợp lệ',
          status: HTTP_STATUS_CODE.BAD_REQUEST
        })
      }
      // Sau 00:00 FE có thể gửi giờ kết thúc theo ngày hiện tại (vd 23:59 hôm nay)
      // dù lịch bắt đầu từ tối hôm trước; kéo về ngày gần start để tránh bill > 24h.
      validatedEndTime = this.normalizeActualEndDateNearStart(
        validatedStartTime,
        parsedEnd.second(0).millisecond(0).toDate()
      )
    }

    // Phí phòng chỉ theo chênh lệch phút (giờ:phút), bỏ giây: căn về đầu phút VN
    const startTime = dayjs(validatedStartTime).tz('Asia/Ho_Chi_Minh').startOf('minute').toDate()
    validatedEndTime = dayjs(validatedEndTime).tz('Asia/Ho_Chi_Minh').startOf('minute').toDate()

    if (dayjs(validatedEndTime).isBefore(dayjs(startTime))) {
      throw new ErrorWithStatus({
        message:
          'actualEndTime phải không trước actualStartTime (so sánh theo phút, giờ VN). Payload hiện kết thúc trước khi bắt đầu — thường do nhầm giờ/phút trong ISO (ví dụ 04:44 thay vì 05:44 hoặc 04:54).',
        status: HTTP_STATUS_CODE.BAD_REQUEST
      })
    }

    const sessionDurationMinutes = Math.max(
      0,
      dayjs(validatedEndTime).tz('Asia/Ho_Chi_Minh').diff(dayjs(startTime).tz('Asia/Ho_Chi_Minh'), 'minute')
    )

    // Cùng phút (giờ:phút) → không tính phòng; đồng thời neo end = start để bill không lệch với overlap khung giá
    if (sessionDurationMinutes === 0) {
      validatedEndTime = startTime
    }

    // Lấy thông tin bảng giá cho loại ngày (weekday/weekend)
    const priceDoc = await databaseService.price.findOne({ day_type: dayType })
    if (!priceDoc || !priceDoc.time_slots) {
      throw new ErrorWithStatus({
        message: 'Không tìm thấy cấu hình giá',
        status: HTTP_STATUS_CODE.NOT_FOUND
      })
    }

    // Tính toán phí dịch vụ với việc xét tất cả các khung giờ một cách linh hoạt
    let totalServiceFee = 0
    let totalHoursUsed = 0
    const timeSlotItems: Array<{
      description: string
      quantity: number
      price: number
      totalPrice: number
      discountPercentage?: number
      discountName?: string
      isStreakGift?: boolean
      streakCount?: number
      productId?: string
      sourceLineRef?: string
      revenueCategory?: RevenueCategory
      classificationSource?: 'PRODUCT_SNAPSHOT' | 'ROOM_RULE'
      inventoryTracked?: boolean
    }> = []

    // Sắp xếp các khung giờ theo thời gian bắt đầu
    const sortedTimeSlots = [...priceDoc.time_slots].sort((a, b) => {
      return a.start.localeCompare(b.start)
    })

    // Tạo ranh giới thời gian cho các khung giờ có thể trải qua nhiều ngày
    const timeSlotBoundaries = []
    const sessionStartDate = dayjs(startTime).tz('Asia/Ho_Chi_Minh').format('YYYY-MM-DD')
    const sessionEndDate = dayjs(validatedEndTime).tz('Asia/Ho_Chi_Minh').format('YYYY-MM-DD')

    // Tạo danh sách các ngày mà session đi qua
    const sessionDates = []
    // Lùi 1 ngày để không bỏ sót slot qua đêm của ngày trước (vd: 22:00-02:00) khi session bắt đầu sau 00:00.
    let currentDate = dayjs(sessionStartDate).tz('Asia/Ho_Chi_Minh').subtract(1, 'day')
    const endDate = dayjs(sessionEndDate).tz('Asia/Ho_Chi_Minh')

    while (currentDate.isSameOrBefore(endDate, 'day')) {
      sessionDates.push(currentDate.format('YYYY-MM-DD'))
      currentDate = currentDate.add(1, 'day')
    }

    // Tạo khung giờ cho từng ngày mà session đi qua
    for (const dateStr of sessionDates) {
      for (const slot of sortedTimeSlots) {
        // Tạo thời gian bắt đầu và kết thúc của khung giờ cho ngày này
        const slotStartTime = dayjs.tz(`${dateStr} ${slot.start}`, 'YYYY-MM-DD HH:mm', 'Asia/Ho_Chi_Minh')
        let slotEndTime

        // Xử lý khung giờ qua ngày
        if (slot.start > slot.end) {
          slotEndTime = dayjs.tz(`${dateStr} ${slot.end}`, 'YYYY-MM-DD HH:mm', 'Asia/Ho_Chi_Minh').add(1, 'day')
        } else {
          slotEndTime = dayjs.tz(`${dateStr} ${slot.end}`, 'YYYY-MM-DD HH:mm', 'Asia/Ho_Chi_Minh')
        }

        timeSlotBoundaries.push({
          start: slotStartTime.toDate(),
          end: slotEndTime.toDate(),
          prices: slot.prices,
          date: dateStr
        })
      }
    }

    // Tính toán giờ sử dụng trong từng khung giờ một cách linh hoạt
    const sessionStartVN = dayjs(startTime).tz('Asia/Ho_Chi_Minh')
    const sessionEndVN = dayjs(validatedEndTime).tz('Asia/Ho_Chi_Minh')

    // Tìm tất cả các khung giờ mà session đi qua
    const applicableTimeSlots = []

    for (const slotBoundary of timeSlotBoundaries) {
      // Kiểm tra xem session có overlap với khung giờ này không
      const sessionStart = sessionStartVN.toDate()
      const sessionEnd = sessionEndVN.toDate()

      // Tính toán thời gian overlap
      const overlapStart = new Date(Math.max(sessionStart.getTime(), slotBoundary.start.getTime()))
      const overlapEnd = new Date(Math.min(sessionEnd.getTime(), slotBoundary.end.getTime()))

      if (overlapStart < overlapEnd) {
        const overlapHours = this.calculateHours(overlapStart, overlapEnd)
        if (overlapHours > 0) {
          // Tìm slot gốc từ sortedTimeSlots để lấy thông tin slot
          const originalSlot =
            sortedTimeSlots.find(
              (slot) =>
                slot.start === dayjs(slotBoundary.start).format('HH:mm') &&
                slot.end === dayjs(slotBoundary.end).format('HH:mm')
            ) || sortedTimeSlots.find((slot) => slot.start === dayjs(slotBoundary.start).format('HH:mm'))

          applicableTimeSlots.push({
            slot: originalSlot || {
              start: dayjs(slotBoundary.start).format('HH:mm'),
              end: dayjs(slotBoundary.end).format('HH:mm'),
              prices: slotBoundary.prices
            },
            overlapStart,
            overlapEnd,
            overlapHours,
            slotStart: slotBoundary.start,
            slotEnd: slotBoundary.end,
            date: slotBoundary.date
          })
        }
      }
    }

    // Bù phần rạng sáng bị hở (00:00 -> trước khung đầu ngày), áp giá theo slot cuối ngày trước.
    // Fix các case như 00:00-01:00 (cùng ngày) hoặc qua đêm kéo dài (tránh double-charge phần đã có slot cover).
    const sessionEndDateStr = sessionEndVN.format('YYYY-MM-DD')
    const firstSlotStart = sortedTimeSlots[0]?.start
    if (firstSlotStart) {
      const startOfEndDay = dayjs.tz(`${sessionEndDateStr} 00:00`, 'YYYY-MM-DD HH:mm', 'Asia/Ho_Chi_Minh')
      const firstSlotStartAtEndDay = dayjs.tz(
        `${sessionEndDateStr} ${firstSlotStart}`,
        'YYYY-MM-DD HH:mm',
        'Asia/Ho_Chi_Minh'
      )
      const earlyMorningBillingCutoff = dayjs.tz(`${sessionEndDateStr} 03:00`, 'YYYY-MM-DD HH:mm', 'Asia/Ho_Chi_Minh')
      const earlyWindowUpperBound = firstSlotStartAtEndDay.isBefore(earlyMorningBillingCutoff)
        ? firstSlotStartAtEndDay
        : earlyMorningBillingCutoff
      const earlyWindowMaxEnd = sessionEndVN.isBefore(earlyWindowUpperBound) ? sessionEndVN : earlyWindowUpperBound

      if (earlyWindowMaxEnd.isAfter(startOfEndDay)) {
        const sessionStartDate = sessionStartVN.toDate()
        const sessionEndDate = sessionEndVN.toDate()
        const earlyWindowStart = new Date(Math.max(sessionStartDate.getTime(), startOfEndDay.toDate().getTime()))
        const earlyWindowEnd = new Date(Math.min(sessionEndDate.getTime(), earlyWindowMaxEnd.toDate().getTime()))

        if (earlyWindowStart.getTime() < earlyWindowEnd.getTime()) {
          const clippedIntervals = applicableTimeSlots
            .map((slotInfo) => {
              const clippedStart = new Date(Math.max(slotInfo.overlapStart.getTime(), earlyWindowStart.getTime()))
              const clippedEnd = new Date(Math.min(slotInfo.overlapEnd.getTime(), earlyWindowEnd.getTime()))
              if (clippedStart.getTime() < clippedEnd.getTime()) {
                return { start: clippedStart, end: clippedEnd }
              }
              return null
            })
            .filter(Boolean) as Array<{ start: Date; end: Date }>

          clippedIntervals.sort((a, b) => a.start.getTime() - b.start.getTime())

          const mergedIntervals: Array<{ start: Date; end: Date }> = []
          for (const interval of clippedIntervals) {
            const lastMerged = mergedIntervals[mergedIntervals.length - 1]
            if (!lastMerged || interval.start.getTime() > lastMerged.end.getTime()) {
              mergedIntervals.push({ ...interval })
            } else if (interval.end.getTime() > lastMerged.end.getTime()) {
              lastMerged.end = interval.end
            }
          }

          const uncoveredIntervals: Array<{ start: Date; end: Date }> = []
          let cursor = earlyWindowStart
          for (const merged of mergedIntervals) {
            if (cursor.getTime() < merged.start.getTime()) {
              uncoveredIntervals.push({ start: cursor, end: merged.start })
            }
            if (merged.end.getTime() > cursor.getTime()) {
              cursor = merged.end
            }
          }
          if (cursor.getTime() < earlyWindowEnd.getTime()) {
            uncoveredIntervals.push({ start: cursor, end: earlyWindowEnd })
          }

          if (uncoveredIntervals.length > 0) {
            const previousDateStr = dayjs(sessionEndDateStr).subtract(1, 'day').format('YYYY-MM-DD')
            const boundariesPreviousDate = timeSlotBoundaries.filter((b) => b.date === previousDateStr)
            const lastSlotOfPrevDay = boundariesPreviousDate.length
              ? boundariesPreviousDate.reduce((latest, b) => (b.end.getTime() > latest.end.getTime() ? b : latest))
              : null

            if (lastSlotOfPrevDay) {
              const originalSlot =
                sortedTimeSlots.find(
                  (slot) =>
                    slot.start === dayjs(lastSlotOfPrevDay.start).format('HH:mm') &&
                    slot.end === dayjs(lastSlotOfPrevDay.end).format('HH:mm')
                ) || sortedTimeSlots.find((slot) => slot.start === dayjs(lastSlotOfPrevDay.start).format('HH:mm'))

              for (const uncovered of uncoveredIntervals) {
                const uncoveredHours = this.calculateHours(uncovered.start, uncovered.end)
                if (uncoveredHours <= 0) continue
                applicableTimeSlots.push({
                  slot: originalSlot || {
                    start: dayjs(lastSlotOfPrevDay.start).format('HH:mm'),
                    end: dayjs(lastSlotOfPrevDay.end).format('HH:mm'),
                    prices: lastSlotOfPrevDay.prices
                  },
                  overlapStart: uncovered.start,
                  overlapEnd: uncovered.end,
                  overlapHours: uncoveredHours,
                  slotStart: lastSlotOfPrevDay.start,
                  slotEnd: lastSlotOfPrevDay.end,
                  date: sessionEndDateStr
                })
              }
            }
          }
        }
      }
    }

    // Sắp xếp các khung giờ theo thời gian bắt đầu
    applicableTimeSlots.sort((a, b) => a.overlapStart.getTime() - b.overlapStart.getTime())

    // Không tính line phòng khi chênh phút session = 0 (tránh overlap khung giá sinh sai ~1 phút / 0.02 giờ)
    const roomSlotsToCharge = sessionDurationMinutes > 0 ? applicableTimeSlots : []

    if (String(effectiveRoomType).trim().toLowerCase() === RoomType.BoardGame && sessionDurationMinutes > 0) {
      let coveredUntil = startTime.getTime()
      for (const { slot, overlapStart, overlapEnd } of roomSlotsToCharge) {
        const price = findPriceEntryByRoomType(slot.prices, effectiveRoomType)?.price
        if (overlapStart.getTime() > coveredUntil || typeof price !== 'number' || !Number.isFinite(price) || price < 0) {
          throw new ErrorWithStatus({ message: 'Không tìm thấy giá cho loại phòng board_game', status: HTTP_STATUS_CODE.BAD_REQUEST })
        }
        coveredUntil = Math.max(coveredUntil, overlapEnd.getTime())
      }
      if (coveredUntil < validatedEndTime.getTime()) {
        throw new ErrorWithStatus({ message: 'Không tìm thấy giá cho loại phòng board_game', status: HTTP_STATUS_CODE.BAD_REQUEST })
      }
    }

    // Tính toán phí dịch vụ cho từng khung giờ riêng biệt
    for (const timeSlotInfo of roomSlotsToCharge) {
      const { slot, overlapStart, overlapEnd } = timeSlotInfo

      const priceEntry = findPriceEntryByRoomType(slot.prices, effectiveRoomType)
      if (!priceEntry || priceEntry.price === undefined) continue

      const localOverlapStart = dayjs(overlapStart).tz('Asia/Ho_Chi_Minh')
      const localOverlapEnd = dayjs(overlapEnd).tz('Asia/Ho_Chi_Minh')
      const overlapStartTrunc = localOverlapStart.startOf('minute')
      const overlapEndTrunc = localOverlapEnd.startOf('minute')
      const billableMinutes = Math.max(0, overlapEndTrunc.diff(overlapStartTrunc, 'minute'))
      if (billableMinutes <= 0) continue

      const overlapHoursRounded = Math.round((billableMinutes / 60) * 100) / 100

      const slotServiceFee = (billableMinutes / 60) * priceEntry.price

      const startTimeStr = overlapStartTrunc.format('HH:mm')
      const endTimeStr = overlapEndTrunc.format('HH:mm')

      const description = `Phi dich vu thu am\n(${startTimeStr}-${endTimeStr})`

      timeSlotItems.push({
        description,
        quantity: overlapHoursRounded,
        price: priceEntry.price,
        totalPrice: slotServiceFee,
        sourceLineRef: `room:${timeSlotItems.length}`,
        revenueCategory: RevenueCategory.SERVICE_ROOM,
        classificationSource: 'ROOM_RULE',
        inventoryTracked: false
      })
    }

    // Thêm các mục F&B từ order vào items nếu có (từng dòng — có thể trùng món khác note/option)
    if (order && order.order) {
      const fnbNorm = normalizeFnbOrder(order.order)
      for (const line of collapsePlainOrderLines(fnbNorm.lines)) {
        const menuItem = await this.findMenuItemById(line.itemId, menu)

        if (menuItem) {
          let price = this.parsePrice(menuItem.price)
          if (effectiveRoomType === RoomType.BoardGame && line.selections?.length) {
            const product = await fnbMenuItemService.getMenuItemById(line.itemId)
            if (product) price += boardOptionPrice(await resolveEffectiveCustomizationGroups(product), line.selections)
          }
          if (price === 0) {
            console.error(`Invalid price for menu item ${menuItem.name}: ${menuItem.price}`)
            continue
          }
          const quantity = line.quantity
          const totalPrice = quantity * price
          const extra = [line.note?.trim(), line.selections?.map((s) => `${s.groupKey}:${s.optionKey}`).join(', ')]
            .filter(Boolean)
            .join(' · ')
          const description = extra ? `${menuItem.name} (${extra})` : menuItem.name
          const catalogItem = await fnbMenuItemService.getMenuItemById(line.itemId)
          timeSlotItems.push({
            description,
            quantity,
            price,
            totalPrice,
            productId: line.itemId,
            sourceLineRef: `fnb:${line.lineId || `${line.itemId}:${timeSlotItems.length}`}`,
            revenueCategory: catalogItem?.revenueCategory,
            classificationSource: catalogItem ? 'PRODUCT_SNAPSHOT' : undefined,
            inventoryTracked: catalogItem?.inventoryTracked
          })
        }
      }
    }

    // Gift từ schedule (đã được claim)
    const scheduleGift = schedule.gift && schedule.gift.status === 'claimed' ? schedule.gift : undefined

    // Nếu gift là snacks/drinks thì hiển thị line 0đ
    if (scheduleGift && scheduleGift.type === 'snacks_drinks' && scheduleGift.items) {
      for (const giftItem of scheduleGift.items) {
        timeSlotItems.push({
          description: `Gift - ${giftItem.name}`,
          quantity: giftItem.quantity,
          price: 0,
          totalPrice: 0
        })
      }
    }

    // Quà streak đã phát trên schedule → line 0đ (không tính vào subtotal)
    for (const line of buildStreakGiftBillLines(schedule.streakGifts)) {
      timeSlotItems.push(line)
    }

    // Only a staff-confirmed schedule snapshot is eligible, never the quiz result itself.
    if (schedule.quizGift) {
      schedule.quizGift.items.forEach((item, index) => timeSlotItems.push({
        description: `Quà quiz - ${item.name}`,
        quantity: item.quantity,
        price: 0,
        totalPrice: 0,
        productId: item.menuItemId,
        sourceLineRef: `quiz:${schedule.quizGift!.attemptId}:${index}`,
        inventoryTracked: false
      }))
    }

    // Lấy thông tin promotion: ưu tiên promotionId từ request, fallback từ schedule đã lưu lúc booked
    let activePromotion = undefined
    const effectivePromotionId = promotionId || schedule.promotionId?.toString()
    if (effectivePromotionId) {
      const promotion = await databaseService.promotions.findOne({ _id: new ObjectId(effectivePromotionId) })
      if (promotion) {
        activePromotion = promotion
      }
    }

    // Áp dụng khuyến mãi (có thể cộng dồn với gift)
    let shouldApplyPromotion = false
    const giftType = scheduleGift?.type
    const isGiftPercent = giftType === 'discount_percentage' || giftType === 'discount'
    const isGiftAmount = giftType === 'discount_amount'
    const giftDiscountPercent = isGiftPercent ? scheduleGift?.discountPercentage || 0 : 0
    const giftDiscountFixed = isGiftAmount ? scheduleGift?.discountAmount || 0 : 0
    let giftDiscountAmount = 0

    if (activePromotion) {
      // Kiểm tra xem promotion có áp dụng cho phòng này không
      const appliesTo = Array.isArray(activePromotion.appliesTo)
        ? activePromotion.appliesTo[0]?.toLowerCase()
        : activePromotion.appliesTo?.toLowerCase()

      // For all items
      if (appliesTo === 'all' || appliesTo === 'sing') {
        shouldApplyPromotion = true
      }
      // For specific room
      else if (appliesTo === 'room' && room?._id) {
        const appliesToRooms = Array.isArray(activePromotion.appliesTo)
          ? activePromotion.appliesTo
          : [activePromotion.appliesTo]

        const roomIdStr = room._id.toString()
        shouldApplyPromotion = appliesToRooms.some((room) => room === roomIdStr)
      }
      // For specific room type
      else if (appliesTo === 'room_type' && effectiveRoomType) {
        const appliesToRoomTypes = Array.isArray(activePromotion.appliesTo)
          ? activePromotion.appliesTo
          : [activePromotion.appliesTo]

        const roomTypeIdStr = effectiveRoomType.toString()
        shouldApplyPromotion = appliesToRoomTypes.some((type) => type === roomTypeIdStr)
      }

      if (shouldApplyPromotion) {
        // Thêm thông tin promotion vào từng item để hiển thị (bỏ qua line 0đ quà tặng)
        for (let i = 0; i < timeSlotItems.length; i++) {
          if (timeSlotItems[i].price === 0 && timeSlotItems[i].totalPrice === 0) continue
          if (appliesTo === 'sing' && !timeSlotItems[i].sourceLineRef?.startsWith('room:')) continue
          timeSlotItems[i].discountPercentage = activePromotion.discountPercentage
          timeSlotItems[i].discountName = activePromotion.name
        }
      }
    }

    // Tính tổng tiền từ các mục đã được làm tròn
    let subtotal = timeSlotItems.reduce((acc, item) => {
      return acc + item.totalPrice
    }, 0)

    if (giftDiscountPercent > 0) {
      giftDiscountAmount = (subtotal * giftDiscountPercent) / 100
    }
    if (giftDiscountFixed > 0) {
      giftDiscountAmount += giftDiscountFixed
    }

    let discountAmount = 0
    if (activePromotion && shouldApplyPromotion) {
      const promotionSubtotal = timeSlotItems.reduce(
        (sum, item) => sum + (item.discountName === activePromotion.name ? item.totalPrice : 0), 0
      )
      discountAmount = (promotionSubtotal * activePromotion.discountPercentage) / 100
    }

    // Membership: 1 nguồn duy nhất — phone request hoặc schedule.customerPhone
    const membershipService = require('./membership.service').default
    const resolvedPhoneRaw = customerPhone || schedule.customerPhone
    const resolvedPhone = resolvedPhoneRaw
      ? normalizeVietnamPhone(String(resolvedPhoneRaw)) || String(resolvedPhoneRaw).trim()
      : undefined

    let membershipInfo: IBill['membership'] | undefined
    let membershipDiscountAmount = 0

    if (resolvedPhone) {
      const resolved = await membershipService.resolveMembershipByPhone(resolvedPhone)
      if (resolved.found && resolved.user) {
        const tierDiscount = resolved.tierDiscount
        const streakBlocksTierPercentage = Boolean(
          tierDiscount?.discountPercentage && tierDiscount.discountPercentage > 0 &&
          Array.isArray(schedule.streakGifts) && schedule.streakGifts.length > 0
        )
        if (!streakBlocksTierPercentage && tierDiscount?.discountPercentage && tierDiscount.discountPercentage > 0) {
          membershipDiscountAmount = (subtotal * tierDiscount.discountPercentage) / 100
        } else if (!tierDiscount?.discountPercentage && tierDiscount?.discountAmount && tierDiscount.discountAmount > 0) {
          membershipDiscountAmount = tierDiscount.discountAmount
        }

        membershipInfo = {
          found: true,
          phone: resolved.phone,
          userId: resolved.user.userId,
          name: resolved.user.name,
          tier: resolved.user.tier,
          discountPercentage: streakBlocksTierPercentage ? undefined : tierDiscount?.discountPercentage,
          discountAmount: streakBlocksTierPercentage ? undefined : tierDiscount?.discountAmount,
          note: streakBlocksTierPercentage
            ? 'Không áp dụng giảm giá theo hạng khi đã phát quà streak'
            : tierDiscount?.note,
          reason: streakBlocksTierPercentage
            ? 'Không áp dụng giảm giá theo hạng khi đã phát quà streak'
            : !tierDiscount ? 'Hạng chưa có quyền lợi discount trong config' : undefined
        }
      } else {
        membershipInfo = {
          found: false,
          phone: resolved.phone,
          reason: resolved.reason
        }
      }
    }

    const totalAmount = Math.max(
      Math.floor((subtotal - discountAmount - giftDiscountAmount - membershipDiscountAmount) / 1000) * 1000,
      0
    )

    let bill: CheckoutBillData = {
      scheduleId: schedule._id,
      roomId: schedule.roomId,
      roomType: effectiveRoomType,
      startTime: startTime, // Sử dụng startTime đã điều chỉnh
      endTime: validatedEndTime,
      createdAt: new Date(),
      createdBy: schedule.createdBy,
      note: schedule.note,
      customerPhone: resolvedPhone || undefined,
      userId: membershipInfo?.userId,
      items: timeSlotItems.map((item) => ({
        description: item.description,
        price: item.price,
        quantity: typeof item.quantity === 'number' ? parseFloat(item.quantity.toFixed(2)) : item.quantity, // Đảm bảo hiển thị đúng 2 chữ số thập phân
        discountPercentage: item.discountPercentage,
        discountName: item.discountName,
        isStreakGift: item.isStreakGift,
        streakCount: item.streakCount,
        productId: item.productId,
        sourceLineRef: item.sourceLineRef,
        revenueCategory: item.revenueCategory,
        classificationSource: item.classificationSource,
        inventoryTracked: item.inventoryTracked,
        grossAmount: Math.round(item.totalPrice)
      })),
      totalAmount, // ĐÃ SỬA: tổng tiền đã trừ discount
      promotionDiscountAmount: activePromotion ? discountAmount : undefined,
      giftDiscountAmount: giftDiscountAmount > 0 ? giftDiscountAmount : undefined,
      membershipDiscountAmount: membershipDiscountAmount > 0 ? membershipDiscountAmount : undefined,
      membership: membershipInfo,
      paymentMethod: normalizePaymentMethod(paymentMethod),
      activePromotion: activePromotion
        ? {
            name: activePromotion.name,
            discountPercentage: activePromotion.discountPercentage,
            appliesTo: activePromotion.appliesTo
          }
        : undefined,
      promotionId: activePromotion ? effectivePromotionId : undefined,
      quizGift: schedule.quizGift,
      gift: scheduleGift
        ? {
            giftId: scheduleGift.giftId,
            name: scheduleGift.name,
            type: scheduleGift.type,
            discountPercentage: scheduleGift.discountPercentage,
            discountAmount: scheduleGift.discountAmount,
            items: scheduleGift.items
          }
        : undefined,
      streakGifts: Array.isArray(schedule.streakGifts)
        ? schedule.streakGifts.map((served) => ({
            streakCount: Number(served.streakCount),
            itemCount: Number(served.itemCount) || (served.items?.length ?? 0),
            items: (served.items || []).map((item) => ({
              itemId: item.itemId?.toString?.() ?? String(item.itemId),
              name: item.name,
              category: item.category,
              quantity: item.quantity
            }))
          }))
        : undefined,
      actualEndTime: rawActualEndTime ? validatedEndTime : undefined,
      actualStartTime: rawActualStartTime ? startTime : undefined,
      // Thêm thông tin FNB order vào bill
      fnbOrder: order
        ? (() => {
            const fnbNorm = normalizeFnbOrder(order.order)
            const lines = collapsePlainOrderLines(fnbNorm.lines)
            const maps = aggregateLinesToLegacyMaps({ lines })
            return {
              lines,
              drinks: maps.drinks,
              snacks: maps.snacks,
              completedAt: (order as any).completedAt,
              completedBy: (order as any).completedBy
            }
          })()
        : undefined
    }

    if (birthdaySelection !== undefined) {
      const config = await membershipService.getConfig()
      bill = {
        ...(await birthdayBenefitService.apply(
          { ...bill, totalAmount: Math.max(0, subtotal - discountAmount - giftDiscountAmount - membershipDiscountAmount) },
          birthdaySelection,
          config.birthday,
          birthdayActor || ''
        )),
        promotionId: bill.promotionId,
        birthdaySelection
      }
    }

    // Tự động lưu order vào history nếu có order và chưa có trong history
    if (order && order.order) {
      try {
        // Kiểm tra xem order đã có trong history chưa
        const existingHistory = await fnbOrderService.getOrderHistoryByRoomSchedule(scheduleId)
        const orderExistsInHistory = existingHistory.some(
          (historyOrder) => JSON.stringify(historyOrder.order) === JSON.stringify(order.order)
        )

        if (!orderExistsInHistory) {
          await fnbOrderService.saveOrderHistory(
            scheduleId,
            order.order,
            'system',
            bill.invoiceCode // Sử dụng invoiceCode làm billId
          )
        }
      } catch (error) {
        console.error('Lỗi khi lưu order vào history:', error)
        // Không fail toàn bộ request nếu chỉ lỗi lưu history
      }
    }

    // Không cần làm tròn nữa vì đã làm tròn từng item rồi
    // bill.totalAmount = Math.floor(bill.totalAmount / 1000) * 1000

    // Thêm mã hóa đơn nếu chưa có
    if (!bill.invoiceCode) {
      bill.invoiceCode = this.generateInvoiceCode()
    }

    return bill
  }

  // Quản lý queue in để tránh conflict
  private async managePrintQueue<T>(printFunction: () => Promise<T>): Promise<T> {
    return new Promise((resolve, reject) => {
      this.printQueue.push(async () => {
        try {
          // Kiểm tra thời gian từ lần in cuối
          const currentTime = Date.now()
          const timeSinceLastPrint = currentTime - this.lastPrintTime
          const minCooldown = 3000 // 3 giây giữa các lần in

          if (timeSinceLastPrint < minCooldown) {
            const waitTime = minCooldown - timeSinceLastPrint
            await new Promise((resolve) => setTimeout(resolve, waitTime))
          }

          this.isPrinting = true

          const result = await printFunction()

          this.lastPrintTime = Date.now()
          this.isPrinting = false
          resolve(result)
        } catch (error) {
          this.isPrinting = false
          console.error('Loi khi in:', error)
          reject(error)
        } finally {
          // Xử lý job tiếp theo trong queue
          this.processNextInQueue()
        }
      })

      // Nếu không đang in, xử lý ngay
      if (!this.isPrinting) {
        this.processNextInQueue()
      }
    })
  }

  private async processNextInQueue() {
    if (this.printQueue.length > 0 && !this.isPrinting) {
      const nextJob = this.printQueue.shift()
      if (nextJob) {
        await nextJob()
      }
    }
  }

  /**
   * Helper method để gọi API in qua Socket.IO
   */
  private async printViaAPI(billData: IBill): Promise<any> {
    try {
      const apiUrl = process.env.HTTP_API_URL?.trim()
      const printerId = process.env.PRINTER_ID?.trim()
      let printUrl: URL
      try {
        printUrl = new URL(`${apiUrl?.replace(/\/+$/, '')}/print`)
        if (!['http:', 'https:'].includes(printUrl.protocol)) throw new Error('Unsupported protocol')
      } catch {
        throw new ErrorWithStatus({
          status: 503,
          code: 'PRINT_API_NOT_CONFIGURED',
          message: 'Chưa cấu hình địa chỉ dịch vụ in hợp lệ (HTTP_API_URL). Chưa gửi lệnh in.'
        })
      }
      if (!printerId) {
        throw new ErrorWithStatus({
          status: 503,
          code: 'PRINTER_NOT_CONFIGURED',
          message: 'Chưa cấu hình máy in (PRINTER_ID). Chưa gửi lệnh in.'
        })
      }
      const billContent = await this.getBillText(billData)
      // Gọi API in
      const response = await axios.post(
        printUrl.toString(),
        {
          printerId,
          content: billContent
        },
        {
          headers: { 'Content-Type': 'application/json' }
        }
      )

      return response.data
    } catch (error) {
      console.error('Error calling print API:', error)
      throw error
    }
  }

  /**
   * In hóa đơn (phương thức mới sử dụng Socket.IO)
   */
  async printBill(billData: IBill): Promise<IBill> {
    try {
      // Lưu lại thời gian bắt đầu và kết thúc chính xác khi in hóa đơn
      const exactStartTime = billData.actualStartTime || billData.startTime
      const exactEndTime = billData.endTime || new Date()

      const invoiceCode = billData.invoiceCode || this.generateInvoiceCode()

      // SỬ DỤNG TRỰC TIẾP billData thay vì tạo bill object mới
      const bill: IBill = {
        ...billData,
        _id: new ObjectId(),
        scheduleId: new ObjectId(billData.scheduleId),
        roomId: new ObjectId(billData.roomId),
        createdAt: new Date(),
        actualEndTime: exactEndTime,
        actualStartTime: exactStartTime,
        invoiceCode
      }

      // Gọi API in qua Socket.IO
      await this.printViaAPI(bill)

      // Lưu vào transaction history
      this.transactionHistory.push(bill)

      return bill
    } catch (error) {
      console.error('Lỗi khi in hóa đơn:', error)
      throw error
    }
  }

  /**
   * Mặc định trọn ngày VN; rangeMode=exact giữ nguyên hai instant ISO theo [start, end).
   */
  async getRevenueByDateRange(
    startDate: string,
    endDate: string,
    viewerUserId?: string,
    rangeMode?: string
  ): Promise<{
    totalRevenue: number
    serviceRoomRevenue: number
    fnbRevenue: number
    byCategory: RevenueCategoryTotals
    bills: Array<IBill & { revenueBreakdown: RevenueCategoryTotals }>
    startDate: Date
    endDate: Date
  }> {
    try {
      if (rangeMode !== undefined && rangeMode !== 'exact') {
        throw new ErrorWithStatus({ message: 'rangeMode không hợp lệ.', status: HTTP_STATUS_CODE.BAD_REQUEST })
      }
      const { start, end } =
        rangeMode === 'exact'
          ? this.parseExactRevenueRange(startDate, endDate)
          : this.parseInclusiveVnDayRange(startDate, endDate)
      return await this.aggregateRevenueInStartTimeRange(start, end, viewerUserId, { exclusiveEnd: rangeMode === 'exact' })
    } catch (error) {
      console.error('[DOANH THU] Lỗi khi tính doanh thu:', error)
      throw error
    }
  }

  /** Danh sách bill đã áp dụng quà membership (F&B hoặc giảm giá). */
  async getGiftAppliedBills(params: {
    page: number
    limit: number
    startDate?: string
    endDate?: string
    kind?: 'all' | 'fnb' | 'discount'
    source?: 'all' | 'membership' | 'gift' | 'streak' | 'birthday'
    search?: string
  }) {
    const page = Math.max(1, params.page)
    const limit = Math.min(100, Math.max(1, params.limit))
    const filter: any = {
      $and: [
        {
          $or: [
            { 'gift.type': { $exists: true } },
            { giftDiscountAmount: { $gt: 0 } },
            { membershipDiscountAmount: { $gt: 0 } },
            { 'streakGifts.0': { $exists: true } },
            { 'birthday.usageKey': { $exists: true } }
          ]
        }
      ]
    }

    if (params.startDate || params.endDate) {
      const start = params.startDate ? dayjs(params.startDate).startOf('day').toDate() : new Date(0)
      const end = params.endDate ? dayjs(params.endDate).endOf('day').toDate() : new Date()
      if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) throw new Error('Định dạng ngày không hợp lệ')
      filter.$and.push({
        $or: [
          { endTime: { $gte: start, $lte: end } },
          { actualEndTime: { $gte: start, $lte: end } },
          { createdAt: { $gte: start, $lte: end } }
        ]
      })
    }

    if (params.search?.trim()) {
      const escaped = params.search.trim().replace(/[.*+?^${}()|[\\]\\\\]/g, '\\\\$&')
      const regex = new RegExp(escaped, 'i')
      filter.$and.push({
        $or: [
          { invoiceCode: regex },
          { customerPhone: regex },
          { 'membership.phone': regex },
          { 'membership.name': regex }
        ]
      })
    }

    const allBills = await databaseService.bills.find(filter).sort({ endTime: -1, createdAt: -1 }).toArray()
    const classify = (
      bill: any
    ): {
      kind: 'fnb' | 'discount'
      source: 'membership' | 'gift' | 'streak' | 'birthday'
      label: string
      reason: string
      value?: number
    } | null => {
      const type = bill.gift?.type
      if (bill.birthday) return {
        kind: bill.birthday.discountAmount > 0 ? 'discount' : 'fnb',
        source: 'birthday',
        label: `Sinh nhật: giảm ${bill.birthday.discountPercentage}% + ${bill.birthday.itemCount} phần nước`,
        value: bill.birthday.discountAmount,
        reason: bill.birthday.items.map((item: { name: string; quantity: number }) => `${item.name} ×${item.quantity}`).join(', ')
      }
      if (bill.streakGifts?.length) {
        const milestones = bill.streakGifts.map((gift: any) => `${gift.streakCount} lần`).join(', ')
        return {
          kind: 'fnb',
          source: 'streak',
          label: 'Quà streak',
          reason: `Đạt streak ${milestones}`,
          value: bill.giftDiscountAmount || 0
        }
      }
      if (type === 'fnb_menu' || type === 'fnb_menu_item' || type === 'fnb_discount_amount') {
        return {
          kind: 'fnb',
          source: 'gift',
          label: bill.gift?.name || 'Quà F&B',
          reason: bill.gift?.name || 'Được tặng theo quà membership',
          value: bill.gift?.discountAmount
        }
      }
      if (type === 'discount_percentage' || type === 'discount') {
        return {
          kind: 'discount',
          source: 'gift',
          label: bill.gift?.name || 'Giảm phần trăm',
          reason: bill.gift?.name || `Giảm ${bill.gift?.discountPercentage || 0}% từ quà membership`,
          value: bill.gift?.discountPercentage
        }
      }
      if (type === 'discount_amount') {
        return {
          kind: 'discount',
          source: 'gift',
          label: bill.gift?.name || 'Giảm số tiền',
          reason: bill.gift?.name || `Giảm ${bill.gift?.discountAmount || 0}đ từ quà membership`,
          value: bill.gift?.discountAmount
        }
      }
      if (
        (bill.membershipDiscountAmount || 0) > 0 ||
        (bill.membership?.discountAmount || 0) > 0 ||
        (bill.membership?.discountPercentage || 0) > 0
      ) {
        return {
          kind: 'discount',
          source: 'membership',
          label: bill.membership?.note || 'Giảm membership',
          reason:
            bill.membership?.note ||
            `Ưu đãi hạng ${bill.membership?.tier || 'member'}${bill.membership?.discountPercentage ? ` - ${bill.membership.discountPercentage}%` : ''}`,
          value: bill.membership?.discountPercentage || bill.membership?.discountAmount
        }
      }
      if ((bill.giftDiscountAmount || 0) > 0)
        return {
          kind: 'discount',
          source: 'gift',
          label: 'Giảm từ quà tặng',
          reason: 'Được giảm theo quà membership',
          value: bill.giftDiscountAmount
        }
      return null
    }

    const enriched = allBills
      .map((bill: any) => ({ bill, classification: classify(bill) }))
      .filter(
        ({ bill, classification }) =>
          classification &&
          (params.kind === undefined || params.kind === 'all' || classification.kind === params.kind || (bill.birthday && ((params.kind === 'fnb' && bill.birthday.itemCount > 0) || (params.kind === 'discount' && bill.birthday.discountAmount > 0)))) &&
          (params.source === undefined || params.source === 'all' || classification.source === params.source)
      )
    const totalCount = enriched.length
    const pageItems = enriched.slice((page - 1) * limit, page * limit)
    const roomIds = pageItems
      .map(({ bill }) => bill.roomId)
      .filter(Boolean)
      .map((id: any) => (id instanceof ObjectId ? id : new ObjectId(id)))
    const rooms = roomIds.length ? await databaseService.rooms.find({ _id: { $in: roomIds } }).toArray() : []
    const roomMap = new Map(rooms.map((room: any) => [room._id.toString(), room.roomName || 'Không rõ phòng']))

    return {
      items: pageItems.map(({ bill, classification }) => ({
        _id: bill._id?.toString(),
        invoiceCode: bill.invoiceCode || 'N/A',
        roomName: roomMap.get(bill.roomId?.toString()) || 'Không rõ phòng',
        customerName: bill.membership?.name || '',
        customerPhone: bill.customerPhone || bill.membership?.phone || '',
        memberTier: bill.membership?.tier,
        appliedKind: classification!.kind,
        appliedSource: classification!.source,
        giftName: classification!.label,
        giftValue: classification!.value,
        appliedReason: classification!.reason,
        streakGifts: bill.streakGifts || [],
        birthday: bill.birthday,
        giftDiscountAmount: bill.giftDiscountAmount || 0,
        membershipDiscountAmount: bill.membershipDiscountAmount || 0,
        totalAmount: bill.totalAmount,
        endTime: bill.actualEndTime || bill.endTime || bill.createdAt,
        completedBy: bill.completedBy
      })),
      summary: {
        totalBills: totalCount,
        fnbBills: enriched.filter(({ classification }) => classification?.kind === 'fnb').length,
        discountBills: enriched.filter(({ classification }) => classification?.kind === 'discount').length,
        membershipBills: enriched.filter(({ classification }) => classification?.source === 'membership').length,
        giftBills: enriched.filter(({ classification }) => classification?.source === 'gift').length,
        streakBills: enriched.filter(({ classification }) => classification?.source === 'streak').length,
        birthdayBills: enriched.filter(({ bill }) => !!bill.birthday).length,
        totalBirthdayDiscountAmount: enriched.reduce((sum, { bill }) => sum + (bill.birthday?.discountAmount || 0), 0),
        totalGiftDiscountAmount: enriched.reduce((sum, { bill }) => sum + (bill.giftDiscountAmount || 0), 0),
        totalMembershipDiscountAmount: enriched.reduce((sum, { bill }) => sum + (bill.membershipDiscountAmount || 0), 0)
      },
      pagination: { page, limit, total: totalCount, totalPages: Math.ceil(totalCount / limit) }
    }
  }

  /**
   * Tạo key duy nhất cho một hóa đơn dựa trên các thông tin chính
   * @private
   * @param bill - Hóa đơn cần tạo key
   * @returns key duy nhất cho hóa đơn
   */
  private getBillUniqueKey(bill: IBill): string {
    // Tạo hash string từ các mục trong hóa đơn
    const itemsHash = bill.items
      .map((item) => `${item.description}:${item.quantity}:${item.price}`)
      .sort()
      .join('|')

    return `${bill.scheduleId}-${bill.roomId}-${new Date(bill.startTime).getTime()}-${new Date(bill.endTime).getTime()}-${bill.totalAmount}-${itemsHash}`
  }

  /**
   * Dọn dẹp hóa đơn trùng lặp trong cơ sở dữ liệu
   * @param dateString Ngày cần dọn dẹp (ISO string)
   * @returns Số lượng hóa đơn trùng lặp đã xóa
   */
  async cleanDuplicateBills(dateString?: string): Promise<{
    removedCount: number
    beforeCount: number
    afterCount: number
  }> {
    try {
      let startDate: Date, endDate: Date

      if (dateString) {
        // Nếu có ngày cụ thể, chỉ xóa trong ngày đó
        const date = dayjs(dateString).tz('Asia/Ho_Chi_Minh')
        startDate = date.startOf('day').toDate()
        endDate = date.endOf('day').toDate()
      } else {
        // Mặc định, xóa tất cả hóa đơn trùng lặp (lấy ngày sớm nhất và muộn nhất)
        const earliestBill = await databaseService.bills.findOne({}, { sort: { createdAt: 1 } })
        const latestBill = await databaseService.bills.findOne({}, { sort: { createdAt: -1 } })

        if (!earliestBill || !latestBill) {
          return { removedCount: 0, beforeCount: 0, afterCount: 0 }
        }

        startDate = earliestBill.createdAt
        endDate = latestBill.createdAt
      }

      // Tìm tất cả hóa đơn trong khoảng thời gian
      const bills = await databaseService.bills
        .find({
          createdAt: {
            $gte: startDate,
            $lte: endDate
          }
        })
        .toArray()

      const beforeCount = bills.length

      if (bills.length === 0) {
        return { removedCount: 0, beforeCount: 0, afterCount: 0 }
      }

      // Nhóm hóa đơn theo key duy nhất
      const billGroups = new Map<string, IBill[]>()

      bills.forEach((bill) => {
        const key = this.getBillUniqueKey(bill)
        if (!billGroups.has(key)) {
          billGroups.set(key, [])
        }
        billGroups.get(key)!.push(bill)
      })

      // Tìm các hóa đơn trùng lặp (có hơn 1 hóa đơn với cùng key)
      const duplicateBillIds: ObjectId[] = []

      billGroups.forEach((group) => {
        if (group.length > 1) {
          // Sắp xếp theo createdAt để giữ lại hóa đơn mới nhất
          group.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())

          // Lấy tất cả IDs ngoại trừ cái đầu tiên (mới nhất)
          const duplicateIds = group.slice(1).map((bill) => bill._id!)
          duplicateBillIds.push(...duplicateIds)
        }
      })

      // Xóa các hóa đơn trùng lặp
      if (duplicateBillIds.length > 0) {
        const result = await databaseService.bills.deleteMany({
          _id: { $in: duplicateBillIds },
          birthday: { $exists: false }
        })

        const afterCount = beforeCount - result.deletedCount

        return {
          removedCount: result.deletedCount,
          beforeCount,
          afterCount
        }
      }

      return {
        removedCount: 0,
        beforeCount,
        afterCount: beforeCount
      }
    } catch (error) {
      console.error('Lỗi khi dọn dẹp hóa đơn trùng lặp:', error)
      throw error
    }
  }

  /**
   * Dọn dẹp hóa đơn từ lịch đặt phòng chưa hoàn thành
   * @returns Kết quả dọn dẹp
   */
  async cleanUpNonFinishedBills(): Promise<{
    removedCount: number
    beforeCount: number
    afterCount: number
  }> {
    try {
      // Lấy tất cả hóa đơn
      const allBills = await databaseService.bills.find({}).toArray()
      const beforeCount = allBills.length

      // Lấy tất cả lịch đặt phòng đã hoàn thành
      const finishedSchedules = await databaseService.roomSchedule
        .find({
          status: RoomScheduleStatus.Finished
        })
        .toArray()

      // Tạo map của các ID lịch đã hoàn thành để tra cứu nhanh
      const finishedScheduleIds = new Set(finishedSchedules.map((schedule) => schedule._id.toString()))

      // Tìm các hóa đơn từ lịch chưa hoàn thành
      const billsToRemove = allBills.filter((bill) => !finishedScheduleIds.has(bill.scheduleId.toString()))

      if (billsToRemove.length === 0) {
        return {
          removedCount: 0,
          beforeCount,
          afterCount: beforeCount
        }
      }

      // Lấy các ID hóa đơn cần xóa
      const billIdsToRemove = billsToRemove.map((bill) => bill._id)

      // Xóa các hóa đơn thuộc về lịch chưa hoàn thành
      const result = await databaseService.bills.deleteMany({
        _id: { $in: billIdsToRemove },
        birthday: { $exists: false }
      })

      const afterCount = beforeCount - result.deletedCount

      return {
        removedCount: result.deletedCount,
        beforeCount,
        afterCount
      }
    } catch (error) {
      console.error('Lỗi khi dọn dẹp hóa đơn từ lịch chưa hoàn thành:', error)
      throw error
    }
  }

  // Tạo nội dung hóa đơn dạng text
  public async getBillText(bill: IBill): Promise<string> {
    const room = await databaseService.rooms.findOne({ _id: new ObjectId(bill.roomId) })
    const schedule = bill.roomType ? null : await databaseService.roomSchedule.findOne({ _id: new ObjectId(bill.scheduleId) })
    const roomType = String(bill.roomType ?? schedule?.roomType ?? '').trim().toLowerCase()
    const printedRoomLabel: Record<string, string> = { small: 'Box S', medium: 'Box S', large: 'Box L', dorm: 'Dorm' }
    const printer = new TextPrinter()

    printer
      .font('a')
      .align('ct')
      .style('b')
      .size(1, 1)
      .text('Jozo Music Box')
      .text('HOA DON THANH TOAN')
      .style('b')
      .size(0, 0)
      .text('--------------------------------------------')
      .text(`Ma HD: ${bill.invoiceCode || 'N/A'}`)
      .text(`${room?.roomName || 'Khong xac dinh'}`)
      .align('lt')
      .text(`Ngay: ${dayjs(ensureVNTimezone(bill.createdAt)).format('DD/MM/YYYY')}`)

    // Hiển thị thời gian với ngày nếu session đi qua nhiều ngày
    const startDateStr = dayjs(bill.startTime).tz('Asia/Ho_Chi_Minh').format('DD/MM')
    const endDateStr = dayjs(bill.endTime).tz('Asia/Ho_Chi_Minh').format('DD/MM')

    if (startDateStr === endDateStr) {
      printer
        .text(`Gio bat dau: ${dayjs(bill.startTime).tz('Asia/Ho_Chi_Minh').format('HH:mm')}`)
        .text(`Gio ket thuc: ${dayjs(bill.endTime).tz('Asia/Ho_Chi_Minh').format('HH:mm')}`)
    } else {
      printer.text(
        `Gio: ${dayjs(bill.startTime).tz('Asia/Ho_Chi_Minh').format('DD/MM HH:mm')} - ${dayjs(bill.endTime).tz('Asia/Ho_Chi_Minh').format('DD/MM HH:mm')}`
      )
    }

    const billStartTrunc = dayjs(bill.startTime).tz('Asia/Ho_Chi_Minh').startOf('minute')
    const billEndTrunc = dayjs(bill.endTime).tz('Asia/Ho_Chi_Minh').startOf('minute')
    const totalDurationMinutes = Math.max(0, billEndTrunc.diff(billStartTrunc, 'minute'))
    const displayHours = Math.floor(totalDurationMinutes / 60)
    const displayMinutes = totalDurationMinutes % 60

    printer
      .text(`Tong gio su dung: ${displayHours} gio ${displayMinutes} phut`)
      .align('ct')
      .text('--------------------------------------------')
      .style('b')
      .text('CHI TIET DICH VU')
      .style('b')
      .text('--------------------------------------------')

    // Tạo header cho bảng với khoảng cách đều hơn
    const tableHeader = [
      { text: 'Dich vu', width: 0.45, align: 'left' },
      { text: 'SL', width: 0.15, align: 'center' },
      { text: 'Don gia', width: 0.2, align: 'right' },
      { text: 'T.Tien', width: 0.2, align: 'right' }
    ]

    printer.style('b').tableCustom(tableHeader)

    // In chi tiết từng mục; quà streak in riêng theo nhóm mốc (tránh lặp "Streak N")
    let streakGiftItems = bill.items.filter((item) => item.isStreakGift)
    // Fallback: bill cũ / thiếu flag → lấy từ streakGifts metadata
    if (streakGiftItems.length === 0 && Array.isArray(bill.streakGifts) && bill.streakGifts.length > 0) {
      streakGiftItems = buildStreakGiftBillLines(bill.streakGifts).map((line) => ({
        description: line.description,
        price: 0,
        quantity: line.quantity,
        isStreakGift: true,
        streakCount: line.streakCount
      }))
    }
    const streakDescriptions = new Set(streakGiftItems.map((i) => `${i.description}\0${i.quantity}`))
    const regularItems = bill.items.filter((item) => {
      if (item.isStreakGift) return false
      // Tránh in trùng khi fallback rebuild từ streakGifts
      if (item.price === 0 && streakDescriptions.has(`${item.description}\0${item.quantity}`)) return false
      // Bill cũ còn prefix "Streak N - ..."
      if (/^Streak(\s+\d+)?\s*-/i.test(item.description)) return false
      return true
    })

    regularItems.forEach((item) => {
      let description = item.description
      let quantity = item.quantity

      // Xử lý đặc biệt cho phí dịch vụ thu âm
      if (description.includes('Phi dich vu thu am')) {
        // Tách description thành tên dịch vụ và thời gian
        const [originalServiceName, timeRange] = description.split('\n')
        const serviceName = printedRoomLabel[roomType] ?? originalServiceName
        const timeStr = timeRange || ''

        // Định dạng số tiền để hiển thị gọn hơn
        const formattedPrice = item.price.toLocaleString('vi-VN')
        const rawTotal = quantity * item.price
        const formattedTotal = rawTotal.toLocaleString('vi-VN')

        // In dòng đầu với tên dịch vụ và các cột số liệu
        printer.style('b').tableCustom([
          { text: serviceName, width: 0.45, align: 'left' },
          { text: quantity.toString(), width: 0.15, align: 'center' },
          { text: formattedPrice, width: 0.2, align: 'right' },
          { text: formattedTotal, width: 0.2, align: 'right' }
        ])

        // In dòng thứ hai chỉ với thời gian, các cột còn lại để trống
        if (timeStr) {
          printer.style('b').tableCustom([
            { text: timeStr, width: 0.45, align: 'left' },
            { text: '', width: 0.15, align: 'center' },
            { text: '', width: 0.2, align: 'right' },
            { text: '', width: 0.2, align: 'right' }
          ])
        }

        return
      }

      // Loại bỏ dấu nếu là món ăn/đồ uống (không phải phí dịch vụ thu âm)
      description = removeVietnameseTones(description)

      // Tách mô tả và thông tin khuyến mãi nếu mô tả có chứa thông tin khuyến mãi
      const promotionMatch = description.match(/ \(Giam (\d+)% - (.*)\)$/)
      if (promotionMatch) {
        description = description.replace(/ \(Giam (\d+)% - (.*)\)$/, '')
      }

      const nameLines = wrapBillItemName(description, 21)

      const formattedPrice = item.price.toLocaleString('vi-VN')
      const rawTotal = item.quantity * item.price
      const formattedTotal = rawTotal.toLocaleString('vi-VN')

      // In dòng đầu tiên với tên (phần đầu), SL, Đơn giá, Thành tiền
      printer.tableCustom([
        { text: nameLines[0] || '', width: 0.45, align: 'left' },
        { text: quantity.toString(), width: 0.15, align: 'center' },
        { text: formattedPrice, width: 0.2, align: 'right' },
        { text: formattedTotal, width: 0.2, align: 'right' }
      ])
      // Nếu có nhiều dòng, in các dòng tiếp theo chỉ với tên, các cột còn lại để trống
      for (let i = 1; i < nameLines.length; i++) {
        printer.tableCustom([
          { text: nameLines[i], width: 0.45, align: 'left' },
          { text: '', width: 0.15, align: 'center' },
          { text: '', width: 0.2, align: 'right' },
          { text: '', width: 0.2, align: 'right' }
        ])
      }
    })

    // Quà streak: in như món thường (0đ), bold để dễ nhận; không header "QUA STREAK N"
    if (streakGiftItems.length > 0) {
      for (const item of streakGiftItems) {
        const nameLines = wrapBillItemName(removeVietnameseTones(item.description), 21)
        printer.style('b').tableCustom([
          { text: nameLines[0] || '', width: 0.45, align: 'left' },
          { text: String(item.quantity), width: 0.15, align: 'center' },
          { text: '0', width: 0.2, align: 'right' },
          { text: '0', width: 0.2, align: 'right' }
        ])
        for (let i = 1; i < nameLines.length; i++) {
          printer.style('b').tableCustom([
            { text: nameLines[i], width: 0.45, align: 'left' },
            { text: '', width: 0.15, align: 'center' },
            { text: '', width: 0.2, align: 'right' },
            { text: '', width: 0.2, align: 'right' }
          ])
        }
      }
    }

    // Hiển thị discount từ gift (discount_percentage hoặc discount_amount) - in thẳng hàng
    if (
      bill.gift &&
      (bill.gift.type === 'discount' ||
        bill.gift.type === 'discount_percentage' ||
        bill.gift.type === 'discount_amount')
    ) {
      let subtotalAmount = 0
      bill.items.forEach((item) => {
        const rawTotal = item.quantity * item.price
        subtotalAmount += rawTotal
      })

      const isPercentGift = bill.gift.type === 'discount' || bill.gift.type === 'discount_percentage'
      const computedGiftDiscount =
        bill.giftDiscountAmount !== undefined
          ? bill.giftDiscountAmount
          : isPercentGift && bill.gift.discountPercentage !== undefined
            ? (subtotalAmount * bill.gift.discountPercentage) / 100
            : bill.gift.discountAmount || 0

      const giftLabel =
        isPercentGift && bill.gift.discountPercentage !== undefined ? `Gift ${bill.gift.discountPercentage}%` : 'Gift'

      printer.tableCustom([
        { text: giftLabel, width: 0.45, align: 'left' },
        { text: '', width: 0.15, align: 'center' },
        { text: '', width: 0.2, align: 'right' },
        { text: `-${computedGiftDiscount.toLocaleString('vi-VN')}`, width: 0.2, align: 'right' }
      ])
    }

    if (bill.birthday) {
      printer.tableCustom([
        { text: `Sinh nhat ${bill.birthday.discountPercentage}%`, width: 0.45, align: 'left' },
        { text: '', width: 0.15, align: 'center' },
        { text: '', width: 0.2, align: 'right' },
        { text: `-${bill.birthday.discountAmount.toLocaleString('vi-VN')}`, width: 0.2, align: 'right' }
      ])
    }

    // Hiển thị discount membership tier
    if (bill.membershipDiscountAmount && bill.membershipDiscountAmount > 0) {
      const tierLabel = bill.membership?.tier
        ? bill.membership.discountPercentage
          ? `TV ${bill.membership.tier} ${bill.membership.discountPercentage}%`
          : `TV ${bill.membership.tier}`
        : 'Membership'
      printer.tableCustom([
        { text: tierLabel, width: 0.45, align: 'left' },
        { text: '', width: 0.15, align: 'center' },
        { text: '', width: 0.2, align: 'right' },
        { text: `-${bill.membershipDiscountAmount.toLocaleString('vi-VN')}`, width: 0.2, align: 'right' }
      ])
    }

    // Hiển thị discount từ activePromotion nếu có - in thẳng hàng
    if (bill.activePromotion) {
      let subtotalAmount = 0
      bill.items.forEach((item) => {
        const rawTotal = item.quantity * item.price
        subtotalAmount += rawTotal
      })

      const discountAmount = bill.promotionDiscountAmount ??
        (bill.activePromotion.appliesTo === 'all' ? (subtotalAmount * bill.activePromotion.discountPercentage) / 100 : undefined)

      printer.tableCustom([
        { text: 'Tong tien hang', width: 0.45, align: 'left' },
        { text: '', width: 0.15, align: 'center' },
        { text: '', width: 0.2, align: 'right' },
        { text: `${subtotalAmount.toLocaleString('vi-VN')}`, width: 0.2, align: 'right' }
      ])

      if (discountAmount !== undefined) printer.tableCustom([
        { text: `Discount ${bill.activePromotion.discountPercentage}%`, width: 0.45, align: 'left' },
        { text: '', width: 0.15, align: 'center' },
        { text: '', width: 0.2, align: 'right' },
        { text: `-${discountAmount.toLocaleString('vi-VN')}`, width: 0.2, align: 'right' }
      ])
    }

    printer
      .text('--------------------------------------------')
      .align('rt')
      .style('b')
      .text(`TONG CONG: ${bill.totalAmount.toLocaleString('vi-VN')} VND`)
      .align('lt')
      .style('normal')
      .text('--------------------------------------------')

    if (bill.paymentMethod) {
      const normalizedPaymentMethod = normalizePaymentMethod(bill.paymentMethod) || bill.paymentMethod
      const paymentMethods: { [key: string]: string } = {
        [PaymentMethod.Cash]: 'Tien mat',
        [PaymentMethod.BankTransfer]: 'Chuyen khoan'
      }
      const paymentMethodText = paymentMethods[normalizedPaymentMethod] || normalizedPaymentMethod
      printer.text(`Phuong thuc thanh toan: ${paymentMethodText}`)
    }

    printer
      .align('ct')
      .text('--------------------------------------------')
      .text('Cam on quy khach da su dung dich vu cua Jozo')
      .text('Hen gap lai quy khach!')
      .text('--------------------------------------------')
      .align('ct')
      .text('Dia chi: 30 Phan Trung, Tam Hiep, Bien Hoa')
      .text('Website: jozo.com.vn')
      .style('i')
      .text('Powered by Jozo')
      .style('normal')
      .feed(2)

    return printer.getText()
  }

  /**
   * Tìm menu item theo ID, tìm trong cả fnb_menu và fnb_menu_item collections
   */
  private async findMenuItemById(menuId: string, menu: any[]): Promise<{ name: string; price: number } | null> {
    // Tìm menu item chính trước
    let menuItem = menu.find((m) => m._id.toString() === menuId)

    if (menuItem) {
      // Nếu tìm thấy menu chính
      return {
        name: menuItem.name,
        price: menuItem.price
      }
    } else {
      // Nếu không tìm thấy menu chính, tìm trong fnb_menu_item collection
      const menuItemFromService = await fnbMenuItemService.getMenuItemById(menuId)
      if (menuItemFromService) {
        return {
          name: menuItemFromService.name,
          price: menuItemFromService.price
        }
      } else {
        // Nếu vẫn không tìm thấy, tìm trong variants của menu chính
        for (const menuItem of menu) {
          if (menuItem.variants && Array.isArray(menuItem.variants)) {
            const variant = menuItem.variants.find((v: any) => v.id === menuId)
            if (variant) {
              // Lấy tên product cha và tên variant
              return {
                name: `${menuItem.name} - ${variant.name}`,
                price: variant.price
              }
            }
          }
        }
      }
    }

    return null
  }

  /** Mã HĐ unique: #DDMMHHmmss + 3 ký tự random (tránh đụng khi 2 bill cùng phút). */
  private generateInvoiceCode(): string {
    return generateInvoiceCode()
  }

  /** Đảm bảo invoiceCode chưa tồn tại trên bills / rewardHistories. */
  private async ensureUniqueInvoiceCode(preferred?: string): Promise<string> {
    let code = preferred?.trim() || this.generateInvoiceCode()

    for (let attempt = 0; attempt < 8; attempt++) {
      const [existsInBills, existsInRewards] = await Promise.all([
        databaseService.bills.findOne({ invoiceCode: code }, { projection: { _id: 1 } }),
        databaseService.rewardHistories.findOne({ 'meta.invoiceCode': code }, { projection: { _id: 1 } })
      ])
      if (!existsInBills && !existsInRewards) return code
      code = this.generateInvoiceCode()
    }

    return `${this.generateInvoiceCode()}${Date.now().toString(36).slice(-2).toUpperCase()}`
  }

  /**
   * Chuyển đổi giá tiền từ nhiều định dạng khác nhau sang số
   * Ví dụ: "10.000" -> 10000, "10,000" -> 10000, 10 -> 10000
   */
  private parsePrice(price: string | number): number {
    if (typeof price === 'number') {
      // Nếu giá là số nhỏ (ví dụ: 10), nhân với 1000
      if (price < 1000) {
        return price * 1000
      }
      return price
    }

    // Xóa tất cả dấu chấm và phẩy, sau đó chuyển thành số
    const cleanPrice = price.replace(/[.,]/g, '')
    const numericPrice = Number(cleanPrice)

    if (isNaN(numericPrice)) {
      console.error(`Invalid price format: ${price}`)
      return 0
    }

    // Nếu giá là số nhỏ (ví dụ: 10), nhân với 1000
    if (numericPrice < 1000) {
      return numericPrice * 1000
    }

    return numericPrice
  }

  /**
   * So sánh thời gian chỉ tính đến giờ và phút, bỏ qua giây
   * @param time1 - Thời gian thứ nhất
   * @param time2 - Thời gian thứ hai
   * @returns true nếu time1 >= time2 (chỉ tính giờ và phút)
   */
  private compareTimeIgnoreSeconds(time1: Date, time2: Date): boolean {
    const t1 = dayjs(time1).tz('Asia/Ho_Chi_Minh')
    const t2 = dayjs(time2).tz('Asia/Ho_Chi_Minh')
    const time1Minutes = t1.hour() * 60 + t1.minute()
    const time2Minutes = t2.hour() * 60 + t2.minute()
    return time1Minutes >= time2Minutes
  }

  /**
   * Lưu bill vào database và tự động tích điểm membership
   * @param billData Bill data cần lưu
   * @returns Bill đã lưu và kết quả tích điểm
   */
  async saveBillWithMembership(billData: CheckoutBillData): Promise<{
    bill: IBill
    alreadySaved?: boolean
    membership: {
      success: boolean
      user?: any
      pointsEarned?: number
      error?: string
      skipped?: boolean
      reason?: string
    }
  }> {
    let releaseBoard: Awaited<ReturnType<typeof acquireBoardGate>> | undefined
    try {
      // Import membershipService ở đây để tránh circular dependency
      const membershipService = require('./membership.service').default

      // 1. Validate dữ liệu bill
      if (!billData.scheduleId || !billData.roomId) {
        throw new ErrorWithStatus({
          message: 'Missing required fields: scheduleId, roomId',
          status: HTTP_STATUS_CODE.BAD_REQUEST
        })
      }

      // A lost response/retry must recover the committed bill, not spend the annual turn twice.
      if (billData.birthdaySelection !== undefined) {
        const savedBirthday = await databaseService.bills.findOne({
          scheduleId: new ObjectId(billData.scheduleId), 'birthday.usageKey': { $exists: true }
        })
        if (savedBirthday) {
          return {
            bill: savedBirthday, alreadySaved: true,
            membership: {
              success: false, skipped: true, reason: 'Bill sinh nhật đã lưu trước đó.',
              error: savedBirthday.checkoutFollowUp?.status === 'pending' ? 'Bill đã lưu; membership cần đối soát.' : undefined
            }
          }
        }
      }

      // Không lưu bill snapshot khi vẫn còn order FNB chưa được admin xác nhận phục vụ.
      if (await hasPendingFnbOrderForSchedule(billData.scheduleId)) {
        throw new ErrorWithStatus({
          message: 'Vẫn còn order FNB đang chờ xác nhận phục vụ. Vui lòng xử lý order trước khi chốt bill.',
          status: HTTP_STATUS_CODE.CONFLICT
        })
      }


      // 2. Tạo / chuẩn hoá invoiceCode unique (tránh 2 bill cùng phút đụng mã → mất điểm)
      billData.invoiceCode = await this.ensureUniqueInvoiceCode(billData.invoiceCode)

      // 3. Kiểm tra xem invoiceCode đã được sử dụng để tích điểm chưa (tránh tích điểm trùng)
      const existingRewardHistory = await databaseService.rewardHistories.findOne({
        'meta.invoiceCode': billData.invoiceCode
      })

      if (existingRewardHistory) {
        console.warn(`Invoice ${billData.invoiceCode} đã được tích điểm rồi, bỏ qua tích điểm`)
      }

      // Lock by schedule before resolving its mutable room type. Separate tables never contend.
      releaseBoard = await acquireBoardGate(String(billData.scheduleId), 'checkout')
      const schedule = await databaseService.roomSchedule.findOne({
        _id: new ObjectId(billData.scheduleId)
      })

      if (schedule?.roomType === RoomType.BoardGame) {
        if (await databaseService.bills.findOne({ scheduleId: schedule._id })) {
          throw new ErrorWithStatus({ status: 409, message: 'Bàn đã chốt bill.' })
        }
        if ((await hasBoardPending(schedule._id)) || (await hasPendingFnbOrderForSchedule(billData.scheduleId))) {
          throw new ErrorWithStatus({ status: 409, message: 'Vui lòng xử lý đơn đang chờ trước khi chốt bàn.' })
        }
      }
      // 4. Lấy phone_number từ bill hoặc schedule
      let customerPhone = billData.customerPhone
      if (!customerPhone && schedule?.customerPhone) {
        customerPhone = schedule.customerPhone
      }

      // Validate contact data before inserting the bill or touching membership.
      // FE validation is only a convenience; this boundary must protect points/streak.
      const scheduleEmail = schedule?.customerEmail?.trim()
      const billEmail =
        typeof (billData as IBill & { customerEmail?: string }).customerEmail === 'string'
          ? (billData as IBill & { customerEmail?: string }).customerEmail?.trim()
          : undefined
      if (!isValidMemberEmail(scheduleEmail) || !isValidMemberEmail(billEmail)) {
        throw new ErrorWithStatus({
          message: 'Email thành viên không hợp lệ. Vui lòng cập nhật lại trước khi lưu bill.',
          status: HTTP_STATUS_CODE.BAD_REQUEST
        })
      }

      if (customerPhone && !isValidVietnamPhone(customerPhone)) {
        throw new ErrorWithStatus({
          message: 'Số điện thoại thành viên không hợp lệ. Vui lòng cập nhật lại trước khi lưu bill.',
          status: HTTP_STATUS_CODE.BAD_REQUEST
        })
      }

      if (customerPhone) {
        const member = await databaseService.users.findOne(buildUserPhoneLookupFilter(customerPhone))
        if (member?.phone_number && !isValidVietnamPhone(member.phone_number)) {
          throw new ErrorWithStatus({
            message: 'Số điện thoại trong hồ sơ thành viên không hợp lệ. Vui lòng cập nhật lại.',
            status: HTTP_STATUS_CODE.BAD_REQUEST
          })
        }
        if (!isValidMemberEmail(member?.email)) {
          throw new ErrorWithStatus({
            message: 'Email trong hồ sơ thành viên không hợp lệ. Vui lòng cập nhật lại.',
            status: HTTP_STATUS_CODE.BAD_REQUEST
          })
        }
      }

      if (customerPhone) {
        customerPhone = normalizeVietnamPhone(customerPhone) || customerPhone.trim()
      }

      // Recalculate at checkout, using only selection inputs from the request.
      // Financial items, totals, benefits and FNB metadata come from getBill and
      // persisted schedule/catalog/member state, never from the preview snapshot.
      // Legacy clients may send startTime/endTime instead of actual*Time.
      const now = new Date()
      const canonicalBill = await this.getBill(
        billData.scheduleId.toString(),
        checkoutTimeParam(billData.actualEndTime) || checkoutTimeParam(billData.endTime) || now.toISOString(),
        billData.paymentMethod,
        billData.promotionId?.toString(),
        checkoutTimeParam(billData.actualStartTime) ||
          checkoutTimeParam(billData.startTime) ||
          checkoutTimeParam(schedule?.startTime) ||
          now.toISOString(),
        customerPhone,
        billData.birthdaySelection,
        billData.completedBy
      )

      // A notification may have arrived while pricing/member lookups were running.
      if (await hasPendingFnbOrderForSchedule(billData.scheduleId)) {
        throw new ErrorWithStatus({
          message: 'Vẫn còn order FNB đang chờ xác nhận phục vụ. Vui lòng xử lý order trước khi chốt bill.',
          status: HTTP_STATUS_CODE.CONFLICT
        })
      }

      // Preserve invoice/payment/audit compatibility, without spreading any
      // untrusted financial snapshot back over the canonical calculation.
      const billToSave = enrichBillItemsForRevenue({
        ...canonicalBill,
        _id: billData._id ? new ObjectId(billData._id) : new ObjectId(),
        invoiceCode: billData.invoiceCode,
        createdAt: billData.createdAt ? new Date(billData.createdAt) : now,
        createdBy: billData.createdBy || canonicalBill.createdBy,
        completedBy: billData.completedBy || canonicalBill.fnbOrder?.completedBy,
        note: billData.note ?? canonicalBill.note
      })

      if (billToSave.birthday) {
        billToSave.checkoutFollowUp = { status: 'pending', points: 'pending', streak: 'pending', updatedAt: new Date() }
      }

      // 6. Lưu bill và đóng sổ doanh thu (phòng / F&B) trong một transaction.
      await releaseBoard.write(async () => {
        if ((billToSave.items ?? []).some(isPositiveRevenueBillItem)) {
          await persistRoomBillWithRevenue(billToSave, createRoomBillRevenuePersistence(Boolean(billToSave.birthday)))
        } else if (billToSave.birthday) {
          const persistence = createRoomBillRevenuePersistence(true)
          await persistence.withTransaction((session) => persistence.insertBill(billToSave, session).then(() => undefined))
        } else {
          await databaseService.bills.insertOne(billToSave)
        }
      })

      // 7. Tự động tích điểm membership (nếu có customerPhone và chưa tích điểm trước đó)
      const membershipResult: {
        success: boolean
        user?: any
        pointsEarned?: number
        error?: string
        skipped?: boolean
        reason?: string
      } = {
        success: false
      }

      try {
        const config = await membershipService.getConfig()
        const pointsEarned = await membershipService.computePointsForAmount(billToSave.totalAmount)

        if (!customerPhone) {
          membershipResult.skipped = true
          membershipResult.reason = 'Không có phone_number trong bill hoặc schedule'
        } else if (existingRewardHistory) {
          membershipResult.skipped = true
          membershipResult.reason = 'Invoice đã được tích điểm rồi'
        } else if (pointsEarned <= 0 && !billToSave.userId) {
          membershipResult.skipped = true
          membershipResult.pointsEarned = 0
          membershipResult.reason = `Bill ${billToSave.totalAmount.toLocaleString('vi-VN')}đ chưa đủ ${config.currencyUnit.toLocaleString('vi-VN')}đ để tích điểm`
        } else {
          try {
            const updatedUser = await membershipService.earnPointsByPhone({
              phone_number: customerPhone,
              totalAmount: billToSave.totalAmount,
              source: require('~/constants/enum').RewardSource.Point,
              meta: {
                invoiceCode: billToSave.invoiceCode,
                method: 'auto'
              },
              visitAt: billToSave.endTime || new Date()
            })

            membershipResult.success = !!updatedUser
            membershipResult.user = updatedUser
            membershipResult.pointsEarned = pointsEarned
          } catch (error: any) {
            console.error('Lỗi khi tích điểm tự động:', error)
            throw error
          }
        }
        if (billToSave.checkoutFollowUp) billToSave.checkoutFollowUp.points = 'complete'
      } catch (error) {
        if (!billToSave.birthday) throw error
        membershipResult.error = 'Bill đã lưu; tích điểm membership đang chờ đối soát. Không tạo lại bill.'
      }

      try {
        if (billToSave.userId && billToSave._id && billToSave.scheduleId) {
          await membershipService.linkStreakGiftsToBill({
            userId: String(billToSave.userId),
            scheduleId: String(billToSave.scheduleId),
            billId: billToSave._id.toString(),
            invoiceCode: billToSave.invoiceCode
          })
        }
        if (billToSave.checkoutFollowUp) billToSave.checkoutFollowUp.streak = 'complete'
      } catch (error) {
        if (!billToSave.birthday) throw error
        membershipResult.error = 'Bill đã lưu; liên kết quà membership đang chờ đối soát. Không tạo lại bill.'
      }

      if (billToSave.checkoutFollowUp) {
        billToSave.checkoutFollowUp.status = billToSave.checkoutFollowUp.points === 'complete' && billToSave.checkoutFollowUp.streak === 'complete' ? 'complete' : 'pending'
        billToSave.checkoutFollowUp.updatedAt = new Date()
        try {
          await databaseService.bills.updateOne({ _id: billToSave._id }, { $set: { checkoutFollowUp: billToSave.checkoutFollowUp } })
        } catch {
          // The initial pending state is durable. A follow-up status write cannot undo a committed bill.
          billToSave.checkoutFollowUp.status = 'pending'
          membershipResult.error = 'Bill đã lưu; trạng thái membership cần đối soát. Không tạo lại bill.'
        }
      }

      return {
        bill: billToSave,
        membership: membershipResult
      }
    } catch (error) {
      console.error('Lỗi khi lưu bill:', error)
      throw error
    } finally {
      await releaseBoard?.()
    }
  }

  async updatePaymentMethod(
    billId: string,
    paymentMethod: string,
    changedBy: string,
    changedByRole: UserRole.Admin | UserRole.Staff
  ) {
    if (!ObjectId.isValid(billId)) {
      throw new ErrorWithStatus({ message: 'Invalid billId', status: HTTP_STATUS_CODE.BAD_REQUEST })
    }

    if (!ObjectId.isValid(changedBy)) {
      throw new ErrorWithStatus({ message: 'Invalid actor', status: HTTP_STATUS_CODE.UNAUTHORIZED })
    }

    const normalizedPaymentMethod = normalizePaymentMethod(paymentMethod)
    if (normalizedPaymentMethod !== PaymentMethod.Cash && normalizedPaymentMethod !== PaymentMethod.BankTransfer) {
      throw new ErrorWithStatus({ message: 'Invalid payment method', status: HTTP_STATUS_CODE.BAD_REQUEST })
    }

    const billObjectId = new ObjectId(billId)
    const actorObjectId = new ObjectId(changedBy)
    const bill = await databaseService.bills.findOne({ _id: billObjectId })
    if (!bill) {
      throw new ErrorWithStatus({ message: 'Bill not found', status: HTTP_STATUS_CODE.NOT_FOUND })
    }

    const currentPaymentMethod = normalizePaymentMethod(bill.paymentMethod)
    if (currentPaymentMethod === normalizedPaymentMethod) {
      throw new ErrorWithStatus({ message: 'Payment method is unchanged', status: HTTP_STATUS_CODE.BAD_REQUEST })
    }

    const previousLog = await databaseService.billPaymentMethodLogs
      .find({ billId: billObjectId })
      .sort({ changedAt: -1, _id: -1 })
      .limit(1)
      .next()
    const changedAt = new Date()
    const previousHash = previousLog?.hash ?? null
    const hash = buildPaymentMethodHash({
      billId,
      fromPaymentMethod: currentPaymentMethod ?? bill.paymentMethod ?? null,
      toPaymentMethod: normalizedPaymentMethod,
      changedBy,
      changedByRole,
      changedAt,
      previousHash
    })

    const updateResult = await databaseService.bills.updateOne(
      { _id: billObjectId, paymentMethod: bill.paymentMethod },
      { $set: { paymentMethod: normalizedPaymentMethod } }
    )
    if (updateResult.modifiedCount !== 1) {
      throw new ErrorWithStatus({
        message: 'Bill payment method changed by another request. Please reload and try again.',
        status: HTTP_STATUS_CODE.CONFLICT
      })
    }

    const log: IBillPaymentMethodLog = {
      billId: billObjectId,
      fromPaymentMethod: currentPaymentMethod ?? bill.paymentMethod,
      toPaymentMethod: normalizedPaymentMethod,
      changedBy: actorObjectId,
      changedByRole,
      changedAt,
      previousHash,
      hash
    }
    await databaseService.billPaymentMethodLogs.insertOne(log)

    return {
      bill: { ...bill, paymentMethod: normalizedPaymentMethod },
      log
    }
  }

  async getPaymentMethodHistory(billId: string) {
    if (!ObjectId.isValid(billId)) {
      throw new ErrorWithStatus({ message: 'Invalid billId', status: HTTP_STATUS_CODE.BAD_REQUEST })
    }

    const billObjectId = new ObjectId(billId)
    const logs = await databaseService.billPaymentMethodLogs
      .find({ billId: billObjectId })
      .sort({ changedAt: 1, _id: 1 })
      .toArray()

    let previousHash: string | null = null
    let chainValid = true
    for (const log of logs) {
      if (log.previousHash !== previousHash) {
        chainValid = false
        break
      }
      const expectedHash = buildPaymentMethodHash({
        billId: log.billId.toString(),
        fromPaymentMethod: log.fromPaymentMethod?.toString() ?? null,
        toPaymentMethod: log.toPaymentMethod,
        changedBy: log.changedBy.toString(),
        changedByRole: log.changedByRole,
        changedAt: log.changedAt,
        previousHash: log.previousHash
      })
      if (expectedHash !== log.hash) {
        chainValid = false
        break
      }
      previousHash = log.hash
    }

    return {
      chainValid,
      logs
    }
  }
}

const billService = new BillService()
export default billService

export async function printUnicodeWithEscpos(text: string): Promise<void> {
  const escpos = require('escpos')
  escpos.USB = require('escpos-usb')
  const iconv = require('iconv-lite')
  const idVendor = 1137
  const idProduct = 85
  const device = new escpos.USB(idVendor, idProduct)
  const printer = new escpos.Printer(device, { encoding: 'GB18030' })

  return new Promise((resolve, reject) => {
    device.open(function (err: any) {
      if (err) return reject(err)
      const buffer = iconv.encode(text, 'cp1258')
      printer.raw(buffer)
      printer.cut()
      printer.close()
      resolve()
    })
  })
}

export async function printBitmapUnicode(text: string): Promise<void> {
  const escpos = require('escpos')
  escpos.USB = require('escpos-usb')
  const sharp = require('sharp')
  const fs = require('fs')
  const path = require('path')

  // Render text ra BMP buffer
  const imageBuffer = await sharp({
    text: {
      text: `<span foreground=\"black\">${text}</span>`,
      font: 'DejaVu Sans',
      width: 384,
      height: 100,
      rgba: true
    }
  })
    .bmp()
    .toBuffer()

  // Ghi buffer ra file tạm
  const tmpPath = path.join(__dirname, 'temp_print.bmp')
  fs.writeFileSync(tmpPath, imageBuffer)

  // In ảnh BMP bằng escpos gốc
  const idVendor = 1137
  const idProduct = 85
  const device = new escpos.USB(idVendor, idProduct)
  const printer = new escpos.Printer(device)

  return new Promise((resolve, reject) => {
    device.open(function (err: any) {
      if (err) return reject(err)
      printer.image(tmpPath, 'd24', function () {
        for (let i = 0; i < 15; i++) printer.text('\n')
        printer.cut()
        printer.close()
        fs.unlinkSync(tmpPath)
        resolve()
      })
    })
  })
}

export async function printBitmapWithEscpos(text: string): Promise<void> {
  const escpos = require('escpos')
  escpos.USB = require('escpos-usb')
  const sharp = require('sharp')
  const fs = require('fs')
  const path = require('path')

  // Render text ra PNG buffer và ghi ra file tạm
  const imageBuffer = await sharp({
    text: {
      text: `<span foreground="black">${text}</span>`,
      font: 'DejaVu Sans',
      width: 384,
      height: 100,
      rgba: true
    }
  })
    .png()
    .toBuffer()
  const tmpPath = path.join(__dirname, 'temp_print_escpos.png')
  fs.writeFileSync(tmpPath, imageBuffer)

  // In ảnh bằng escpos gốc
  const idVendor = 1137
  const idProduct = 85
  const device = new escpos.USB(idVendor, idProduct)
  const printer = new escpos.Printer(device)

  return new Promise((resolve, reject) => {
    device.open(function (err: any) {
      if (err) return reject(err)
      printer.image(tmpPath, 's8', function () {
        for (let i = 0; i < 5; i++) printer.newLine()
        printer.cut()
        printer.close()
        // Xóa file tạm sau khi in
        fs.unlinkSync(tmpPath)
        resolve()
      })
    })
  })
}

export function removeVietnameseTones(str: string): string {
  return str
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
}

/** Mã HĐ: #DDMMHHmmss + 3 ký tự random (cùng công thức bill phòng). */
export function generateInvoiceCode(at: Date = new Date()): string {
  const stamp = dayjs(at).tz('Asia/Ho_Chi_Minh').format('DDMMHHmmss')
  const suffix = Math.random().toString(36).slice(2, 5).toUpperCase()
  return `#${stamp}${suffix}`
}
