import type { Context } from '@deepseek-ai/cordis'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import BasicCompactionEngine from '@deepseek-ai/dsh-compaction-basic'
import type { BasicCompactionConfig } from '@deepseek-ai/dsh-compaction-basic'

/** 玩家、私密裁定和公开主持共用的模型上下文容量；与单次输出上限 maxTokens 分开。 */
export const dshContextWindow = 200_000

/**
 * 挂载官方 rc.4 的自动压缩最小链：只装 token-meter 与 compaction-basic，
 * 不启用工具结果裁剪、不注册 /compact 命令，也不挂文件/命令/MCP 工具。
 * 必须在 session-store、session-projection、llm 之后调用。
 *
 * 配置必须按调用方实际的路由输出预留来定。否则在 200k 上下文窗口下，官方默认
 * `headroomTokens=65536` 叠加 `maxTokens=128000` 会让压缩阈值只剩约 6.4k
 * （`min(200000*0.8, 200000-128000-65536)`），长会话很快在工具循环中异常；这里
 * 让阈值按窗口比例走，余量只为窗口保留少量空间，避免把正常历史提前挤成压缩。
 *
 * `reservedOutputTokens` 的语义必须与 SDK 的 `reservedCompletionTokens(header,
 * info.defaultMaxTokens)` 一致：它是实际请求路由会预留的输出上限，0 表示该适配器
 * 没有声明默认输出上限，不能凭空假设一个数字。
 */
export function compactionConfig(reservedOutputTokens: number, contextWindow = dshContextWindow): BasicCompactionConfig {
  const reserved = Math.floor(reservedOutputTokens)
  if (!Number.isFinite(reserved) || reserved < 0) throw new Error('压缩预留输出上限需为非负整数')
  if (!Number.isSafeInteger(contextWindow) || contextWindow <= 0) throw new Error('压缩窗口上下文容量需为正整数')
  const messageBudgetTokens = contextWindow - reserved
  if (messageBudgetTokens <= 4096) {
    throw new Error(`模型输出预留 ${reserved} 超过上下文窗口 ${contextWindow} 可用于输入的空间，请降低输出上限`)
  }
  // 缩略摘要保留 16%，并留出至少一次摘要输出和余量；不要低于 retain 的比例。
  const summaryCap = Math.min(16_384, Math.max(2048, Math.floor(messageBudgetTokens / 8)))
  return {
    thresholdRatio: 0.8,
    headroomTokens: summaryCap,
    retainRatio: 0.16,
    maxTokens: summaryCap,
    maxOverflowRetries: 2,
  }
}

export async function mountDshCompaction(
  ctx: Context, reservedOutputTokens = 0, contextWindow = dshContextWindow,
): Promise<void> {
  await ctx.plugin(TokenMeter)
  await ctx.plugin(BasicCompactionEngine, compactionConfig(reservedOutputTokens, contextWindow))
}

/**
 * 按当前已注册路由解析窗口与输出预留后挂载压缩。这里读取的 `context` 和
 * `defaultMaxTokens` 正是 SDK `resolveCompactSpec()` 使用的同一组模型信息，
 * 避免 Worker 估算的上下文窗口/输出预留与 SDK 实际计费不一致。
 */
export async function mountDshCompactionForRoute(ctx: Context, provider: string, model: string): Promise<void> {
  const info = await ctx.llm.resolveModelInfo(provider, model)
  await mountDshCompaction(ctx, info.defaultMaxTokens ?? 0, info.context?.contextWindow ?? dshContextWindow)
}
