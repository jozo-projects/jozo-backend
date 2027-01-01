import type { FNBOrderSelection } from '~/models/schemas/FNB.schema'
import type { FnBMenuCustomizationGroup } from '~/models/schemas/FnBMenuItem.schema'

export function boardOptionPrice(groups: FnBMenuCustomizationGroup[], selections: FNBOrderSelection[] = []) {
  return selections.reduce((sum, choice) => {
    const group = groups.find((g) => g.groupKey === choice.groupKey)
    const option = group?.options.find((o) => o.optionKey === choice.optionKey)
    return sum + Number(option?.priceDelta ?? 0)
  }, 0)
}
