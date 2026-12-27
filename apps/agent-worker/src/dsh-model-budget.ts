export function readDshOutputBudget(value: string | undefined): number {
  if (value === undefined) return 65536
  const maxTokens = Number(value)
  if (!/^[0-9]+$/.test(value.trim()) || !Number.isInteger(maxTokens) || maxTokens < 1 || maxTokens > 384000) {
    throw new Error('BOTC_MODEL_MAX_TOKENS 需为 1 到 384000 的整数')
  }
  return maxTokens
}
