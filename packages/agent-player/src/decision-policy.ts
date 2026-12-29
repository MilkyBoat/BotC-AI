import type { PlayerStrategy, SeatMaterials } from '../../contracts/src/materials.ts'

/** 玩家策略只读取本席获授权的材料，不接触真实阵容或其他席位的私密信息。 */
export interface PlayerGuidanceMaterials extends Pick<SeatMaterials, 'book' | 'identity' | 'openingKnowledge'> {
  /** 服务端按本席感知身份/规则版本下发的玩家策略；不是公共角色卡字段。 */
  strategy?: PlayerStrategy
  /**
   * 调用方从本席最新可见身份事件传入的感知阵营。
   * 这是感知值，禁止传真实阵营；优先于开局材料，缺失时才按感知角色卡判断。
   */
  perceivedAlignment?: 'good' | 'evil' | null
}

const teamNames = {
  demon: new Set(['恶魔', 'demon']),
  minion: new Set(['爪牙', 'minion']),
  good: new Set(['镇民', 'townsfolk', '外来者', 'outsider', '旅行者', 'traveler', 'traveller']),
}

function perceivedTeam(materials?: PlayerGuidanceMaterials): string | undefined {
  const roleId = materials?.identity?.roleId
  if (!roleId) return undefined
  return materials?.book.roleCards.find(role => role.id === roleId)?.team.trim().toLowerCase()
}

function openingKinds(materials?: PlayerGuidanceMaterials): Set<string> {
  return new Set(materials?.openingKnowledge?.map(entry => entry.kind) ?? [])
}

function evilTeamData(materials?: PlayerGuidanceMaterials): { demons?: unknown; minions?: unknown } | undefined {
  const entry = materials?.openingKnowledge?.findLast(item => item.kind === 'evil-team')
  if (typeof entry?.data !== 'object' || entry.data === null || Array.isArray(entry.data)) return undefined
  return entry.data as { demons?: unknown; minions?: unknown }
}

function seatList(value: unknown): number[] {
  return Array.isArray(value)
    ? value.filter((seat): seat is number => Number.isSafeInteger(seat) && seat > 0)
    : []
}

/** 只有 evil-team 里存在有效席位时才称为已知，空数组或坏数据不冒充名单。 */
function hasKnownSeats(materials: PlayerGuidanceMaterials | undefined, key: 'demons' | 'minions'): boolean {
  return seatList(evilTeamData(materials)?.[key]).length > 0
}

function hasKnownBluffs(materials?: PlayerGuidanceMaterials): boolean {
  const entry = materials?.openingKnowledge?.findLast(item => item.kind === 'evil-bluffs')
  return Array.isArray(entry?.data) && entry.data.some(roleId => typeof roleId === 'string' && roleId.trim().length > 0)
}

type StrategySide = 'demon' | 'minion' | 'evil' | 'good' | 'neutral'

/** 只按本席当前感知身份/阵营分流，开局告知只辅助判断当前有哪些已知队友或伪装。 */
function strategySide(materials?: PlayerGuidanceMaterials): StrategySide {
  const alignment = materials?.perceivedAlignment
  if (alignment === 'good') return 'good'
  const team = perceivedTeam(materials)
  if (alignment === 'evil') {
    if (team && teamNames.demon.has(team)) return 'demon'
    if (team && teamNames.minion.has(team)) return 'minion'
    return 'evil'
  }
  if (team && teamNames.demon.has(team)) return 'demon'
  if (team && teamNames.minion.has(team)) return 'minion'
  if (team && teamNames.good.has(team)) return 'good'
  // 没有当前感知身份或感知阵营时保持中性；开局记录只是当时资料，不能单独断言当前属于哪一侧。
  return 'neutral'
}

function evilGuidance(side: Exclude<StrategySide, 'good' | 'neutral'>, strategy: PlayerStrategy, materials?: PlayerGuidanceMaterials): string[] {
  const knownTeam = hasKnownSeats(materials, 'minions')
  const knownDemon = hasKnownSeats(materials, 'demons')
  const knownBluffs = hasKnownBluffs(materials)
  const lines: string[] = []
  if (side === 'demon') {
    lines.push(knownTeam ? strategy.demon.knownTeam : knownBluffs ? strategy.demon.knownBluffsOnly : strategy.demon.unknown)
  } else if (side === 'minion') {
    lines.push(knownDemon ? strategy.minion.knownDemon : strategy.minion.unknown)
  } else {
    lines.push(knownTeam || knownDemon || knownBluffs ? strategy.evil.known : strategy.evil.unknown)
  }
  lines.push(...strategy.evilNotes)
  return lines
}

function neutralGuidance(strategy: PlayerStrategy, materials?: PlayerGuidanceMaterials): string[] {
  return [
    strategy.neutral.base,
    ...(openingKinds(materials).size ? [strategy.neutral.staleOpening] : []),
    strategy.neutral.evil,
    strategy.neutral.good,
  ]
}

/** 公聊轮询只报新增的关键事实，避免把自由讨论的推理压进串行轮询窗口。 */
export function playerPollGuidance(strategy?: PlayerStrategy): string {
  if (!strategy) return '当前是公聊轮询，只决定是否公布一条新的关键信息；没有新信息就跳过，不寒暄、不推理、不指控。'
  return strategy.poll.join(' ')
}

export function playerDecisionGuidance(seat: number, materials?: PlayerGuidanceMaterials): string {
  const strategy = materials?.strategy
  if (!strategy) return '根据本席感知身份、合法已知信息和当前合法行动独立判断。策略提示不是强制任务；没有需要推进的事时可以不说、不行动或暂留线索。'
  const side = strategySide(materials)
  const styles = strategy.negotiationStyles
  const common = [
    strategy.common[0]!,
    styles[(seat - 1) % styles.length]!,
    ...strategy.common.slice(1),
    ...(strategy.roleAdvice ? Object.values(strategy.roleAdvice).flat() : []),
  ]
  const specific = side === 'demon' || side === 'minion' || side === 'evil'
    ? evilGuidance(side, strategy, materials)
    : side === 'good' ? strategy.good : neutralGuidance(strategy, materials)
  return [...common, ...specific].join('\n')
}
