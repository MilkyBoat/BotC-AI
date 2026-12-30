import { parseScriptJson } from '../../script-format/src/index.ts'
import type { ScriptDocument } from '../../script-format/src/index.ts'
import { readRoleLibrary, rulesForScript } from './role-library.ts'
import { playerCounts, randomLineup, seededRandom } from './random-lineup.ts'
import type { ScriptCatalogEntry, ScriptRoleInfo, StandardComposition } from '../../contracts/src/catalog.ts'

export interface ScriptSourceFile {
  id: string
  text: string
}

const teamNames: Record<string, string> = {
  townsfolk: '镇民', outsider: '外来者', minion: '爪牙', demon: '恶魔', traveler: '旅行者',
  fabled: '传奇', loric: '传奇', minion_: '爪牙',
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []
}

function roleInfo(role: ScriptDocument['roles'][number]): ScriptRoleInfo {
  const source = typeof role.source === 'object' ? role.source : {}
  const teamId = typeof source.team === 'string' ? source.team : ''
  return {
    id: role.id,
    name: typeof source.name === 'string' ? source.name : role.id,
    team: teamNames[teamId] ?? teamId,
    teamId,
    ability: typeof source.ability === 'string' ? source.ability : '',
    ...(typeof source.image === 'string' && source.image ? { image: source.image } : {}),
    reminders: strings(source.reminders),
    remindersGlobal: strings(source.remindersGlobal),
    firstNight: typeof source.firstNight === 'number' ? source.firstNight : 0,
    otherNight: typeof source.otherNight === 'number' ? source.otherNight : 0,
  }
}

function nightOrder(roles: readonly ScriptRoleInfo[], field: 'firstNight' | 'otherNight') {
  return roles.filter(role => role[field] > 0)
    .sort((a, b) => a[field] - b[field] || a.name.localeCompare(b.name, 'zh-CN'))
    .map(role => ({ roleId: role.id, name: role.name, order: role[field] }))
}

function standardCounts(): StandardComposition[] {
  return Array.from({ length: 11 }, (_, index) => {
    const players = index + 5
    const counts = playerCounts[players]!
    return { players, townsfolk: counts.townsfolk, outsider: counts.outsider, minion: counts.minion, demon: counts.demon }
  })
}

/** 目录只来自内置或本机提供的标准剧本 JSON 与现有规则库，不含任何实际阵容。 */
export function buildScriptCatalog(files: readonly ScriptSourceFile[], libraryValue: unknown): ScriptCatalogEntry[] {
  const library = readRoleLibrary(libraryValue)
  return files.map(file => {
    let document: ScriptDocument
    try {
      const parsed = parseScriptJson(file.text)
      if (!parsed.ok) throw new Error(parsed.issues.map(issue => issue.message).join('，'))
      document = parsed.document
    } catch (error) {
      try {
        const parsed = parseScriptJson(file.text)
        const metadata = parsed.ok ? parsed.document.metadata : null
        const name = typeof metadata?.name === 'string' && metadata.name ? metadata.name : file.id
        return {
          id: file.id, name, roleCount: 0, roles: [],
          nightOrder: { firstNight: [], otherNight: [] }, standardCounts: standardCounts(),
          availableCounts: [], seats: [], available: false,
          issue: error instanceof Error ? error.message : String(error),
        }
      } catch {
        throw error
      }
    }
    const roles = document.roles.map(roleInfo)
    const metadata = document.metadata
    const name = typeof metadata?.name === 'string' && metadata.name ? metadata.name : file.id
    let issue: string | undefined
    let availableCounts: number[] = []
    try {
      rulesForScript(library, document)
      for (let players = 5; players <= 15; players++) {
        try {
          randomLineup(document, players, seededRandom(players))
          availableCounts.push(players)
        } catch {
          // 该人数缺角色或人数配置不足，不作为目录可开局人数。
        }
      }
      if (!availableCounts.length) issue = '当前角色库无法为该剧本生成 5～15 人合法阵容'
    } catch (error) {
      issue = error instanceof Error ? error.message : String(error)
    }
    return {
      id: file.id,
      name,
      ...(typeof metadata?.description === 'string' && metadata.description ? { description: metadata.description } : {}),
      ...(typeof metadata?.logo === 'string' && metadata.logo ? { logo: metadata.logo } : {}),
      roleCount: roles.length,
      roles,
      nightOrder: {
        firstNight: nightOrder(roles, 'firstNight'),
        otherNight: nightOrder(roles, 'otherNight'),
      },
      standardCounts: standardCounts(),
      availableCounts,
      seats: availableCounts,
      available: availableCounts.length > 0,
      ...(issue ? { issue } : {}),
    } satisfies ScriptCatalogEntry
  })
}

/** 读取目录条目的可用性：人数必须属于已确认可用的标准人数。 */
export function catalogAllowsCount(entry: ScriptCatalogEntry, players: number): boolean {
  return entry.availableCounts.includes(players)
}
