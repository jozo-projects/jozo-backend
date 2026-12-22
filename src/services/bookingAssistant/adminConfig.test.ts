import { defaultAssistantConfig, findFaqAnswer, parseAssistantConfig } from './adminConfig'

const faq = { id: 'hours', question: 'Giờ mở cửa?', keywords: ['mở cửa'], answer: 'Jozo mở cửa từ 10 giờ.', enabled: true }

test('strict config bounds and trims the curated inputs', () => {
  expect(parseAssistantConfig(defaultAssistantConfig)).toEqual(defaultAssistantConfig)
  expect(parseAssistantConfig({ enabled: false, faqs: [{ ...faq, answer: '  ' + faq.answer }] })).toEqual({ enabled: false, faqs: [faq] })
  for (const faqs of [[faq, faq], [{ ...faq, prompt: 'extra' }], [{ ...faq, answer: 'a'.repeat(701) }],
    [{ ...faq, keywords: Array(11).fill('giờ') }], [{ ...faq, keywords: ['!!'] }], Array(31).fill(faq)]) {
    expect(parseAssistantConfig({ enabled: true, faqs })).toBeNull()
  }
  expect(parseAssistantConfig({ enabled: 'false', faqs: [] })).toBeNull()
  expect(parseAssistantConfig({ enabled: true, faqs: [], budgetMicroUsd: 10000 })).toBeNull()
})

test('FAQ requires a full keyword phrase or exact question and returns literal answer', () => {
  expect(findFaqAnswer([faq], 'JOZO mo cua may gio!?')).toBe(faq.answer)
  expect(findFaqAnswer([faq], 'giờ mở cửa?')).toBe(faq.answer)
  expect(findFaqAnswer([faq], 'cửa hàng')).toBeUndefined()
  expect(findFaqAnswer([faq], 'đặt cho em 2 người lúc mở cửa')).toBeUndefined()
  expect(findFaqAnswer([{ ...faq, enabled: false }], 'giờ mở cửa')).toBeUndefined()
})
