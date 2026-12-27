import type { ScriptDocument, RoleEntry } from '../../script-format/src/index.ts'

export const playerCounts: Record<number, { townsfolk: number; outsider: number; minion: number; demon: number }> = {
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
export function shuffle<T>(items: readonly T[], random: () => number): T[] {
  const result = [...items]
  for (let end = result.length - 1; end > 0; end--) {
    const index = Math.floor(random() * (end + 1))
    ;[result[end], result[index]] = [result[index]!, result[end]!]
  }
  return result
}
const teamOf = (role: RoleEntry) => typeof role.source === 'object' ? String(role.source.team) : ''
const nameOf = (role: RoleEntry) => typeof role.source === 'object' ? String(role.source.name) : role.id

export function expectedCounts(script: ScriptDocument, deal: readonly string[], count: number, godfatherDelta: number) {
  const base = playerCounts[count]
  if (!base) throw new Error('标准人数应在 5～15 之间')
  const names = deal.map(id => nameOf(script.roles.find(role => role.id === id)!))
  const delta = (names.includes('男爵') ? 2 : 0) + (names.includes('方古') ? 1 : 0) +
    (names.includes('教父') ? godfatherDelta : 0) - (names.includes('亡骨魔') ? 1 : 0)
  // 外来者不足时不能为负：亡骨魔在无外来者可减的配置下不补镇民。
  const outsider = Math.max(0, base.outsider + delta)
  return { ...base, townsfolk: base.townsfolk + base.outsider - outsider, outsider }
}

export function randomLineup(script: ScriptDocument, count: number, random: () => number, eligible?: ReadonlySet<string>) {
  const base = playerCounts[count]
  if (!base) throw new Error('标准人数应在 5～15 之间')
  const pool = (team: string) => shuffle(script.roles.filter(role => teamOf(role) === team &&
    (!eligible || eligible.has(role.id))), random)
  const minionPool = pool('minion'), demonPool = pool('demon')
  const townsfolkPool = pool('townsfolk'), outsiderPool = pool('outsider')
  const combinations = (items: RoleEntry[], size: number): RoleEntry[][] => size === 0 ? [[]]
    : items.flatMap((item, index) => combinations(items.slice(index + 1), size - 1).map(rest => [item, ...rest]))
  const setups = demonPool.flatMap(demon => combinations(minionPool, base.minion).flatMap(minions => {
    const deltas = minions.some(role => nameOf(role) === '教父') ? [-1, 1] : [0]
    return deltas.flatMap(godfatherDelta => {
      const counts = expectedCounts(script, [...minions, demon].map(role => role.id), count, godfatherDelta)
      return counts.outsider < 0 || counts.outsider > outsiderPool.length || counts.townsfolk > townsfolkPool.length
        ? [] : [{ minions, demons: [demon], counts, godfatherDelta }]
    })
  }))
  const setup = setups[Math.floor(random() * setups.length)]
  if (!setup) throw new Error('角色池不足以满足本局人数比例和角色配置调整')
  const { minions, demons, counts, godfatherDelta } = setup
  const townsfolk = townsfolkPool.slice(0, counts.townsfolk)
  const outsiders = outsiderPool.slice(0, counts.outsider)
  const roles = [...townsfolk, ...outsiders, ...minions, ...demons]
  if (counts.outsider < 0 || roles.length !== count || minions.length !== base.minion || demons.length !== 1) {
    throw new Error('角色池不足以满足本局人数比例和角色配置调整')
  }
  const deal = shuffle(roles.map(role => role.id), random)
  assertLineup(script, deal, godfatherDelta)
  return { deal, counts, godfatherDelta }
}

export function assertLineup(script: ScriptDocument, deal: readonly string[], godfatherDelta = 0) {
  if (new Set(deal).size !== deal.length || deal.some(id => !script.roles.some(role => role.id === id))) {
    throw new Error('阵容角色不存在或重复')
  }
  const expected = expectedCounts(script, deal, deal.length, godfatherDelta)
  for (const [team, count] of Object.entries(expected)) {
    if (deal.filter(id => teamOf(script.roles.find(role => role.id === id)!) === team).length !== count) {
      throw new Error(`阵容的 ${team} 人数不符合配置要求：需要 ${count}，实际 ${deal.filter(id => teamOf(script.roles.find(role => role.id === id)!) === team).length}`)
    }
  }
}
