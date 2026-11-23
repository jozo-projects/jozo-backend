import { selectQuizReward, validateQuizCampaign, publicQuizQuestion } from './quizEvent'

test('selects only the highest qualifying tier', () => {
  const tiers = [{ minScore: 1, items: [{ name: 'A', quantity: 1 }] }, { minScore: 3, items: [{ name: 'B', quantity: 2 }] }]
  expect(selectQuizReward(tiers, 4)).toEqual(tiers[1])
  expect(selectQuizReward(tiers, 0)).toBeNull()
})

const campaign = { title: 'Quiz', description: 'Hello', iconUrl: 'https://example.org/icon.gif', enabled: true, startsAt: '2027-01-01T00:00:00Z', endsAt: '2028-01-01T00:00:00Z', questionCount: 1, durationSeconds: 30, revealSeconds: 3, questions: [{ text: 'Q', options: ['A', 'B'], correctIndex: 1 }], rewardTiers: [{ minScore: 1, items: [{ name: 'Drink', quantity: 1 }] }] }

test('validates a campaign and rejects invalid answers and duplicate tiers', () => {
  expect(validateQuizCampaign(campaign)).toBe(true)
  expect(validateQuizCampaign({ ...campaign, questions: [{ ...campaign.questions[0], correctIndex: 2 }] })).toBe(false)
  expect(validateQuizCampaign({ ...campaign, rewardTiers: [...campaign.rewardTiers, campaign.rewardTiers[0]] })).toBe(false)
})

test('question serialization never exposes the answer or extra fields', () => {
  const question = { text: 'Q', options: ['A', 'B'], correctIndex: 1, secret: 'x' }
  expect(publicQuizQuestion(question)).toEqual({ text: 'Q', options: ['A', 'B'] })
})
