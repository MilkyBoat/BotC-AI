export function readDshOutputBudget(value: string | undefined): number {
  if (value === undefined) return 65536
  const maxTokens = Number(value)
  if (!/^[0-9]+$/.test(value.trim()) || !Number.isInteger(maxTokens) || maxTokens < 1 || maxTokens > 384000) {
    throw new Error('BOTC_MODEL_MAX_TOKENS 需为 1 到 384000 的整数')
  }
  return maxTokens
}

export type DshReasoning = 'off' | 'low'

/** 玩家试局可选 low 思考档；未设置或 off 时沿用禁用思考。 */
export function readDshReasoning(value: string | undefined): DshReasoning {
  const normalized = value?.trim().toLowerCase()
  if (!normalized || normalized === 'off') return 'off'
  if (normalized === 'low') return 'low'
  throw new Error('BOTC_MODEL_REASONING 仅支持 off 或 low')
}

/** 私密裁定者可用独立思考档；未设置时沿用玩家档，显式 off 可单独关闭。 */
export function readModeratorReasoning(value: string | undefined, fallback: DshReasoning): DshReasoning {
  return value === undefined ? fallback : readDshReasoning(value)
}
