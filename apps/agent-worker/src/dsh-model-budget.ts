export function readDshOutputBudget(value: string | undefined): number {
  if (value === undefined) return 65536
  const maxTokens = Number(value)
  if (!/^[0-9]+$/.test(value.trim()) || !Number.isInteger(maxTokens) || maxTokens < 1 || maxTokens > 384000) {
    throw new Error('BOTC_MODEL_MAX_TOKENS 需为 1 到 384000 的整数')
  }
  return maxTokens
}

/**
 * 玩家、私密裁定和公开主持共用的思考档。默认 high；显式 off/low 继续用于旧对照。
 * mid/medium 保留旧配置兼容：DSH 使用 medium，DeepSeek 线上映射为 high。
 * provider 不是 DeepSeek 时由运行时按标准 OpenAI reasoning_effort 能力发送，不套用 DeepSeek thinking 字段。
 */
export type DshReasoning = 'off' | 'low' | 'medium' | 'high'

export function readDshReasoning(value: string | undefined): DshReasoning {
  const normalized = value?.trim().toLowerCase()
  if (!normalized) return 'high'
  if (normalized === 'off') return 'off'
  if (normalized === 'low') return 'low'
  if (normalized === 'mid' || normalized === 'medium') return 'medium'
  if (normalized === 'high') return 'high'
  throw new Error('BOTC_MODEL_REASONING 仅支持 off、low、mid/medium 或 high')
}

/** 私密裁定者可用独立思考档；未设置时沿用玩家档（默认 high），显式 off/low 可单独覆盖。 */
export function readModeratorReasoning(value: string | undefined, fallback: DshReasoning): DshReasoning {
  return value === undefined ? fallback : readDshReasoning(value)
}

/** 启动链共用：玩家/私密裁定共用 worker 的实际思考档。 */
export function readWorkerReasoning(env: NodeJS.ProcessEnv) {
  const reasoning = readDshReasoning(env.BOTC_MODEL_REASONING)
  return { reasoning, moderatorReasoning: readModeratorReasoning(env.BOTC_MODERATOR_MODEL_REASONING, reasoning) }
}

/** 公开主持独立进程的思考档；默认 high，可用同一环境变量显式收紧。 */
export function readPublicHostReasoning(env: NodeJS.ProcessEnv): DshReasoning {
  return readDshReasoning(env.BOTC_MODEL_REASONING)
}
