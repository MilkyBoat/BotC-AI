import { randomInt } from 'node:crypto'
import type { ScriptDocument, RoleEntry } from '../../script-format/src/index.ts'
import type { SetupModifier, SetupTeam } from '../../script-format/src/setup-config.ts'

/** 标准人数底表；角色开局人数变更只读导入时提取的结构化声明。 */
export const playerCounts: Record<number, Record<SetupTeam | 'townsfolk' | 'minion' | 'demon', number>> = {
  5: { townsfolk: 3, outsider: 0, minion: 1, demon: 1 },
  6: { townsfolk: 3, outsider: 1, minion: 1, demon: 1 },
  7: { townsfolk: 5, outsider: 0, minion: 1, demon: 1 },
  8: { townsfolk: 5, outsider: 1, minion: 1, demon: 1 },
  9: { townsfolk: 5, outsider: 2, minion: 1, demon: 1 },
  10: { townsfolk: 7, outsider: 0, minion: 2, demon: 1 },
  11: { townsfolk: 7, outsider: 1, minion: 2, demon: 1 },
  12: { townsfolk: 7, outsider: 2, minion: 2, demon: 1 },
  13: { townsfolk: 9, outsider: 0, minion: 3, demon: 1 },
  14: { townsfolk: 9, outsider: 1, minion: 3, demon: 1 },
  15: { townsfolk: 9, outsider: 2, minion: 3, demon: 1 },
}

export function seededRandom(seed: number): () => number {
  let state = seed >>> 0
  return () => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state / 4294967296 }
}
type DrawIndex = (upperExclusive: number) => number

export function shuffle<T>(items: readonly T[], random: () => number): T[] {
  return shuffleByIndex(items, upper => Math.floor(random() * upper))
}

function shuffleByIndex<T>(items: readonly T[], drawIndex: DrawIndex): T[] {
  const result = [...items]
  for (let end = result.length - 1; end > 0; end--) {
    const index = drawIndex(end + 1)
    ;[result[end], result[index]] = [result[index]!, result[end]!]
  }
  return result
}
type Counts = Record<SetupTeam | 'townsfolk' | 'minion' | 'demon', number>
const teamOf = (role: RoleEntry) => typeof role.source === 'object' ? String(role.source.team) : ''
const setupOf = (role: RoleEntry): readonly SetupModifier[] => role.setupModifiers ?? []

/**
 * 枚举一组角色声明的全部合法开局人数配置。
 * 计算与角色排列无关：先汇总基础外来者与所有正增量，再扣固定负声明（不足时截断为 0），
 * 最后扣可选负值；可选负值绝不截断，若不足则整组选项无效。
 */
export function setupCountOptions(count: number, roles: readonly RoleEntry[]): Counts[] {
  const base = playerCounts[count]
  if (!base) throw new Error('标准人数应在 5～15 之间')
  const modifiers = roles.flatMap(setupOf)
  const optional = modifiers.filter(modifier => modifier.deltas.length > 1)
  const choices = optional.reduce<number[][]>((rows, modifier) => rows.flatMap(row =>
    modifier.deltas.map(delta => [...row, delta])), [[]])
  const result: Counts[] = []
  for (const choice of choices) {
    let available = base.outsider
    let fixedDeduction = 0
    let optionalDeduction = 0
    let optionIndex = 0
    for (const modifier of modifiers) {
      const delta = modifier.deltas.length === 1 ? modifier.deltas[0]! : choice[optionIndex++]!
      if (delta >= 0) available += delta
      else if (modifier.deltas.length === 1) fixedDeduction += -delta
      else optionalDeduction += -delta
    }
    const afterFixed = Math.max(0, available - fixedDeduction)
    if (optionalDeduction > afterFixed) continue
    const outsider = afterFixed - optionalDeduction
    const counts = { ...base, outsider, townsfolk: base.townsfolk + base.outsider - outsider }
    if (!result.some(item => JSON.stringify(item) === JSON.stringify(counts))) result.push(counts)
  }
  return result
}

export function expectedCounts(script: ScriptDocument, deal: readonly string[], count = deal.length): Counts[] {
  const roles = deal.map(id => {
    const role = script.roles.find(role => role.id === id)
    if (!role) throw new Error('阵容角色不存在或重复')
    return role
  })
  return setupCountOptions(count, roles)
}

/** 手填阵容按同一份结构化选项校验，不额外接受未声明的 0 或截断可选负值。 */
export function assertLineup(script: ScriptDocument, deal: readonly string[], count = deal.length) {
  if (new Set(deal).size !== deal.length || deal.some(id => !script.roles.some(role => role.id === id))) {
    throw new Error('阵容角色不存在或重复')
  }
  const roles = deal.map(id => script.roles.find(role => role.id === id)!)
  const base = playerCounts[count]
  if (!base) throw new Error('标准人数应在 5～15 之间')
  const actual = { ...base }
  for (const team of Object.keys(actual) as (keyof Counts)[]) actual[team] = roles.filter(role => teamOf(role) === team).length
  const options = setupCountOptions(count, roles)
  if (!options.some(option => (Object.keys(actual) as (keyof Counts)[]).every(team => option[team] === actual[team]))) {
    const expected = options.map(option => `${option.townsfolk}/${option.outsider}/${option.minion}/${option.demon}`).join(' 或 ')
    throw new Error(`阵容人数不符合配置要求（镇民/外来者/爪牙/恶魔）：可选 ${expected || '无'}，实际 ${actual.townsfolk}/${actual.outsider}/${actual.minion}/${actual.demon}`)
  }
  return actual
}

/** 显式测试/回放保留历史随机流；普通开局直接从密码学随机源取无取模偏差的整数索引。 */
export function randomLineup(script: ScriptDocument, count: number, random?: () => number, eligible?: ReadonlySet<string>) {
  const drawIndex: DrawIndex = random ? upper => Math.floor(random() * upper) : upper => randomInt(upper)
  const base = playerCounts[count]
  if (!base) throw new Error('标准人数应在 5～15 之间')
  const pool = (team: string) => shuffleByIndex(script.roles.filter(role => teamOf(role) === team &&
    (!eligible || eligible.has(role.id))), drawIndex)
  const minionPool = pool('minion'), demonPool = pool('demon')
  const townsfolkPool = pool('townsfolk'), outsiderPool = pool('outsider')
  const combinations = (items: RoleEntry[], size: number): RoleEntry[][] => size === 0 ? [[]]
    : items.flatMap((item, index) => combinations(items.slice(index + 1), size - 1).map(rest => [item, ...rest]))
  const setups = demonPool.flatMap(demon => combinations(minionPool, base.minion).flatMap(minions =>
    setupCountOptions(count, [...minions, demon]).flatMap(counts =>
      counts.outsider > outsiderPool.length || counts.townsfolk > townsfolkPool.length
        ? [] : [{ minions, demons: [demon], counts }])))
  const setup = setups.length ? setups[drawIndex(setups.length)] : undefined
  if (!setup) throw new Error('角色池不足以满足本局人数比例和角色配置调整')
  const { minions, demons, counts } = setup
  const roles = [...townsfolkPool.slice(0, counts.townsfolk), ...outsiderPool.slice(0, counts.outsider), ...minions, ...demons]
  if (roles.length !== count || minions.length !== base.minion || demons.length !== 1) {
    throw new Error('角色池不足以满足本局人数比例和角色配置调整')
  }
  const deal = shuffleByIndex(roles.map(role => role.id), drawIndex)
  assertLineup(script, deal, count)
  return { deal, counts }
}
