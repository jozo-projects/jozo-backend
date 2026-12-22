export type AssistantFaq = { id: string; question: string; keywords: string[]; answer: string; enabled: boolean }
export type AssistantConfig = { enabled: boolean; faqs: AssistantFaq[] }

export const defaultAssistantConfig: AssistantConfig = { enabled: true, faqs: [] }

const shape = (value: unknown, keys: string[]): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value) && Object.keys(value).length === keys.length &&
  keys.every(key => Object.prototype.hasOwnProperty.call(value, key))

export const normalizeFaqText = (value: string) =>
  value.toLocaleLowerCase('vi').normalize('NFD').replace(/\p{M}/gu, '').replace(/đ/g, 'd').replace(/[^a-z0-9]+/g, ' ').trim()

const text = (value: unknown, limit: number): value is string =>
  typeof value === 'string' && value.length <= limit && value.trim().length > 0

export function parseAssistantConfig(value: unknown): AssistantConfig | null {
  if (!shape(value, ['enabled', 'faqs']) || typeof value.enabled !== 'boolean' || !Array.isArray(value.faqs) || value.faqs.length > 30) return null
  const seen = new Set<string>()
  const faqs: AssistantFaq[] = []
  for (const item of value.faqs) {
    if (!shape(item, ['id', 'question', 'keywords', 'answer', 'enabled']) ||
      typeof item.id !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(item.id) || seen.has(item.id) ||
      !text(item.question, 180) || !normalizeFaqText(item.question) || !text(item.answer, 700) ||
      !Array.isArray(item.keywords) || item.keywords.length > 10 || typeof item.enabled !== 'boolean') return null
    const keywords: string[] = []
    for (const keyword of item.keywords) {
      if (!text(keyword, 80) || normalizeFaqText(keyword).length < 2) return null
      keywords.push(keyword.trim())
    }
    seen.add(item.id)
    faqs.push({ id: item.id, question: item.question.trim(), keywords, answer: item.answer.trim(), enabled: item.enabled })
  }
  return { enabled: value.enabled, faqs }
}

export function findFaqAnswer(faqs: AssistantFaq[], input: string): string | undefined {
  const normalized = normalizeFaqText(input)
  // An exact question is safer and takes priority. Booking-like text must not be taken over by broad keywords.
  const exact = faqs.find(faq => faq.enabled && normalizeFaqText(faq.question) === normalized)
  if (exact) return exact.answer
  if (/\b(?:dat|book|giu) (?:cho |lich |mot |phong|box|ban)|\b\d+ (?:nguoi|khach|gio|tieng)\b/.test(normalized)) return undefined
  const haystack = ' ' + normalized + ' '
  return faqs.find(faq => faq.enabled && faq.keywords.some(keyword => {
    const phrase = normalizeFaqText(keyword)
    return phrase.length >= 2 && haystack.includes(' ' + phrase + ' ')
  }))?.answer
}
