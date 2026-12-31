import type { PublicHostView } from './table.ts'

/**
 * 公开主持发言绑定的当日阶段指纹；Worker 生成、服务端校验共用这一份序列化。
 * 字段及其顺序即协议的一部分：新增或重排字段会改变同一阶段的指纹，必须同步两端发布。
 */
export function publicHostStageFingerprint(view: Pick<PublicHostView, 'phase' | 'day'>): string | null {
  if (view.phase !== 'playing' || !view.day) return null
  const day = view.day
  return JSON.stringify({
    day: day.day,
    stage: day.stage,
    speechSeat: day.speechTurn?.seat ?? null,
    speechDeadline: day.speechTurn?.deadline ?? null,
    publicStartsAt: day.publicStartsAt,
    discussionEndsAt: day.discussionEndsAt,
    remainingNominators: day.remainingNominators,
    pendingExecution: day.pendingExecution,
  })
}
