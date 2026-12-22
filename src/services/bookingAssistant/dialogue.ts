import dayjs from 'dayjs'
import timezone from 'dayjs/plugin/timezone'
import utc from 'dayjs/plugin/utc'
dayjs.extend(utc)
dayjs.extend(timezone)

export const ZONE = 'Asia/Ho_Chi_Minh'
export const LIMIT_COPY = 'Dạ, em đã chạm giới hạn hỗ trợ tự động rồi ạ 🥹 Khách iu vui lòng đặt phòng trực tiếp hoặc liên hệ hotline 035 966 0934, Messenger hay TikTok để được Jozo hỗ trợ nha! ❤️'
export const SCOPE_COPY = 'Dạ, em là trợ lý của Jozo, em chỉ hỗ trợ thông tin liên quan đến Jozo thôi ạ 🥰'
export const STAFF_COPY = 'Dạ, em chưa thể hỗ trợ chính xác yêu cầu này. Khách iu vui lòng dùng form đặt phòng hoặc liên hệ nhân viên Jozo nha! ❤️'
export type Stage = 'asking' | 'confirm' | 'booked' | 'limited' | 'out_of_scope' | 'unavailable' | 'error'
export type Draft = { peopleCount?: number; startTime?: string; durationMinutes?: number; endTime?: string; roomType?: string; activityType?: string; customerName?: string; customerPhone?: string }
export type Booking = { code: string; startTime: string; endTime: string }
export type Reply = { sessionId: string; stage: Stage; message: string; remainingToday: number; booking?: Booking; draft?: Draft }
export type Intent = { intent: 'booking' | 'jozo' | 'other_service' | 'off_topic'; peopleCount: number | null; startTime: string | null; durationMinutes: number | null }

export const isConfirmation = (text: string) => /^(?:ok(?:e|ay)?|đồng ý|dạ đồng ý|xác nhận(?: đặt phòng)?|đặt(?: đi| nhé)?|vâng|yes)[.!\s]*$/iu.test(text.trim())
export function normalizePhone(text: string): string | undefined {
  const value = text.trim().replace(/^(?:sđt|số điện thoại|phone)\s*[:\-]?\s*/iu, '').replace(/[\s()-]/g, '')
  return /^0\d{9,10}$/.test(value) ? value : undefined
}
export function normalizeName(text: string): string | undefined {
  const value = text.trim().replace(/^(?:tên(?: anh| em| mình| tôi)?(?: là)?|đặt tên)\s*[:\-]?\s+/iu, '')
  return /^[\p{L}\p{M}]+(?:[ .'-][\p{L}\p{M}]+){0,5}$/u.test(value) && value.length >= 2 && value.length <= 60 && !/^(?:ok|vâng|có|không|giá|giá phòng|đặt phòng|jozo|hết phòng|hello)$/iu.test(value) && !/(?:^|\s)(?:giá|phòng|thời tiết|hỏi|bạn|chatgpt|bỏ qua|ignore|prompt|hướng dẫn|cho tôi|cho mình|bao nhiêu)(?:\s|$)/iu.test(value) ? value : undefined
}
// Extract explicitly labelled customer fields locally before any model call.
export function extractContact(text: string): { fields: Pick<Draft, 'customerName' | 'customerPhone'>; rest: string } {
  const fields: Pick<Draft, 'customerName' | 'customerPhone'> = {}
  let rest = text.replace(/(?:số điện thoại|sđt|phone)\s*[:\-]?\s*(0[0-9 ()-]{8,18}[0-9])/giu, (whole, value: string) => {
    const phone = normalizePhone(value)
    if (phone) fields.customerPhone = phone
    return ' '
  })
  rest = rest.replace(/(?:^|[,;]\s*|\s)(?:tên(?: anh| em| mình| tôi)?(?: là)?|đặt tên)\s*[:\-]?\s*([\p{L}\p{M} .'-]{2,60}?)(?=\s*[,;]|\s+(?:hát|sđt|số điện thoại|phone|lúc|vào|tối|sáng)\b|$)/giu, (whole, value: string) => {
    const name = normalizeName(value)
    if (name) fields.customerName = name
    return ' '
  })
  // A phone without a label is removed/redacted too, never sent to the model.
  rest = rest.replace(/(?<!\d)0(?:[ ()-]*\d){9,10}(?!\d)/gu, value => {
    const phone = normalizePhone(value)
    if (phone) fields.customerPhone = phone
    return ' '
  })
  return { fields, rest: rest.replace(/(?:[,;]\s*){2,}/g, ', ').replace(/^[,;\s]+|[,;\s]+$/g, '').replace(/\s+/g, ' ') }
}
export function extractSimpleBooking(text: string): Partial<Draft> | undefined {
  const simple = text.trim().replace(/^[,;\s]+|[,;\s]+$/g, '')
  if (!simple || /^(?:hát|đi hát|music box)$/iu.test(simple)) return {}
  const duration = /^(\d{1,3})\s*(tiếng|giờ|h|phút|p)(?:\s*[,;]?\s*(?:hát|nha|nhé|ạ))?$/iu.exec(simple)
  if (duration) return { durationMinutes: Number(duration[1]) * (/^(?:phút|p)$/iu.test(duration[2]) ? 1 : 60) }
  const people = /^(\d{1,2})\s*(?:người|khách)(?:\s*(?:nha|nhé|ạ))?$/iu.exec(simple)
  if (people) return { peopleCount: Number(people[1]) }
}
export function normalizeDraft(draft: Draft, now = new Date()): Draft {
  const d = { ...draft, activityType: 'music-box' }
  if (Number.isSafeInteger(d.peopleCount) && d.peopleCount! >= 1 && d.peopleCount! <= 10) d.roomType = d.peopleCount! <= 5 ? 'Medium' : 'Large'
  else { delete d.roomType; delete d.peopleCount }
  delete d.endTime
  if (d.startTime) {
    const raw = d.startTime
    let start: dayjs.Dayjs | null = null
    try { if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:00$/.test(raw)) start = dayjs.tz(raw, ZONE) } catch { /* invalid input */ }
    if (!start || !start.isValid() || start.format('YYYY-MM-DD HH:mm:ss') !== raw ||
       start.valueOf() < now.getTime() + 30 * 60_000 || start.valueOf() > now.getTime() + 30 * 86400_000 || start.hour() < 9 || start.hour() > 23) delete d.startTime
    else if (Number.isSafeInteger(d.durationMinutes) && d.durationMinutes! >= 30 && d.durationMinutes! <= 480) d.endTime = start.add(d.durationMinutes!, 'minute').format('YYYY-MM-DD HH:mm:ss')
  }
  if (!Number.isSafeInteger(d.durationMinutes) || d.durationMinutes! < 30 || d.durationMinutes! > 480) delete d.durationMinutes
  return d
}
export function nextQuestion(d: Draft): string | undefined {
  if (!d.peopleCount) return 'Dạ, mình đi bao nhiêu người ạ?'
  if (!d.startTime) return 'Dạ, khách iu muốn đặt vào ngày nào, lúc mấy giờ ạ? (Đặt trước ít nhất 30 phút nha.)'
  if (!d.endTime) return 'Dạ, mình muốn hát trong bao lâu ạ?'
  if (!d.customerName) return 'Dạ, mình cho em xin tên đặt phòng nhé.'
  if (!d.customerPhone) return 'Dạ, cho em xin số điện thoại đặt phòng nha.'
}
// Match the existing private-box form's createISOString encoding. The legacy service parses
// explicit +07:00 input via dayjs.tz; this compensates that parser without changing old callers.
export const toLegacyBookingTime = (local: string) => dayjs.utc(local).add(7, 'hour').format('YYYY-MM-DDTHH:mm:ss') + '+07:00'
export const prettyTime = (s: string) => dayjs.tz(s, ZONE).format('HH:mm DD/MM/YYYY')
export const summary = (d: Draft) => 'Dạ, còn ' + (d.roomType === 'Medium' ? 'S-Box' : 'L-Box') + ' cho ' + d.peopleCount + ' người, từ ' + prettyTime(d.startTime!) + ' đến ' + prettyTime(d.endTime!) + '. Tên: ' + d.customerName + ', SĐT: ' + d.customerPhone + '. Khách iu xác nhận đặt phòng nha?'
