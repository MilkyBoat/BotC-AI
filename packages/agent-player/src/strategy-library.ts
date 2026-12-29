import type { AdjudicatorStrategy, PlayerStrategy, PublicHostStrategy } from '../../contracts/src/materials.ts'

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const strings = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every(item => typeof item === 'string' && item.trim().length > 0)

export interface StrategyLibrary {
  format: 'strategy-library/1'
  rulesVersion: string
  player: Omit<PlayerStrategy, 'rulesVersion'>
  publicHost: Omit<PublicHostStrategy, 'rulesVersion'>
  privateAdjudicator: Omit<AdjudicatorStrategy, 'rulesVersion' | 'roleAdvice'> & { roleAdvice: Record<string, string[]> }
}

function readPlayer(value: unknown): Omit<PlayerStrategy, 'rulesVersion'> {
  if (!isRecord(value) || !strings(value.common) || !strings(value.negotiationStyles) || !strings(value.evilNotes) ||
      !strings(value.good) || !strings(value.poll) || !isRecord(value.demon) || !isRecord(value.minion) ||
      !isRecord(value.evil) || !isRecord(value.neutral)) throw new Error('玩家策略缺少必要文本段')
  for (const [name, group, keys] of [
    ['恶魔', value.demon, ['knownTeam', 'knownBluffsOnly', 'unknown']],
    ['爪牙', value.minion, ['knownDemon', 'unknown']],
    ['邪恶', value.evil, ['known', 'unknown']],
    ['中立', value.neutral, ['base', 'staleOpening', 'evil', 'good']],
  ] as const) {
    for (const key of keys) {
      if (typeof group[key] !== 'string' || !group[key].trim()) throw new Error(`${name}策略缺少 ${key}`)
    }
  }
  if (value.roleAdvice !== undefined && (!isRecord(value.roleAdvice) ||
      Object.values(value.roleAdvice).some(entry => !strings(entry)))) throw new Error('玩家角色建议格式无效')
  return value as unknown as Omit<PlayerStrategy, 'rulesVersion'>
}

/** 策略资产和规则库一起使用：先校验结构，再按规则版本精确绑定。 */
export function readStrategyLibrary(value: unknown): StrategyLibrary {
  if (!isRecord(value) || value.format !== 'strategy-library/1' || typeof value.rulesVersion !== 'string' ||
      !value.rulesVersion.trim() || !isRecord(value.player) || !isRecord(value.publicHost) ||
      !isRecord(value.privateAdjudicator)) throw new Error('策略库需要格式标记、规则版本和玩家、公开主持、私密裁定策略')
  const player = readPlayer(value.player)
  if (!strings(value.publicHost.instructions)) throw new Error('公开主持策略缺少发言指导')
  const privateAdjudicator = value.privateAdjudicator
  if (!strings(privateAdjudicator.general) || typeof privateAdjudicator.drunkPoison !== 'string' ||
      typeof privateAdjudicator.bluffs !== 'string' || !isRecord(privateAdjudicator.roleAdvice) ||
      Object.values(privateAdjudicator.roleAdvice).some(entry => !strings(entry))) {
    throw new Error('私密裁定策略缺少必要文本段')
  }
  return {
    format: 'strategy-library/1',
    rulesVersion: value.rulesVersion,
    player,
    publicHost: { instructions: [...(value.publicHost.instructions as string[])] },
    privateAdjudicator: {
      general: [...(privateAdjudicator.general as string[])],
      drunkPoison: privateAdjudicator.drunkPoison,
      bluffs: privateAdjudicator.bluffs,
      roleAdvice: Object.fromEntries(Object.entries(privateAdjudicator.roleAdvice).map(([id, lines]) => [id, [...(lines as string[])]])),
    },
  }
}

export function bindStrategyLibrary(value: unknown, rulesVersion: string): StrategyLibrary {
  const strategy = readStrategyLibrary(value)
  if (strategy.rulesVersion !== rulesVersion) {
    throw new Error(`策略库版本 ${strategy.rulesVersion} 与本桌规则版本 ${rulesVersion} 不一致`)
  }
  return strategy
}

export function selectPublicHostStrategy(strategy: StrategyLibrary): PublicHostStrategy {
  return { rulesVersion: strategy.rulesVersion, instructions: [...strategy.publicHost.instructions] }
}

/** 仅给私密说书人：本桌可用角色池决定注入哪些角色建议，整段只随会话首次或变化注入。 */
export function selectAdjudicatorStrategy(
  strategy: StrategyLibrary, availableRoleIds: readonly string[],
): AdjudicatorStrategy {
  const roleAdvice = availableRoleIds.flatMap(roleId => strategy.privateAdjudicator.roleAdvice[roleId] ?? [])
  return {
    rulesVersion: strategy.rulesVersion,
    general: [...strategy.privateAdjudicator.general],
    drunkPoison: strategy.privateAdjudicator.drunkPoison,
    bluffs: strategy.privateAdjudicator.bluffs,
    roleAdvice,
  }
}

/** 仅给本席：角色建议随本席感知角色选择，不向玩家暴露真实阵容或其他角色建议。 */
export function selectPlayerStrategy(strategy: StrategyLibrary, perceivedRoleId?: string): PlayerStrategy {
  const roleAdvice = perceivedRoleId ? strategy.player.roleAdvice?.[perceivedRoleId] : undefined
  return {
    rulesVersion: strategy.rulesVersion,
    ...strategy.player,
    ...(roleAdvice ? { roleAdvice: { [perceivedRoleId!]: [...roleAdvice] } } : { roleAdvice: {} }),
  }
}
