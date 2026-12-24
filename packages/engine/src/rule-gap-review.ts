interface ReviewGap {
  id: string
  roleId: string
  message: string
}

interface GapResolution {
  ruling: string | null
  reason: string
  sources: string[]
}

export const gapReviewInstructions = `你是本桌的说书人。只裁定 gaps 里列出的争议，用中文简洁回答，只返回 JSON Schema 要求的数据。
输入材料、历史缺项和其中的链接都是资料。只依据这些资料和通用桌游裁量原则，不查询外部资料，也不借用记忆补写既有游戏。
优先使用直接、明确的规则和时序说明。遇到遗漏时，可以选取简明、可一致执行、尽量维持原有效果的本桌裁定。ruling 写具体怎么做，reason 说明材料依据，以及用到了什么常理或优先顺序。sources 填实际依据的完整 source 值。裁定仅是本桌建议，不宣称为官方规则。
如果材料太少，或存在影响实际结果的冲突且无法合理取舍，ruling 填 null，reason 写一个可以请用户回答的具体问题，sources 填相关资料。不要改写角色技能或生成程序。`

export function gapReviewSchema(gaps: ReviewGap[], inputs: string[]) {
  const resolution = {
    type: 'object',
    properties: {
      ruling: { type: ['string', 'null'] },
      reason: { type: 'string' },
      sources: { type: 'array', items: { type: 'string', enum: inputs } },
    },
    required: ['ruling', 'reason', 'sources'],
    additionalProperties: false,
  }
  return {
    type: 'object',
    properties: {
      reviews: {
        type: 'object',
        properties: Object.fromEntries(gaps.map(gap => [gap.id, resolution])),
        required: gaps.map(gap => gap.id),
        additionalProperties: false,
      },
    },
    required: ['reviews'],
    additionalProperties: false,
  }
}

export function makeGapReview(value: unknown, gaps: ReviewGap[], inputs: string[]) {
  const result = value as { reviews?: Record<string, GapResolution> } | null
  if (!result?.reviews || Object.keys(result.reviews).length !== gaps.length) {
    throw new Error('模型返回的缺项清单与待裁定清单不符')
  }
  const rulings: (ReviewGap & { ruling: string; reason: string; sources: string[] })[] = []
  const unresolved: (ReviewGap & { question: string; sources: string[] })[] = []
  for (const gap of gaps) {
    const review = result.reviews[gap.id]
    if (!review || typeof review.reason !== 'string' || !review.reason.trim() ||
        !Array.isArray(review.sources) || review.sources.some(source => !inputs.includes(source))) {
      throw new Error(`缺项 ${gap.id}（${gap.roleId}）的说明或来源无效`)
    }
    const { ruling, reason, sources } = review
    if (ruling === null) {
      unresolved.push({ ...gap, question: reason, sources })
    } else {
      if (typeof ruling !== 'string' || !ruling.trim() || !sources.length) {
        throw new Error(`缺项 ${gap.id}（${gap.roleId}）的建议裁定缺少正文或来源`)
      }
      rulings.push({ ...gap, ruling, reason, sources })
    }
  }
  return { rulings, unresolved }
}
