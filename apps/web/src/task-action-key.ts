import type { TableAction } from '../../../packages/contracts/src/table.ts'

export function taskActionKey(action: TableAction): string | undefined {
  switch (action.type) {
    case 'rule.choose': return JSON.stringify([action.windowId, 'choose', action.candidateId])
    case 'rule.speak': return JSON.stringify([action.windowId, 'speak', action.text])
    case 'rule.guess': return JSON.stringify([action.windowId, 'guess', action.guesses.map(item => [item.seat, item.roleId])])
    default: return undefined
  }
}
