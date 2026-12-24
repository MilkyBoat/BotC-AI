// 这份结构同时约束模型输出和外部规则文件。
type Scalar = string | number | boolean | null
export type Value = Scalar | Value[] | { [key: string]: Value }
export type Expression = Scalar | Expression[] | { fn: Operation; args: Expression[] }
export const operations = [
  'get', 'actor', 'players', 'role', 'team', 'name', 'hasHook',
  'eq', 'not', 'and', 'or', 'gt', 'gte', 'add', 'mod',
  'includes', 'append', 'remove', 'unique', 'take', 'count', 'at', 'record',
] as const
type Operation = typeof operations[number]
export const hooks = ['setup', 'firstNight', 'night', 'day', 'death', 'dawn', 'dayEnd'] as const
export type Hook = typeof hooks[number]
export type Step =
  | { op: 'set'; key: string; value: Expression }
  | { op: 'emit'; audience: Expression; kind: string; data: Expression }
  | { op: 'choose'; actor: Expression; candidates: Expression; save: string; timeoutMs: number }
  | { op: 'if'; test: Expression; yes: Step[]; no: Step[] }
  | { op: 'loop'; test: Expression; steps: Step[] }
  | { op: 'each'; items: Expression; save: string; steps: Step[] }
  | { op: 'call'; flow: string }
  | { op: 'hook'; hook: Hook; players: Expression; track: string | null }
  | { op: 'assign'; player: Expression; role: Expression }
  | { op: 'stop' }
export interface RoleMechanism {
  id: string
  steps: Record<Hook, Step[]>
  sources: string[]
  assumptions: string[]
  gaps: string[]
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

const definitions = {
  expression: { anyOf: [
    { type: ['string', 'number', 'boolean', 'null'] },
    arr(expression),
    obj({ fn: enm(operations), args: arr(expression) }),
  ] },
  step: { anyOf: [
    step('set', { key: str, value: expression }),
    step('emit', { audience: expression, kind: str, data: expression }),
    step('choose', { actor: expression, candidates: expression, save: str, timeoutMs: { type: 'integer' } }),
    step('if', { test: expression, yes: steps, no: steps }),
    step('loop', { test: expression, steps }),
    step('each', { items: expression, save: str, steps }),
    step('call', { flow: str }),
    step('hook', { hook: enm(hooks), players: expression, track: { type: ['string', 'null'] } }),
    step('assign', { player: expression, role: expression }),
    step('stop'),
  ] },
}
const roleSchema = (id: object, source: object) => obj({
  id, steps: obj(Object.fromEntries(hooks.map(hook => [hook, steps]))),
  sources: arr(source), assumptions: arr(str), gaps: arr(str),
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
