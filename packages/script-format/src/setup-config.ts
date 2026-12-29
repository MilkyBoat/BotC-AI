/** 技能末尾方括号中的外来者人数注记只在这里归一化为结构化数据，运行时不解析自然语言。 */
export type SetupTeam = 'outsider'

export interface SetupModifier {
  team: SetupTeam
  /** 同一项注记的可选增量；单项为固定变更，多项为可选项（不自动补 0）。 */
  deltas: readonly number[]
}

const unsupportedTeams: Record<string, string> = {
  townsfolk: '镇民', 镇民: '镇民', minion: '爪牙', 爪牙: '爪牙', demon: '恶魔', 恶魔: '恶魔',
}
const countNote = /([+-]?\d+(?:\s*(?:或|or|\/)\s*[+-]?\d+)*)\s*(外来者|outsider|镇民|townsfolk|爪牙|minion|恶魔|demon)/gi
const anyTeam = /外来者|outsider|镇民|townsfolk|爪牙|minion|恶魔|demon/i

export function readSetupModifiers(value: unknown): SetupModifier[] | undefined {
  if (!Array.isArray(value)) return undefined
  const result: SetupModifier[] = []
  for (const item of value) {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) return undefined
    const { team, deltas } = item as { team?: unknown; deltas?: unknown }
    if (team !== 'outsider' || !Array.isArray(deltas) || !deltas.length ||
        deltas.some(delta => typeof delta !== 'number' || !Number.isSafeInteger(delta))) return undefined
    result.push({ team: 'outsider', deltas: [...new Set(deltas as number[])] })
  }
  return result
}

/** 只识别技能末尾 [] 中的外来者人数增减；多个注记彼此独立，其他类别明确报不支持。 */
export function parseSetupModifiers(ability: unknown): SetupModifier[] {
  if (typeof ability !== 'string') return []
  const text = ability.trim()
  const trailing = /(?:\[[^\[\]]*\]\s*)+$/.exec(text)
  if (!trailing) return []
  const modifiers: SetupModifier[] = []
  for (const group of trailing[0].matchAll(/\[([^\[\]]*)\]/g)) {
    const content = group[1]!
    for (const match of content.matchAll(countNote)) {
      const team = match[2]!.toLowerCase()
      if (team !== 'outsider' && team !== '外来者') {
        const name = unsupportedTeams[team] ?? match[2]!
        throw new Error(`暂不支持${name}人数变更的开局配置：[${content}]`)
      }
      const deltas = match[1]!.split(/\s*(?:或|or|\/)\s*/i)
        .map(token => Number(token.replace(/\s+/g, '')))
      if (deltas.some(delta => !Number.isSafeInteger(delta))) {
        throw new Error(`无法解析外来者人数注记：[${content}]`)
      }
      modifiers.push({ team: 'outsider', deltas: [...new Set(deltas)] })
    }
    if (anyTeam.test(content) && !modifiers.length) {
      throw new Error(`无法解析人数注记：[${content}]`)
    }
  }
  return modifiers
}
