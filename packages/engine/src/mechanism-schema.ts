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
  'open-nominations', 'nomination-turn', 'nomination-reason', 'nomination-response', 'ballot-intent', 'ballot-confirm', 'juggler-guesses',
  'artist-question',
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
  | { op: 'choose'; actor: Expression; candidates: Expression; save: string; timeoutMs: Expression; prompt?: Expression; intent?: StepIntent; ballotId?: string }
  | { op: 'say'; actor: Expression; save: string; timeoutMs: Expression; prompt?: Expression; intent?: StepIntent; ballotId?: string; maxLength?: Expression }
  | { op: 'open-ballot'; target: Expression; voters: Expression; timeoutMs: Expression; thinkMs?: Expression }
  | { op: 'vote'; target: Expression; voters: Expression; timeoutMs: Expression }
  | { op: 'guesses'; actor: Expression; max: Expression; save: string; timeoutMs: Expression; prompt?: Expression; seats?: Expression; roles?: Expression }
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
export interface RoleMechanism {
  id: string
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
    { ...choice, properties: { ...choice.properties, prompt: expression, intent: enm(stepIntents), ballotId: str } },
    { ...step('say', { actor: expression, save: str, timeoutMs: expression }), properties: {
      ...step('say', { actor: expression, save: str, timeoutMs: expression }).properties,
      prompt: expression, intent: enm(stepIntents), ballotId: str, maxLength: expression,
    } },
    { ...step('open-ballot', { target: expression, voters: expression, timeoutMs: expression }), properties: { op: enm(['open-ballot']), target: expression, voters: expression, timeoutMs: expression, thinkMs: expression } },
    step('vote', { target: expression, voters: expression, timeoutMs: expression }),
    { ...step('guesses', { actor: expression, max: expression, save: str, timeoutMs: expression }), properties: { op: enm(['guesses']), actor: expression, max: expression, save: str, timeoutMs: expression, prompt: expression, seats: expression, roles: expression } },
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
const publicSpeechRule = {
  type: 'object', additionalProperties: false, required: ['scope'],
  properties: { scope: enm(['seat', 'table']), previousDay: { const: true } },
}
const roleSchema = (id: object, source: object) => ({
  ...obj({ id, steps: obj(Object.fromEntries(hooks.map(hook => [hook, steps]))),
    sources: arr(source), assumptions: arr(str), gaps: arr(str) }),
  properties: { id, dayPhase: enm(['private', 'public']), informationFalsifier: { const: true },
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
