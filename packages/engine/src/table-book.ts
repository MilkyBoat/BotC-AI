import type { ScriptDocument } from '../../script-format/src/index.ts'
import type { PublicRoleCard, TableBook } from '../../contracts/src/materials.ts'

interface PublicGameRules {
  rules: readonly string[]
  winConditions: readonly string[]
}

/** 公开规则按基础流程版本绑定；找不到对应版本时拒绝给出规则，避免拿旧规则冒充。 */
export function readPublicGameRules(input: unknown, version: string): PublicGameRules {
  if (typeof input !== 'object' || input === null || (input as { format?: unknown }).format !== 'table-rules/1' ||
      typeof (input as { games?: unknown }).games !== 'object' || (input as { games?: unknown }).games === null) {
    throw new Error('公开规则资料格式无效')
  }
  const game = (input as { games: Record<string, unknown> }).games[version]
  if (typeof game !== 'object' || game === null) throw new Error(`缺少规则版本 ${version} 的公开规则资料`)
  const { rules, winConditions } = game as { rules?: unknown; winConditions?: unknown }
  const strings = (value: unknown): value is string[] =>
    Array.isArray(value) && value.length > 0 && value.every(item => typeof item === 'string' && item.trim().length > 0)
  if (!strings(rules) || !strings(winConditions)) throw new Error(`规则版本 ${version} 的公开规则不完整`)
  return { rules: [...rules], winConditions: [...winConditions] }
}

const teamNames: Record<string, string> = {
  townsfolk: '镇民', outsider: '外来者', minion: '爪牙', demon: '恶魔', traveler: '旅行者',
}

export function publicRoleCards(script: ScriptDocument): PublicRoleCard[] {
  return script.roles.map(({ id, source }) => {
    if (typeof source !== 'object') throw new Error(`角色 ${id} 缺少公开定义`)
    const team = typeof source.team === 'string' ? source.team : ''
    return {
      id,
      name: typeof source.name === 'string' ? source.name : id,
      team: teamNames[team] ?? team,
      ability: typeof source.ability === 'string' ? source.ability : '',
    }
  })
}

export function buildTableBook(script: ScriptDocument, version: string, publicRules: PublicGameRules): TableBook {
  const name = script.metadata?.name
  return {
    format: 'table-book/1',
    scriptName: typeof name === 'string' && name ? name : '未命名剧本',
    rulesVersion: version,
    publicRules: publicRules.rules,
    winConditions: publicRules.winConditions,
    roleCards: publicRoleCards(script),
  }
}
