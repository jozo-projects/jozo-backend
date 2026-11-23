export type QuizRewardTier = { minScore: number; items: Array<{ menuItemId?: string; name: string; quantity: number }> }
export type QuizQuestion = { text: string; options: string[]; correctIndex: number }
export type QuizCampaign = { title: string; description: string; iconUrl: string; enabled: boolean; startsAt: string; endsAt: string; questionCount: number; durationSeconds: number; revealSeconds: number; questions: QuizQuestion[]; rewardTiers: QuizRewardTier[] }

export function selectQuizReward(tiers: QuizRewardTier[], score: number): QuizRewardTier | null {
  return tiers.reduce<QuizRewardTier | null>((best, tier) => tier.minScore <= score && (!best || tier.minScore > best.minScore) ? tier : best, null)
}

const text = (v: unknown, max: number) => typeof v === 'string' && v.trim().length > 0 && v.length <= max
const integer = (v: unknown, min: number, max: number) => Number.isSafeInteger(v) && (v as number) >= min && (v as number) <= max
export function validateQuizCampaign(value: unknown): value is QuizCampaign {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const c = value as QuizCampaign
  let url: URL
  try { url = new URL(c.iconUrl) } catch { return false }
  const start = Date.parse(c.startsAt), end = Date.parse(c.endsAt)
  if (!text(c.title, 200) || typeof c.description !== 'string' || c.description.length > 2000 || url.protocol !== 'https:' || url.username || url.password || typeof c.enabled !== 'boolean' || !Number.isFinite(start) || !Number.isFinite(end) || start >= end || !integer(c.questionCount, 1, 100) || !integer(c.durationSeconds, 1, 86400) || !integer(c.revealSeconds, 0, 300) || !Array.isArray(c.questions) || c.questions.length < c.questionCount || c.questions.length > 100 || !Array.isArray(c.rewardTiers) || c.rewardTiers.length > 101) return false
  if (!c.questions.every(q => q && text(q.text, 2000) && Array.isArray(q.options) && q.options.length >= 2 && q.options.length <= 10 && q.options.every(option => text(option, 500)) && integer(q.correctIndex, 0, q.options.length - 1))) return false
  const scores = new Set<number>()
  return c.rewardTiers.every(t => {
    if (!t || !integer(t.minScore, 0, c.questionCount) || scores.has(t.minScore) || !Array.isArray(t.items) || !t.items.length || t.items.length > 50 || !t.items.every(item => item && text(item.name, 200) && integer(item.quantity, 1, 10000))) return false
    scores.add(t.minScore)
    return true
  })
}

export function publicQuizQuestion(question: QuizQuestion): { text: string; options: string[] } {
  return { text: question.text, options: question.options }
}
