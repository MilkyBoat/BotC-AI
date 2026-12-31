// 这份结构同时约束模型输出和外部规则文件。
import type { PublicSpeechRule } from '../../contracts/src/materials.ts'
type Scalar = string | number | boolean | null
export type Value = Scalar | Value[] | { [key: string]: Value }
export type Expression = Scalar | Expression[] | { fn: Operation; args: Expression[] }
export type JugglerGuess = { seat: number; roleId: string }
export const operations = [
  'get', 'actor', 'players', 'role', 'team', 'name', 'hasHook', 'now', 'roleActsFirstNight',
  'eq', 'not', 'and', 'or', 'gt', 'gte', 'lt', 'lte', 'add', 'sub', 'mul', 'mod', 'min',
  'includes', 'append', 'remove', 'unique', 'take', 'count', 'at', 'record', 'field',
  'concat', 'indexOf', 'neighbors', 'nearest', 'distance', 'roleIds', 'roleTeam', 'roleName', 'assignable', 'roleActsNight', 'alignment', 'active', 'union', 'dayPhase',
] as const
type Operation = typeof operations[number]
export const stepIntents = [
  'open-nominations', 'nomination-turn', 'nomination-reason', 'nomination-response', 'ballot-intent', 'ballot-confirm',
] as const
export type StepIntent = typeof stepIntents[number]
export const hooks = [
  'setup', 'firstNight', 'night', 'day', 'death', 'dawn', 'dayEnd',
  'beforeDeath', 'afterDeath', 'nomination', 'afterVote', 'checkWin',
] as const
export type Hook = typeof hooks[number]
export type Step =
  | { op: 'set'; key: Expression; value: Expression }
  | { op: 'emit'; audience: Expression; kind: string; data: Expression }
  | { op: 'choose'; actor: Expression; candidates: Expression; save: string; timeoutMs: Expression; prompt?: Expression; intent?: StepIntent; ballotId?: string; input?: 'choose'; visibility?: 'private' | 'public' }
  | { op: 'say'; actor: Expression; save: string; timeoutMs: Expression; prompt?: Expression; intent?: StepIntent; ballotId?: string; maxLength?: Expression; input?: 'speak'; visibility?: 'private' | 'public' }
  | { op: 'open-ballot'; target: Expression; voters: Expression; timeoutMs: Expression; thinkMs?: Expression }
  | { op: 'vote'; target: Expression; voters: Expression; timeoutMs: Expression }
  | { op: 'guesses'; actor: Expression; max: Expression; save: string; timeoutMs: Expression; prompt?: Expression; seats?: Expression; roles?: Expression; input?: 'guess'; visibility?: 'private' | 'public' }
  | { op: 'if'; test: Expression; yes: Step[]; no: Step[] }
  | { op: 'loop'; test: Expression; steps: Step[] }
  | { op: 'each'; items: Expression; save: string; steps: Step[] }
  | { op: 'call'; flow: string }
  | { op: 'hook'; hook: Hook; players: Expression; track: string | null }
  | { op: 'assign'; player: Expression; role: Expression }
  | { op: 'setAlignment'; player: Expression; alignment: Expression }
  | { op: 'ability'; target: Expression; role: Expression }
  | { op: 'effect'; id: Expression; target: Expression; status: Expression; expires: Expression; policy: Expression }
  | { op: 'schedule'; target: Expression; hook: Hook }
  | { op: 'stop' }
export type ToolOp = 'mark' | 'effect' | 'remove' | 'ability' | 'role' | 'alignment' | 'perceived' | 'wake' | 'kill' | 'revive' | 'death' | 'suppressDeaths' | 'vote' | 'nomination' | 'schedule' | 'holdWin' | 'win' | 'ask' | 'message'
export interface HookCondition {
  phase?: 'night' | 'day'
  /** 变量值等于当前 dayNumber 时才成立。 */
  sameDayVariable?: string
  killCause?: 'demon' | 'execution' | 'ability' | 'unpreventable'
  deathPrevent?: boolean
  deathTargetCurrentVictim?: true
  deathCause?: 'demon' | 'execution' | 'ability' | 'unpreventable'
}
export interface ToolRule {
  op: ToolOp | ToolOp[]
  when?: HookCondition
  denyStatuses?: string[]
  constraint?: string
}
export interface EffectRule {
  /** effect id 正则；捕获组从 1 开始。 */
  match: string
  subjectGroup?: number
  subjectTeam?: string
  nearest?: { directionGroup: number; directions: Record<string, number>; team: string }
}
export interface HeldEffectRule {
  selectionKey: string
  effectId: string
  status: 'poisoned' | 'drunken' | 'disabled' | 'protected' | 'suppressed' | 'abilityAfterDeath' | 'apparentDead'
  policy: 'persistent' | 'source-alive' | 'source-active' | 'source-role'
  excludeSource?: true
}
export interface RoleMechanism {
  id: string
  /** 首夜锚点声明：beforeMinion 前置爪牙信息前，beforeDemon 位于爪牙信息与恶魔信息之间。 */
  firstNightSlot?: 'beforeMinion' | 'beforeDemon'
  /** 常规夜晚位置声明：beforeDemon 排在首个真实恶魔之前、其他正常顺位角色之后。 */
  nightSlot?: 'beforeDemon'
  /** 该角色获得能力后，若当前正在夜晚，立即按所获能力的夜序执行其该阶段一次。 */
  acquiredNightStart?: true
  /** 由本角色创建的效果按来源、候选与类别重算。 */
  effectRules?: EffectRule[]
  /** 由本角色选中的角色持有者重算的来源效果。 */
  heldEffects?: HeldEffectRule[]
  /** 基于感知角色模拟行动的角色：按感知角色时机/交互运行，但不产生真实能力效果。 */
  simulatePerceived?: { preservePerceived: true; noOwnEffect: true; selectorKey?: string }
  /** 白天主动技能所属阶段；声明后脱离提名菜单，由日间阶段入口统一开启。 */
  dayPhase?: 'private' | 'public'
  /** 该角色存活且能力有效时，全桌镇民信息类技能的真值取反；由 get("vortox") 统一读取。 */
  informationFalsifier?: true
  steps: Record<Hook, Step[]>
  sources: string[]
  assumptions: string[]
  gaps: string[]
  adjudication?: {
    rules: string
    hooks: Hook[]
    reminders: string[]
    playerFollowup?: Partial<Record<Hook, Step[]>>
    autoHooks?: Hook[]
    requiresChoice?: Hook[]
    /** 仅当条件成立才需要该阶段裁定；无声明时照常裁定。 */
    hookWhen?: Partial<Record<Hook, Expression>>
    /** 按裁定钩子声明当前窗口允许的工具操作；不声明表示沿用默认权限。 */
    allowedOps?: Partial<Record<Hook, ToolOp[]>>
    /** 提交时按真实工具字段校验的条件；与静态 allowedOps 分开，不做窗口权限反推。 */
    toolRules?: Partial<Record<Hook, ToolRule[]>>
    /** 按裁定钩子声明的附加提交约束；只用于提示，实际以引擎提交校验为准。 */
    constraints?: Partial<Record<Hook, string[]>>
    /** 自动步骤完成后按条件立即打开一次当夜裁定窗口（如造出恶魔后当夜一次裁量）。 */
    afterAuto?: { after: Hook; open: Hook; when?: HookCondition }[]
    /** 按裁定钩子声明是否附公聊取证：本席或全桌，默认取当天，可显式取前一日。 */
    publicSpeech?: Partial<Record<Hook, PublicSpeechRule>>
  }
}
export interface BaseMechanisms {
  version: string
  contract: string
  flows: { id: string; steps: Step[] }[]
}
export interface MechanismRules {
  format: 'mechanism-rules/1'
  scriptDigest: string
  inputs: string[]
  game: BaseMechanisms
  roles: RoleMechanism[]
}

const str = { type: 'string' }
const arr = (items: object) => ({ type: 'array', items })
const obj = (properties: Record<string, object>) => ({
  type: 'object', properties, required: Object.keys(properties), additionalProperties: false,
})
const optionalObj = (properties: Record<string, object>) => ({
  type: 'object', properties, additionalProperties: false,
})
const enm = (values: readonly string[]) => ({ type: 'string', enum: values })
const ref = (name: string) => ({ $ref: `#/$defs/${name}` })
const expression = ref('expression')
const steps = arr(ref('step'))
const step = (op: Step['op'], fields: Record<string, object> = {}) => obj({ op: enm([op]), ...fields })
const choice = step('choose', { actor: expression, candidates: expression, save: str, timeoutMs: expression })

const definitions = {
  expression: { anyOf: [
    { type: ['string', 'number', 'boolean', 'null'] },
    arr(expression),
    obj({ fn: enm(operations), args: arr(expression) }),
  ] },
  step: { anyOf: [
    step('set', { key: expression, value: expression }),
    step('emit', { audience: expression, kind: str, data: expression }),
    { ...choice, properties: { ...choice.properties, prompt: expression, intent: enm(stepIntents), ballotId: str, input: enm(['choose']), visibility: enm(['private', 'public']) } },
    { ...step('say', { actor: expression, save: str, timeoutMs: expression }), properties: {
      ...step('say', { actor: expression, save: str, timeoutMs: expression }).properties,
      prompt: expression, intent: enm(stepIntents), ballotId: str, maxLength: expression, input: enm(['speak']), visibility: enm(['private', 'public']),
    } },
    { ...step('open-ballot', { target: expression, voters: expression, timeoutMs: expression }), properties: { op: enm(['open-ballot']), target: expression, voters: expression, timeoutMs: expression, thinkMs: expression } },
    step('vote', { target: expression, voters: expression, timeoutMs: expression }),
    { ...step('guesses', { actor: expression, max: expression, save: str, timeoutMs: expression }), properties: { op: enm(['guesses']), actor: expression, max: expression, save: str, timeoutMs: expression, prompt: expression, seats: expression, roles: expression, input: enm(['guess']), visibility: enm(['private', 'public']) } },
    step('if', { test: expression, yes: steps, no: steps }),
    step('loop', { test: expression, steps }),
    step('each', { items: expression, save: str, steps }),
    step('call', { flow: str }),
    step('hook', { hook: enm(hooks), players: expression, track: { type: ['string', 'null'] } }),
    step('assign', { player: expression, role: expression }),
    step('setAlignment', { player: expression, alignment: expression }),
    step('ability', { target: expression, role: expression }),
    step('effect', { id: expression, target: expression, status: expression, expires: expression, policy: expression }),
    step('schedule', { target: expression, hook: enm(hooks) }),
    step('stop'),
  ] },
}
const toolOp = enm(['mark', 'effect', 'remove', 'ability', 'role', 'alignment', 'perceived', 'wake', 'kill', 'revive', 'death', 'suppressDeaths', 'vote', 'nomination', 'schedule', 'holdWin', 'win', 'ask', 'message'])
const hookCondition = optionalObj({ phase: enm(['night', 'day']), sameDayVariable: str, killCause: enm(['demon', 'execution', 'ability', 'unpreventable']), deathPrevent: { type: 'boolean' }, deathTargetCurrentVictim: { const: true }, deathCause: enm(['demon', 'execution', 'ability', 'unpreventable']) })
const toolRule = { type: 'object', properties: { op: { anyOf: [toolOp, arr(toolOp)] }, when: hookCondition, denyStatuses: arr(str), constraint: str }, required: ['op'], additionalProperties: false }
const effectRule = { type: 'object', properties: { match: str, subjectGroup: { type: 'integer' }, subjectTeam: str, nearest: obj({ directionGroup: { type: 'integer' }, directions: { type: 'object', additionalProperties: { type: 'integer' } }, team: str }) }, required: ['match'], additionalProperties: false }
const heldEffectRule = obj({ selectionKey: str, effectId: str, status: enm(['poisoned', 'drunken', 'disabled', 'protected', 'suppressed', 'abilityAfterDeath', 'apparentDead']), policy: enm(['persistent', 'source-alive', 'source-active', 'source-role']), excludeSource: { const: true } })
const publicSpeechRule = {
  type: 'object', additionalProperties: false, required: ['scope'],
  properties: { scope: enm(['seat', 'table']), previousDay: { const: true } },
}
const roleSchema = (id: object, source: object) => ({
  ...obj({ id, steps: obj(Object.fromEntries(hooks.map(hook => [hook, steps]))),
    sources: arr(source), assumptions: arr(str), gaps: arr(str) }),
  properties: { id, firstNightSlot: enm(['beforeMinion', 'beforeDemon']), nightSlot: enm(['beforeDemon']), acquiredNightStart: { const: true }, effectRules: arr(effectRule), heldEffects: arr(heldEffectRule), simulatePerceived: { type: 'object', properties: { preservePerceived: { const: true }, noOwnEffect: { const: true }, selectorKey: str }, required: ['preservePerceived', 'noOwnEffect'], additionalProperties: false }, dayPhase: enm(['private', 'public']), informationFalsifier: { const: true },
    steps: obj(Object.fromEntries(hooks.map(hook => [hook, steps]))),
    sources: arr(source), assumptions: arr(str), gaps: arr(str),
    adjudication: {
      type: 'object', additionalProperties: false, required: ['rules', 'hooks', 'reminders'],
      properties: {
        rules: { type: 'string', minLength: 1 }, hooks: { ...arr(enm(hooks)), minItems: 1, uniqueItems: true }, reminders: arr(str),
        playerFollowup: { type: 'object', additionalProperties: false, properties: Object.fromEntries(hooks.map(hook => [hook, steps])) },
        // 本角色指定这些阶段改由自身自动步骤确定性执行，其余声明阶段仍走主持裁定。
        autoHooks: { ...arr(enm(hooks)), minItems: 1, uniqueItems: true },
        // 声明这些阶段的裁定结算必须先取得本角色本人的选择答案，避免无选择结算。
        requiresChoice: { ...arr(enm(hooks)), minItems: 1, uniqueItems: true },
        hookWhen: { type: 'object', additionalProperties: false, properties: Object.fromEntries(hooks.map(hook => [hook, expression])) },
        allowedOps: { type: 'object', additionalProperties: false, properties: Object.fromEntries(hooks.map(hook => [hook, arr(toolOp)])) },
        toolRules: { type: 'object', additionalProperties: false, properties: Object.fromEntries(hooks.map(hook => [hook, arr(toolRule)])) },
        constraints: { type: 'object', additionalProperties: false, properties: Object.fromEntries(hooks.map(hook => [hook, arr(str)])) },
        afterAuto: arr({ type: 'object', properties: { after: enm(hooks), open: enm(hooks), when: hookCondition }, required: ['after', 'open'], additionalProperties: false }),
        // 按裁定钩子声明公聊取证范围；只允许声明实际走主持裁定的阶段。
        publicSpeech: { type: 'object', additionalProperties: false, properties: Object.fromEntries(hooks.map(hook => [hook, publicSpeechRule])) },
      },
    } },
})
const gameSchema = obj({ version: str, contract: str, flows: arr(obj({ id: str, steps })) })

export const baseMechanismsSchema = { ...gameSchema, $defs: definitions }
export const mechanismRulesSchema = {
  ...obj({
    format: enm(['mechanism-rules/1']),
    scriptDigest: str,
    inputs: arr(str),
    game: gameSchema,
    roles: arr(roleSchema(str, str)),
  }),
  $defs: definitions,
}

export function mechanismExtractionSchema(roleIds: string[], inputs: string[]) {
  return {
    ...obj({ roles: arr(roleSchema(enm(roleIds), enm(inputs))) }),
    $defs: definitions,
  }
}
