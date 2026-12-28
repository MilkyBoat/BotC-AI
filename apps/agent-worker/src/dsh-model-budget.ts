export function readDshOutputBudget(value: string | undefined): number {
  if (value === undefined) return 65536
  const maxTokens = Number(value)
  if (!/^[0-9]+$/.test(value.trim()) || !Number.isInteger(maxTokens) || maxTokens < 1 || maxTokens > 384000) {
    throw new Error('BOTC_MODEL_MAX_TOKENS 需为 1 到 384000 的整数')
  }
  return maxTokens
}

/**
 * 玩家思考档：off 禁用思考；low 对应 DSH effort low、线上 low；
 * mid/medium 统一到 DSH effort medium，线上 DeepSeek 映射为 high（官方没有独立中档）；字面 high 不接受。
 */
export type DshReasoning = 'off' | 'low' | 'medium'

export function readDshReasoning(value: string | undefined): DshReasoning {
  const normalized = value?.trim().toLowerCase()
  if (!normalized || normalized === 'off') return 'off'
  if (normalized === 'low') return 'low'
  if (normalized === 'mid' || normalized === 'medium') return 'medium'
  throw new Error('BOTC_MODEL_REASONING 仅支持 off、low 或 mid/medium')
}

/** 私密裁定者可用独立思考档；未设置时沿用玩家档，显式 off 可单独关闭。 */
export function readModeratorReasoning(value: string | undefined, fallback: DshReasoning): DshReasoning {
  return value === undefined ? fallback : readDshReasoning(value)
}
