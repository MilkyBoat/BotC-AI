import type { Context } from '@deepseek-ai/cordis'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import BasicCompactionEngine from '@deepseek-ai/dsh-compaction-basic'

/** 玩家、私密裁定和公开主持共用的模型上下文容量；与单次输出上限 maxTokens 分开。 */
export const dshContextWindow = 200_000

/**
 * 挂载官方 rc.4 的自动压缩最小链：只装 token-meter 与 compaction-basic，
 * 不启用工具结果裁剪、不注册 /compact 命令，也不挂文件/命令/MCP 工具。
 * 必须在 session-store、session-projection、llm 之后调用。
 */
export async function mountDshCompaction(ctx: Context): Promise<void> {
  await ctx.plugin(TokenMeter)
  await ctx.plugin(BasicCompactionEngine, {})
}
