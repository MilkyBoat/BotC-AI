import { createHash } from 'node:crypto'
import { Ajv } from 'ajv'
import { isRuleId } from '../../contracts/src/rules.ts'
import type { RuleAudience, RuleEffectEvent, RuleViewer, RuleWindow } from '../../contracts/src/rules.ts'
import type { ScriptDocument } from '../../script-format/src/index.ts'
import { baseMechanismsSchema, mechanismRulesSchema } from './mechanism-schema.ts'
import type { BaseMechanisms, Expression, Hook, MechanismRules, Step, Value } from './mechanism-schema.ts'
import type { ModuleCoverageIssue, RuleModule, RuleTransition } from './rule-module.ts'

const validator = new Ajv({ allowUnionTypes: true, allErrors: true })
const validRules = validator.compile<MechanismRules>(mechanismRulesSchema)
const validBase = validator.compile<BaseMechanisms>(baseMechanismsSchema)

export function readBaseMechanisms(value: unknown): BaseMechanisms {
  if (!validBase(value)) throw new Error(`基础流程格式无效：${validator.errorsText(validBase.errors)}`)
  return value
}

export function readMechanismRules(value: unknown): MechanismRules {
  if (!validRules(value)) throw new Error(`规则 JSON 无效：${validator.errorsText(validRules.errors)}`)
  const flows = new Map(value.game.flows.map(flow => [flow.id, flow.steps]))
  if (!flows.has('start') || flows.size !== value.game.flows.length ||
      new Set(value.roles.map(role => role.id)).size !== value.roles.length || !value.roles.length) {
    throw new Error('规则 JSON 需要唯一的角色和流程 ID，以及 start 流程')
  }
  function check(steps: Step[]) {
    for (const step of steps) {
      if (step.op === 'call' && !flows.has(step.flow)) throw new Error(`未定义流程 ${step.flow}`)
      if (step.op === 'choose' && (step.timeoutMs <= 0 || step.timeoutMs > 86_400_000)) {
        throw new Error('行动期限需要在 1 毫秒与 24 小时之间')
      }
      if (step.op === 'each' || step.op === 'loop') check(step.steps)
      if (step.op === 'if') { check(step.yes); check(step.no) }
    }
  }
  for (const flow of flows.values()) check(flow)
  for (const role of value.roles) {
    if (!role.sources.length || role.sources.some(source => !value.inputs.includes(source))) {
      throw new Error(`角色 ${role.id} 的规则缺少有效来源`)
    }
    for (const steps of Object.values(role.steps)) check(steps)
  }
  return value
}

export function scriptForRoles(script: ScriptDocument, ids: readonly string[]): ScriptDocument {
  const roles = script.roles.filter(role => ids.includes(role.id))
  if (roles.length !== ids.length) throw new Error('规则阵容包含不存在或重复的剧本角色')
  return { metadata: script.metadata, roles, source: [...(script.metadata ? [script.metadata] : []), ...roles.map(role => role.source)] }
}

export function mechanismScriptDigest(script: ScriptDocument): string {
  return createHash('sha256').update(JSON.stringify(script.source)).digest('hex')
}

interface Frame {
  steps: Step[]
  at: number
  actor: number | null
  bind?: { name: string; value: Value }
  role?: string
}
interface State {
  variables: Map<string, Value>
  roster: Map<number, string>
  definitions: Map<string, { name: Value; team: Value; firstNight: number; night: number }>
  frames: Frame[]
  nextWindow: number
  choice: { window: RuleWindow; save: string; candidates: Map<string, Value> } | null
}

const list = (value: Value) => {
  if (!Array.isArray(value)) throw new Error('规则表达式需要列表')
  return value
}
const number = (value: Value) => {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error('规则表达式需要数字')
  return value
}

export function createMechanismModule(input: unknown, deal: readonly string[]): RuleModule<State> {
  const rules = readMechanismRules(structuredClone(input))
  const roles = new Map(rules.roles.map(role => [role.id, role]))
  if (deal.length !== roles.size || new Set(deal).size !== roles.size || deal.some(role => !roles.has(role))) {
    throw new Error('发给玩家的角色必须和规则文件的阵容一致')
  }
  const flows = new Map(rules.game.flows.map(flow => [flow.id, flow.steps]))
  const binding = {
    moduleId: 'local.mechanism-rules',
    version: createHash('sha256').update(JSON.stringify(rules)).digest('hex').slice(0, 16),
  }
  const assigned = [...deal]

  function value(state: State, actor: number | null, expr: Expression): Value {
    if (Array.isArray(expr)) return expr.map(item => value(state, actor, item))
    if (typeof expr !== 'object' || expr === null) return expr
    const args = expr.args.map(item => value(state, actor, item))
    const [a = null, b = null] = args
    switch (expr.fn) {
      case 'get': return state.variables.get(String(a)) ?? null
      case 'actor': return actor
      case 'players': return [...state.roster.keys()]
      case 'role': return typeof a === 'number' ? state.roster.get(a) ?? null : null
      case 'team': return typeof a === 'number' ? state.definitions.get(state.roster.get(a) ?? '')?.team ?? null : null
      case 'name': return typeof a === 'number' ? state.definitions.get(state.roster.get(a) ?? '')?.name ?? null : null
      case 'hasHook': {
        const steps = typeof a === 'number' ? roles.get(state.roster.get(a) ?? '')?.steps : undefined
        return Boolean(steps && Object.hasOwn(steps, String(b)) && steps[b as Hook].length)
      }
      case 'eq': return a === b
      case 'not': return !a
      case 'and': return args.every(Boolean)
      case 'or': return args.some(Boolean)
      case 'gt': return number(a) > number(b)
      case 'gte': return number(a) >= number(b)
      case 'add': return args.reduce<number>((sum, next) => sum + number(next), 0)
      case 'mod': return number(a) % number(b)
      case 'includes': return list(a).includes(b)
      case 'append': return [...list(a), b]
      case 'remove': return list(a).filter(item => item !== b)
      case 'unique': return [...new Set(list(a))]
      case 'take': return list(a).slice(0, number(b))
      case 'count': return list(a).length
      case 'at': return list(a)[number(b)] ?? null
      case 'record': return Object.fromEntries(list(a).map(pair => {
        const [key, item = null] = list(pair)
        return [String(key), item]
      }))
    }
  }

  function identity(state: State, player: number): RuleTransition<State>['events'][number] {
    const roleId = state.roster.get(player)!
    const definition = state.definitions.get(roleId)
    return {
      audience: [player, 'moderator'],
      data: { type: 'rule.effect', kind: 'identity', data: {
        player, roleId, name: definition?.name ?? roleId, team: definition?.team ?? null,
      } },
    }
  }

  function advance(state: State, now: number, events: RuleTransition<State>['events'][number][]): RuleTransition<State> {
    let budget = 5_000
    while (!state.choice && state.frames.length) {
      if (--budget === 0) throw new Error('规则流程未在限定步骤内暂停或结束')
      const frame = state.frames.at(-1)!
      if (frame.at === 0 && frame.role && state.roster.get(frame.actor!) !== frame.role) {
        state.frames.pop()
        continue
      }
      if (frame.bind) {
        state.variables.set(frame.bind.name, frame.bind.value)
        delete frame.bind
      }
      const step = frame.steps[frame.at++]
      if (!step) { state.frames.pop(); continue }
      const evaluate = (expr: Expression) => value(state, frame.actor, expr)
      const push = (steps: Step[]) => state.frames.push({ steps, at: 0, actor: frame.actor })
      switch (step.op) {
        case 'set':
          state.variables.set(step.key, evaluate(step.value))
          break
        case 'emit': {
          const audience = evaluate(step.audience) as RuleAudience
          const data: RuleEffectEvent = { type: 'rule.effect', kind: step.kind, data: evaluate(step.data) }
          events.push({ audience, data })
          break
        }
        case 'choose': {
          const actor = evaluate(step.actor)
          const options = list(evaluate(step.candidates))
          if (actor === null || !options.length) { state.variables.set(step.save, null); break }
          if (actor !== 'moderator' && (typeof actor !== 'number' || !state.roster.has(actor))) {
            throw new Error('规则行动没有合法的操作者')
          }
          const candidates = new Map<string, Value>()
          for (const option of options) {
            if ((typeof option !== 'number' && typeof option !== 'string') || !isRuleId(String(option)) ||
                candidates.has(String(option))) throw new Error('规则行动候选需要唯一的数字或字符串')
            candidates.set(String(option), option)
          }
          const window = { id: `mechanism-${++state.nextWindow}`, actor: actor as RuleViewer, expiresAt: now + step.timeoutMs,
            candidates: [...candidates.keys()].map(id => ({ id, label: id })) }
          state.choice = { window, save: step.save, candidates }
          break
        }
        case 'if':
          push(evaluate(step.test) ? step.yes : step.no)
          break
        case 'loop':
          if (evaluate(step.test)) { frame.at--; push(step.steps) }
          break
        case 'each':
          for (const item of [...list(evaluate(step.items))].reverse()) {
            state.frames.push({ steps: step.steps, at: 0, actor: frame.actor, bind: { name: step.save, value: item } })
          }
          break
        case 'call':
          push(flows.get(step.flow)!)
          break
        case 'hook': {
          const players = list(evaluate(step.players)).map(number)
          const field = step.hook === 'firstNight' || step.hook === 'night' ? step.hook : null
          const order = (seat: number) => field ? state.definitions.get(state.roster.get(seat) ?? '')?.[field] ?? 0 : 0
          for (const seat of players.sort((a, b) => order(b) - order(a) || b - a)) {
            const role = state.roster.get(seat)
            const steps = role ? roles.get(role)?.steps[step.hook] : undefined
            if (!steps?.length || !role) continue
            const trace: Step[] = step.track ? [{
              op: 'set', key: step.track, value: { fn: 'append', args: [{ fn: 'get', args: [step.track] }, seat] },
            }] : []
            state.frames.push({ steps: [...trace, ...steps], at: 0, actor: seat, role })
          }
          break
        }
        case 'assign': {
          const player = number(evaluate(step.player))
          const role = String(evaluate(step.role))
          if (!state.roster.has(player) || !roles.has(role)) throw new Error('规则试图分配阵容外的角色或玩家')
          state.roster.set(player, role)
          events.push(identity(state, player))
          break
        }
        case 'stop':
          state.frames = []
          break
      }
    }
    return { state, windows: state.choice ? [state.choice.window] : [], events }
  }

  return {
    binding,
    roleIds: [...roles.keys()],
    assess({ script, seats }) {
      const issues: ModuleCoverageIssue[] = []
      if (seats.length !== assigned.length) issues.push({ code: 'SEATS_UNSUPPORTED', roleIds: [], message: '人数与外部规则阵容不一致' })
      if (mechanismScriptDigest(script) !== rules.scriptDigest ||
          script.roles.some(role => !roles.has(role.id) || role.kind !== 'definition')) {
        issues.push({ code: 'SCRIPT_UNSUPPORTED', roleIds: [], message: '剧本角色或内容与外部规则不一致' })
      }
      for (const role of roles.values()) {
        for (const message of role.gaps) issues.push({ code: 'ROLE_UNVERIFIED', roleIds: [role.id], message })
      }
      return issues.length ? { outcome: 'incomplete', issues } : { outcome: 'covered' }
    },
    initialize({ script, seats }, now) {
      const definitions: State['definitions'] = new Map()
      for (const { id, source } of script.roles) {
        if (typeof source === 'string') throw new Error(`缺少角色 ${id} 的剧本定义`)
        definitions.set(id, {
          name: source.name ?? id, team: source.team ?? null,
          firstNight: Number(source.firstNight ?? 0), night: Number(source.otherNight ?? 0),
        })
      }
      const state: State = {
        variables: new Map(), roster: new Map(seats.map((seat, index) => [seat, assigned[index]!])),
        definitions, frames: [{ steps: flows.get('start')!, at: 0, actor: null }], nextWindow: 0, choice: null,
      }
      return advance(state, now, seats.map(seat => identity(state, seat)))
    },
    resolve(state, resolution, now) {
      const choice = state.choice!
      state.variables.set(choice.save, resolution.type === 'choice' ? choice.candidates.get(resolution.candidateId)! : null)
      state.choice = null
      return advance(state, now, [])
    },
  }
}
