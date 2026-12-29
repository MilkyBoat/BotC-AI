import type { JsonSchemaNode, ParameterPropertySpec, ParameterSchemaSpec } from '@deepseek-ai/dsh-tools'
import type { GrimoireTool } from '../../../packages/contracts/src/rules.ts'

type OperationFields<Op extends GrimoireTool['op']> = {
  [Field in Exclude<keyof Extract<GrimoireTool, { op: Op }>, 'op'>]: ParameterPropertySpec & { required: true }
}

function operation<const Op extends GrimoireTool['op'], const Fields extends OperationFields<Op>>(
  op: Op, description: string, fields: Fields,
) {
  return {
    type: 'object',
    description,
    additionalProperties: false,
    properties: { op: { type: 'string', const: op, required: true }, ...fields },
  } as const
}

const seat = { type: 'integer', required: true } as const
const id = { type: 'string', required: true } as const
const text = { type: 'string', required: true } as const
const flag = { type: 'boolean', required: true } as const
const roleId = { type: 'string', required: true } as const
const nullableRoleId = { oneOf: [{ type: 'string' }, { type: 'null' }], required: true } as const
const alignment = { type: 'string', enum: ['good', 'evil'], required: true } as const
const expires = {
  required: true,
  description: '持续到指定阶段和天数。无明确截止时填 null。',
  oneOf: [
    { type: 'null' },
    { type: 'object', additionalProperties: false, properties: {
      phase: { type: 'string', enum: ['night', 'dawn', 'dayEnd'], required: true },
      day: seat,
    } },
  ],
} as const

const operations = [
  operation('mark', '写入不改变规则状态的记忆标记', {
    id, target: seat, label: text, value: { type: 'json', required: true }, expires,
  }),
  operation('effect', '施加实际生效的持续状态', {
    id, target: seat, expires,
    status: { type: 'string', enum: ['poisoned', 'drunken', 'disabled', 'protected', 'suppressed',
      'abilityAfterDeath', 'apparentDead'], required: true },
    policy: { type: 'string', enum: ['persistent', 'source-alive', 'source-active', 'source-role'], required: true },
  }),
  operation('remove', '撤掉一个已存在的标记或效果', { id }),
  operation('ability', '设置获得的附加能力，null 清除', { target: seat, roleId: nullableRoleId }),
  operation('role', '改变实际角色', { target: seat, roleId }),
  operation('alignment', '改变实际阵营', { target: seat, alignment }),
  operation('perceived', '调整玩家感知的角色或阵营，null 恢复相应默认值', {
    target: seat,
    roleId: nullableRoleId,
    alignment: { oneOf: [{ type: 'string', enum: ['good', 'evil'] }, { type: 'null' }], required: true },
  }),
  operation('wake', '记录目标玩家是否醒来', { target: seat, awake: flag }),
  operation('kill', '按对应原因处理死亡', {
    target: seat,
    cause: { type: 'string', enum: ['demon', 'execution', 'ability', 'unpreventable'], required: true },
  }),
  operation('revive', '复活目标并决定是否重置能力', { target: seat, resetAbility: flag }),
  operation('death', '仅在 beforeDeath 裁定拦截死亡或保留原判定', { target: seat, prevent: flag }),
  operation('suppressDeaths', '归档当夜是否忽略之后常规恶魔造成的死亡', { suppressDemon: flag }),
  operation('vote', '仅在 afterVote 裁定一票是否有效', { target: seat, counts: flag }),
  operation('nomination', '仅在 nomination 裁定一项提名是否取消', { cancel: flag }),
  operation('schedule', '把目标玩家排入指定阶段的行动队列', {
    target: seat, hook: { type: 'string', enum: ['firstNight', 'night', 'day'], required: true },
  }),
  operation('holdWin', '暂停或恢复自动胜负判定', { hold: flag }),
  operation('win', '提交规则决定的胜负，放在本次事务的最后', { winner: alignment }),
  operation('ask', '请指定玩家选择一项。使用时单独提交本条操作', {
    target: seat,
    question: text,
    candidates: { type: 'array', items: { type: 'string' }, required: true, description: '非空的唯一候选列表' },
  }),
  operation('message', '按明确的受众发放本次规则信息', {
    audience: {
      required: true,
      description: 'public 向全桌发放，或提供非空数组，成员为座号或 moderator。',
      oneOf: [
        { type: 'string', const: 'public' },
        { type: 'array', items: { oneOf: [{ type: 'integer' }, { type: 'string', const: 'moderator' }] } },
      ],
    },
    text,
  }),
] as const

const rulingFields = {
  mode: {
    type: 'string', enum: ['normal', 'exception'], required: true,
    description: '按常规规则裁定选 normal；只有本次触发有依据要求例外时选 exception。',
  },
  reason: { ...text, description: '用简短文字写清本次裁定的规则依据。' },
} as const

type RulingFields = typeof rulingFields

/** 按当前窗口授权的 allowedOps 生成裁定工具参数；旧窗口未声明时保留旧操作，但不包含 suppressDeaths。 */
export function adjudicationToolParametersFor(allowedOps?: readonly GrimoireTool['op'][], constraints: readonly string[] = []): ParameterSchemaSpec {
  const visible = operations.filter(operation => {
    const op = operation.properties.op.const
    if (allowedOps === undefined) return op !== 'suppressDeaths'
    return allowedOps.includes(op)
  })
  const items = (visible.length === 1
    ? visible[0]!
    : visible.length > 1
      ? { oneOf: [...visible] }
      : { type: 'object', additionalProperties: false, properties: {} }) as unknown as ParameterPropertySpec
  const constraintText = constraints.length ? ` 当前窗口约束：${constraints.join('；')}` : ''
  return {
    ...rulingFields,
    tools: {
      type: 'array', required: true,
      description: `按实际执行顺序列出本次操作，最多 64 项。规则明确无需更改或通知时填 []。${constraintText}`,
      items,
    },
  }
}

export const adjudicationToolParameters = adjudicationToolParametersFor()
