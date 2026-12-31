import { createHash } from 'node:crypto'
import { Ajv } from 'ajv'
import type { AdjudicationRejection } from '../../contracts/src/index.ts'
import { isRuleId } from '../../contracts/src/rules.ts'
import { nominationSpeechDurationFor } from '../../contracts/src/table.ts'
import type { BallotContext, EffectExpiry, EffectPolicy, GrimoireTool, Json, NominationContext, RuleAudience, RuleDayPhase, RuleEffectEvent, RuleRuling, RuleViewer, RuleWindow } from '../../contracts/src/rules.ts'
import type { ScriptDocument } from '../../script-format/src/index.ts'
import { readRoleTiming } from '../../script-format/src/role-timing.ts'
import { baseMechanismsSchema, mechanismRulesSchema } from './mechanism-schema.ts'
import type { BaseMechanisms, Expression, Hook, HookCondition, JugglerGuess, MechanismRules, RoleMechanism, Step, ToolRule, Value } from './mechanism-schema.ts'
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
  function checkExpression(expr: Expression) {
    if (Array.isArray(expr)) { for (const item of expr) checkExpression(item); return }
    if (typeof expr !== 'object' || expr === null) return
    const { fn, args } = expr
    const variadic = ['add', 'mul', 'min', 'and', 'or', 'concat', 'union']
    const zero = ['actor', 'players', 'roleIds', 'now']
    const unary = ['get', 'role', 'team', 'name', 'roleTeam', 'roleName', 'assignable', 'roleActsNight', 'alignment', 'active', 'not', 'unique', 'count', 'record', 'roleActsFirstNight', 'dayPhase']
    const ternary = ['nearest']
    if ((!variadic.includes(fn) && args.length !== (zero.includes(fn) ? 0 : unary.includes(fn) ? 1 : ternary.includes(fn) ? 3 : 2)) ||
        (variadic.includes(fn) && !args.length)) throw new Error(`表达式 ${fn} 的参数数量无效`)
    for (const arg of args) checkExpression(arg)
  }
  function check(steps: Step[]) {
    for (const step of steps) {
      for (const [key, expr] of Object.entries(step)) {
        if (['value', 'audience', 'data', 'actor', 'candidates', 'prompt', 'test', 'items', 'players', 'player', 'role', 'alignment', 'timeoutMs', 'target', 'id', 'status', 'expires', 'policy', 'maxLength', 'voters', 'thinkMs', 'seats', 'roles'].includes(key) ||
            (step.op === 'set' && key === 'key')) checkExpression(expr as Expression)
      }
      if (step.op === 'set' && (typeof step.key !== 'string' && (typeof step.key !== 'object' || step.key === null || Array.isArray(step.key)) ||
          typeof step.key === 'string' && !step.key.trim())) throw new Error('状态变量键需要非空字符串或表达式')
      if (step.op === 'call' && !flows.has(step.flow)) throw new Error(`未定义流程 ${step.flow}`)
      if (step.op === 'choose' && (step.timeoutMs === null || typeof step.timeoutMs !== 'object' || Array.isArray(step.timeoutMs))) {
        assertChoiceDuration(step.timeoutMs)
      }
      if (step.op === 'say' && (step.timeoutMs === null || typeof step.timeoutMs !== 'object' || Array.isArray(step.timeoutMs))) {
        assertChoiceDuration(step.timeoutMs)
      }
      if (step.op === 'guesses' && (step.timeoutMs === null || typeof step.timeoutMs !== 'object' || Array.isArray(step.timeoutMs))) {
        assertChoiceDuration(step.timeoutMs)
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
    if (role.adjudication && !role.adjudication.rules.trim()) throw new Error(`角色 ${role.id} 缺少裁定资料`)
    for (const steps of Object.values(role.steps)) check(steps)
    for (const [hook, steps] of Object.entries(role.adjudication?.playerFollowup ?? {})) {
      if (!role.adjudication!.hooks.includes(hook as Hook)) throw new Error(`角色 ${role.id} 的玩家后续行动缺少 ${hook} 裁定`)
      check(steps)
    }
    for (const [hook, condition] of Object.entries(role.adjudication?.hookWhen ?? {})) {
      if (!role.adjudication!.hooks.includes(hook as Hook) || role.adjudication!.autoHooks?.includes(hook as Hook)) {
        throw new Error(`角色 ${role.id} 的 ${hook} 开窗条件缺少对应裁定钩子`)
      }
      checkExpression(condition)
    }
    for (const hook of Object.keys(role.adjudication?.publicSpeech ?? {})) {
      if (!role.adjudication!.hooks.includes(hook as Hook)) throw new Error(`角色 ${role.id} 的 ${hook} 公聊声明缺少对应裁定钩子`)
    }
    const noisySetup = setupPlayerAction(role.steps.setup) ?? setupPlayerAction(role.adjudication?.playerFollowup?.setup ?? [])
    if (noisySetup) throw new Error(`角色 ${role.id} 的 setup 阶段只能由主持静默准备：${noisySetup}`)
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

type ExecutionStep = Step | { op: 'grimoire'; tool: GrimoireTool; sourceSeat: number; roleId: string } | { op: 'settled'; check: boolean }
interface Frame {
  steps: ExecutionStep[]
  at: number
  actor: number | null
  bind?: { name: string; value: Value }
  role?: string
  /** 本帧执行的是复制到的自动角色步骤，不再走本席的裁定窗口。 */
  copied?: string
  /** 模拟感知角色行动：无真实盘面效果。 */
  simulated?: true
  hook?: Hook
  restore?: Map<string, Value>
  deathContext?: Map<string, Value>
  publishIdentity?: boolean
  adjudicated?: boolean
  allowDead?: boolean
  flow?: string
}
interface PhaseJob {
  phase: 'private' | 'public'
  seat: number
  frames: Frame[]
  choice: NonNullable<State['choice']>
  inquiry: State['inquiry']
}

interface State {
  variables: Map<string, Value>
  roster: Map<number, string>
  alignments: Map<number, Value>
  identitiesReady: boolean
  definitions: Map<string, { name: Value; team: Value; ability: string; firstNight: number; night: number; dayPhase?: 'private' | 'public' }>
  /** 房主/玩家页面提交时由房间提供的席位控制者；未提供按真人处理。 */
  controllers: Map<number, 'human' | 'ai'>
  frames: Frame[]
  nextWindow: number
  choice: { window: RuleWindow; save: string; candidates: Map<string, Value>; keepDeadline?: true; maxLength?: number; maxGuesses?: number; guessSeats?: number[]; guessRoles?: string[] } | null
  /** 一次正常提名的并发意向票与有序确认状态；由同一机制解释器推进，不另起投票引擎。 */
  ballot: {
    id: string
    target: number
    order: number[]
    cursor: number
    intents: Map<number, '赞成' | '反对'>
    unsubmitted: Set<number>
    intentWindows: Map<number, RuleWindow>
    thinkMs: number
    samplingStartsAt: number | null
    skipped: number[]
    phase: BallotContext['state']
    samples: BallotContext['samples'][number][]
  } | null
  /** 状态变化序号与最近完整核验序号；用于跳过同状态重复无影响的 check-win，不缓存结论。 */
  mutationSerial: number
  lastWinSerial: number
  tokens: Map<string, { sourceSeat: number; roleId: string; target: number; label: string; value: Json; expires: EffectExpiry }>
  effects: Map<string, { sourceSeat: number; roleId: string; target: number; status: string; expires: EffectExpiry; policy: EffectPolicy }>
  winHolds: Map<number, string>
  adjudications: Set<string>
  /** 必需裁定未提交/超时后已 fail-closed 中止，不能再伪装为正常推进。 */
  halted: { reason: 'adjudication-blocked'; windowId: string; seat: number; roleId: string; hook: string } | null
  intervention: { window: RuleWindow; frames: Frame[]; choice: State['choice']; inquiry: State['inquiry']; ownerAlive: boolean; ownerRole: string | null; dayOpen: Value } | null
  /** 白天主动技能按人排队；当前运行项在 active，未运行窗口在 jobs。主日流程单独挂在 suspended。 */
  phaseSkill: { phase: 'private' | 'public'; suspended: { frames: Frame[]; choice: State['choice']; inquiry: State['inquiry'] }; tried: number[]; jobs: PhaseJob[]; active: PhaseJob | null } | null
  pendingEvents: RuleTransition<State>['events'][number][]
  dirtyIdentity: Set<number>
  /** 正在等待玩家作答的询问窗口，记录所属技能与答案下标，避免角色之间串答。 */
  inquiry: { window: RuleWindow; skillId: string; answerIndex: number } | null
  answers: { seat: number; roleId: string; target: number; question: string; answer: Value }[]
  guesses: { actor: number; items: JugglerGuess[]; at: number } | null
  /** 每个答案对应的阶段、天数、所属技能与是否已被本次裁定消费；不进入对外快照。 */
  answerMeta: { hook: string; day: number; consumed: boolean; candidates: string[]; skillId: string }[]
  /** 裁定继续窗口 → 所属技能会话 ID；首次提问的窗口 ID 即技能 ID。 */
  skillWindows: Map<string, string>
  abilities: Map<number, string>
  opportunitiesOpened: Set<string>
  toolDepth: number
}

const isSelfActor = (actor: unknown): boolean =>
  typeof actor === 'object' && actor !== null && !Array.isArray(actor) &&
  (actor as { fn?: unknown }).fn === 'actor' && Array.isArray((actor as { args?: unknown }).args) &&
  ((actor as { args: unknown[] }).args).length === 0

/** 机制步骤里该阶段由玩家本人 choose 的次数；用于要求裁定必须先得到对应选择。 */
function selfChoiceCount(steps: readonly Step[] | undefined): number {
  let count = 0
  for (const step of steps ?? []) {
    if (step.op === 'choose' && isSelfActor(step.actor)) count += 1
    else if (step.op === 'if') count += selfChoiceCount(step.yes) + selfChoiceCount(step.no)
    else if (step.op === 'each' || step.op === 'loop') count += selfChoiceCount(step.steps)
  }
  return count
}

const list = (value: Value) => {
  if (!Array.isArray(value)) throw new Error('规则表达式需要列表')
  return value
}
const number = (value: Value) => {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error('规则表达式需要数字')
  return value
}
function assertChoiceDuration(value: Value): asserts value is number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0 || value > 86_400_000) {
    throw new Error('行动期限需要在 1 毫秒与 24 小时之间')
  }
}

const setupRulingOps: GrimoireTool['op'][] = ['mark', 'effect', 'remove', 'ability', 'perceived', 'holdWin', 'message']
const setupSilentOps = new Set(['set', 'if', 'loop', 'each', 'assign', 'setAlignment', 'ability', 'effect', 'stop'])
/** setup 只允许说书人在魔典上静默准备：用允许清单排除玩家窗口、发信、投票、排夜序与死亡胜负。 */
function setupPlayerAction(steps: readonly Step[]): string | undefined {
  for (const step of steps) {
    if (step.op === 'choose' || step.op === 'say' || step.op === 'guesses') {
      if (!(typeof step.actor === 'string' && step.actor === 'moderator')) return 'setup 不能要求玩家选择或发言'
      continue
    }
    if (step.op === 'emit') {
      const audience = step.audience
      const moderatorOnly = audience === 'moderator' ||
        (Array.isArray(audience) && audience.length === 1 && audience[0] === 'moderator')
      if (!moderatorOnly) return 'setup 不能向玩家发送信息'
      continue
    }
    if (step.op === 'hook') return `setup 不能触发 ${step.hook} 钩子`
    if (!setupSilentOps.has(step.op)) return `setup 不能执行 ${step.op}`
    if (step.op === 'if') {
      const issue = setupPlayerAction(step.yes) ?? setupPlayerAction(step.no)
      if (issue) return issue
    }
    if (step.op === 'each' || step.op === 'loop') {
      const issue = setupPlayerAction(step.steps)
      if (issue) return issue
    }
  }
  return undefined
}

export function createMechanismModule(input: unknown, deal: readonly string[]): RuleModule<State> {
  const rules = readMechanismRules(structuredClone(input))
  const roles = new Map(rules.roles.map(role => [role.id, role]))
  // 胜负权限只看规则步骤的结构化声明：win 必须在当前阶段直接写有特殊胜负分支；
  // holdWin 只要该角色任一阶段声明过暂停普通胜负（winBlocked）即可。
  const declaresFlow = (steps: readonly Step[], flow: 'win-good' | 'win-evil'): boolean => steps.some(step =>
    (step.op === 'call' && step.flow === flow) ||
    (step.op === 'if' && (declaresFlow(step.yes, flow) || declaresFlow(step.no, flow))) ||
    ((step.op === 'each' || step.op === 'loop') && declaresFlow(step.steps, flow)))
  const declaresHold = (steps: readonly Step[]): boolean => steps.some(step =>
    (step.op === 'set' && step.key === 'winBlocked') ||
    (step.op === 'if' && (declaresHold(step.yes) || declaresHold(step.no))) ||
    ((step.op === 'each' || step.op === 'loop') && declaresHold(step.steps)))
  const winRoles = new Set(rules.roles.filter(role => Object.values(role.steps).some(declaresHold)).map(role => role.id))
  if (!deal.length || new Set(deal).size !== deal.length || deal.some(role => !roles.has(role))) {
    throw new Error('发给玩家的角色必须是规则池中不重复的角色')
  }
  const flows = new Map(rules.game.flows.map(flow => [flow.id, flow.steps]))
  const binding = {
    moduleId: 'local.mechanism-rules',
    version: createHash('sha256').update(JSON.stringify(rules)).digest('hex').slice(0, 16),
  }
  const assigned = [...deal]
  function roleSteps(roleId: string): Partial<Record<Hook, readonly Step[]>> {
    return roles.get(roleId)?.steps ?? {}
  }
  /** 该角色在该阶段需要本人做几次选择；首夜通过转调夜晚流程时按被转调阶段计算。 */
  function requiredChoices(roleId: string, hook: Hook): number {
    const steps = roleSteps(roleId)
    let list = steps[hook]
    if (hook === 'firstNight' && list?.length === 1 && list[0]?.op === 'hook') list = steps[list[0].hook]
    return selfChoiceCount(list)
  }

  const incapacity = ['poisoned', 'drunken', 'disabled']
  function statuses(state: State, key: string): Value[] {
    return [...new Set([...list(state.variables.get(key) ?? []),
      ...[...state.effects].filter(([id, effect]) => effect.status === key && enabled(state, id, new Set())).map(([, effect]) => effect.target)])]
  }
  function enabled(state: State, id: string, visiting: Set<string>): boolean {
    if (visiting.has(id)) return false
    const effect = state.effects.get(id)!
    if (effect.policy !== 'source-active') return true
    if (!alive(state, effect.sourceSeat)) return false
    const next = new Set([...visiting, id])
    if (incapableFrom(state, effect.sourceSeat, next)) return false
    const found = effectRuleFor({ ...effect, id })
    if (found?.rule.subjectTeam && found.rule.subjectGroup !== undefined) {
      const subject = Number(found.match[found.rule.subjectGroup])
      if (teamOf(state, subject) !== found.rule.subjectTeam) return false
      // 死爪牙保留能力仍要求其自身未失能；chemical/poison 走各自 effectRules。
      if (effect.status === 'abilityAfterDeath' && incapableFrom(state, subject, next)) return false
      if (found.rule.nearest) {
        const direction = found.rule.nearest.directions[found.match[found.rule.nearest.directionGroup] ?? ''] ?? 0
        if (incapableFrom(state, subject, next)) return false
        if (nearestRoleTeam(state, subject, direction, found.rule.nearest.team) !== effect.target) return false
      }
    }
    return true
  }
  function incapableFrom(state: State, seat: number, visiting: Set<string>): boolean {
    return incapacity.some(status =>
      list(state.variables.get(status) ?? []).includes(seat) || [...state.effects].some(([id, effect]) =>
        !visiting.has(id) && effect.target === seat && effect.status === status && enabled(state, id, visiting)))
  }
  function capable(state: State, seat: number) {
    return !incapableFrom(state, seat, new Set())
  }
  function alive(state: State, seat: number) {
    return list(state.variables.get('alive') ?? []).includes(seat)
  }
  /** 信息取反约束按当前盘面即时求得：声明了 informationFalsifier 的角色仍存活且清醒健康，不看阵营。 */
  function vortoxActive(state: State) {
    return [...state.roster].some(([seat, roleId]) =>
      roles.get(roleId)?.informationFalsifier === true && alive(state, seat) && capable(state, seat))
  }
  function teamOf(state: State, seat: number): Value {
    return state.definitions.get(state.roster.get(seat) ?? '')?.team ?? null
  }
  function nearestRoleTeam(state: State, from: number, direction: number, team = 'townsfolk'): number | null {
    const seats = [...state.roster.keys()]
    const index = seats.indexOf(from)
    for (let offset = 1; offset < seats.length; offset++) {
      const seat = seats[(index + direction * offset + seats.length) % seats.length]!
      if (teamOf(state, seat) === team) return seat
    }
    return null
  }
  function effectRuleFor(effect: { id: string; roleId: string }) {
    const rules = roles.get(effect.roleId)?.effectRules ?? []
    for (const rule of rules) {
      const match = new RegExp(rule.match).exec(effect.id)
      if (match) return { rule, match }
    }
    return undefined
  }
  function subjectLost(state: State, found: ReturnType<typeof effectRuleFor>): boolean {
    if (!found?.rule.subjectTeam || found.rule.subjectGroup === undefined) return false
    const seat = Number(found.match[found.rule.subjectGroup])
    return teamOf(state, seat) !== found.rule.subjectTeam
  }
  function reconcile(state: State, boundary?: string) {
    const day = Number(state.variables.get('dayNumber'))
    for (const [id, token] of state.tokens) {
      if (token.expires && (day > token.expires.day || day === token.expires.day && boundary === token.expires.phase)) state.tokens.delete(id)
    }
    for (const [seat, roleId] of state.winHolds) if (state.roster.get(seat) !== roleId) state.winHolds.delete(seat)
    let changed = true
    while (changed) {
      changed = false
      for (const [id, effect] of state.effects) {
        const expired = effect.expires && (day > effect.expires.day || day === effect.expires.day && boundary === effect.expires.phase)
        const lost = effect.policy !== 'persistent' && state.roster.get(effect.sourceSeat) !== effect.roleId ||
          effect.policy === 'source-alive' && !alive(state, effect.sourceSeat)
        const found = effectRuleFor({ ...effect, id })
        if (expired || lost || subjectLost(state, found)) { state.effects.delete(id); changed = true; continue }
        if (found?.rule.nearest && found.rule.subjectGroup !== undefined) {
          const subject = Number(found.match[found.rule.subjectGroup])
          const direction = found.rule.nearest.directions[found.match[found.rule.nearest.directionGroup] ?? ''] ?? 0
          const nearest = nearestRoleTeam(state, subject, direction, found.rule.nearest.team)
          if (nearest !== null && effect.target !== nearest) { effect.target = nearest; changed = true }
        }
      }
    }
    // 由角色数据声明的 heldEffects：按所选角色持有者重算来源效果（原持有者换角后撤销，后来成为该角色的人补上）。
    for (const [id, effect] of [...state.effects]) {
      const sourceRole = roles.get(effect.roleId)
      for (const held of sourceRole?.heldEffects ?? []) {
        const escaped = held.effectId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace('SEAT', '(\\d+)')
        const match = new RegExp('^' + escaped + '(\\d+)$').exec(id)
        if (!match || effect.status !== held.status) continue
        const sourceSeat = effect.sourceSeat
        const target = Number(match[2])
        const chosen = state.variables.get(held.selectionKey.replace('SEAT', String(sourceSeat)))
        if (typeof chosen !== 'string') continue
        if (state.roster.get(target) !== chosen) state.effects.delete(id)
      }
    }
    for (const [sourceSeat, roleId] of [...state.roster]) {
      const sourceRole = roles.get(roleId)
      for (const held of sourceRole?.heldEffects ?? []) {
        const chosen = state.variables.get(held.selectionKey.replace('SEAT', String(sourceSeat)))
        if (typeof chosen !== 'string') continue
        const holder = [...state.roster.keys()].find(seat => seat !== sourceSeat && state.roster.get(seat) === chosen)
        if (holder === undefined) continue
        if (held.excludeSource && holder === sourceSeat) continue
        const id = held.effectId.replace('SEAT', String(sourceSeat)) + holder
        if (!state.effects.has(id)) state.effects.set(id, { sourceSeat, roleId, target: holder,
          status: held.status, expires: null, policy: held.policy })
      }
    }
  }
  /** 规则池中该角色能否被 assign：有缺项且无裁定资料的角色不可分配。 */
  function assignableRole(roleId: string) {
    const role = roles.get(roleId)
    return Boolean(role && !(role.gaps.length && !role.adjudication))
  }
  function actsFirstNight(state: State, roleId: Value) {
    const definition = typeof roleId === 'string' ? state.definitions.get(roleId) : undefined
    return Boolean(definition && definition.firstNight > 0 && !readRoleTiming(definition.ability).skipGlobalFirstNight)
  }

  function value(state: State, actor: number | null, expr: Expression, now: number): Value {
    if (Array.isArray(expr)) return expr.map(item => value(state, actor, item, now))
    if (typeof expr !== 'object' || expr === null) return expr
    const args = expr.args.map(item => value(state, actor, item, now))
    const [a = null, b = null, c = null] = args
    switch (expr.fn) {
      case 'get': return a === 'publicAlive' ? list(state.variables.get('alive') ?? []).filter(seat => !statuses(state, 'apparentDead').includes(seat))
        : a === 'vortox' ? vortoxActive(state)
        : a === 'winHeld' ? state.winHolds.size > 0 : ['poisoned', 'drunken', 'disabled', 'protected', 'suppressed', 'abilityAfterDeath', 'apparentDead'].includes(String(a))
        ? statuses(state, String(a)) : state.variables.get(String(a)) ?? null
      case 'actor': return actor
      case 'now': return now
      case 'roleActsFirstNight': return actsFirstNight(state, a)
      case 'min': return Math.min(...args.map(number))
      case 'players': return [...state.roster.keys()]
      case 'role': return typeof a === 'number' ? state.roster.get(a) ?? null : null
      case 'team': return typeof a === 'number' ? state.definitions.get(state.roster.get(a) ?? '')?.team ?? null : null
      case 'name': return typeof a === 'number' ? state.definitions.get(state.roster.get(a) ?? '')?.name ?? null : null
      case 'roleIds': return [...roles.keys()]
      case 'roleTeam': return state.definitions.get(String(a))?.team ?? null
      case 'roleName': return state.definitions.get(String(a))?.name ?? null
      case 'assignable': return typeof a === 'string' && assignableRole(a)
      case 'dayPhase': {
        const seat = typeof a === 'number' ? a : null
        if (seat === null) return null
        const roleId = state.abilities.get(seat) ?? state.roster.get(seat)
        return roleId ? state.definitions.get(roleId)?.dayPhase ?? null : null
      }
      case 'roleActsNight': {
        // 该角色是否有后续夜晚行动顺位（otherNight > 0），用于复制能力补当夜行动。
        const definition = typeof a === 'string' ? state.definitions.get(a) : undefined
        return Boolean(definition && Number(definition.night) > 0)
      }
      case 'alignment': return typeof a === 'number' ? state.alignments.get(a) ?? null : null
      case 'active': return typeof a === 'number' && (alive(state, a) || statuses(state, 'abilityAfterDeath').includes(a)) && capable(state, a)
      case 'neighbors': {
        const seats = [...state.roster.keys()]
        const index = seats.indexOf(number(a))
        const alive = list(b).filter(seat => !statuses(state, 'apparentDead').includes(seat))
        const nearest = (direction: number) => {
          for (let offset = 1; offset < seats.length; offset++) {
            const seat = seats[(index + direction * offset + seats.length) % seats.length]!
            if (alive.includes(seat)) return seat
          }
          return null
        }
        return [...new Set([nearest(-1), nearest(1)].filter(seat => seat !== null))]
      }
      case 'nearest': {
        const seats = [...state.roster.keys()]
        const index = seats.indexOf(number(a))
        const candidates = list(b)
        const direction = number(c)
        for (let offset = 1; offset < seats.length; offset++) {
          const seat = seats[(index + direction * offset + seats.length) % seats.length]!
          if (candidates.includes(seat)) return seat
        }
        return null
      }
      case 'distance': {
        const seats = [...state.roster.keys()]
        const distance = Math.abs(seats.indexOf(number(a)) - seats.indexOf(number(b)))
        return Math.min(distance, seats.length - distance)
      }
      case 'hasHook': {
        const steps = typeof a === 'number' ? roles.get(state.roster.get(a) ?? '')?.steps : undefined
        return Boolean(steps && Object.hasOwn(steps, String(b)) && steps[b as Hook].length ||
          typeof a === 'number' && roles.get(state.roster.get(a) ?? '')?.adjudication?.hooks.includes(b as Hook) ||
          typeof a === 'number' && state.abilities.has(a) && (roles.get(state.abilities.get(a)!)?.steps[b as Hook]?.length ||
            roles.get(state.abilities.get(a)!)?.adjudication?.hooks.includes(b as Hook)))
      }
      case 'eq': return a === b
      case 'not': return !a
      case 'and': return args.every(Boolean)
      case 'or': return args.some(Boolean)
      case 'gt': return number(a) > number(b)
      case 'gte': return number(a) >= number(b)
      case 'lt': return number(a) < number(b)
      case 'lte': return number(a) <= number(b)
      case 'sub': return number(a) - number(b)
      case 'mul': return args.reduce<number>((product, next) => product * number(next), 1)
      case 'add': return args.reduce<number>((sum, next) => sum + number(next), 0)
      case 'mod': return number(a) % number(b)
      case 'includes': return list(a).includes(b)
      case 'append': return [...list(a), b]
      case 'remove': return list(a).filter(item => item !== b)
      case 'unique': return [...new Set(list(a))]
      case 'union': return [...new Set(args.flatMap(item => list(item)))]
      case 'take': return list(a).slice(0, number(b))
      case 'count': return list(a).length
      case 'at': return list(a)[number(b)] ?? null
      case 'field': return typeof a === 'object' && a !== null ? (a as Record<string, Value>)[String(b)] ?? null : null
      case 'concat': return args.map(String).join('')
      case 'indexOf': return list(a).indexOf(b)
      case 'record': return Object.fromEntries(list(a).map(pair => {
        const [key, item = null] = list(pair)
        return [String(key), item]
      }))
    }
  }


  function identity(state: State, player: number): RuleTransition<State>['events'] {
    const actual = state.roster.get(player)!
    const perceived = state.variables.get(`perceived:${player}`)
    const visible = typeof perceived === 'string' ? perceived : actual
    const make = (roleId: string, audience: RuleAudience) => {
      const definition = state.definitions.get(roleId)
      return { audience, data: { type: 'rule.effect' as const, kind: 'identity', data: {
        player, roleId, name: definition?.name ?? roleId, team: definition?.team ?? null,
        alignment: audience === 'public' || audience.includes('moderator') ? state.alignments.get(player) ?? null
          : state.variables.get(`perceivedAlignment:${player}`) ?? state.alignments.get(player) ?? null,
      } } }
    }
    return visible === actual && !state.variables.has(`perceivedAlignment:${player}`) ? [make(actual, [player, 'moderator'])]
      : [make(visible, [player]), make(actual, ['moderator'])]
  }

  function identityChanged(state: State, player: number, events: RuleTransition<State>['events'][number][]) {
    if (!state.identitiesReady) return
    if (state.toolDepth > 0) state.dirtyIdentity.add(player)
    else events.push(...identity(state, player))
  }
  function rulingSources(state: State, seat: number): string[] {
    const role = roles.get(state.roster.get(seat)!)!
    const copy = state.abilities.get(seat)
    const sources = [...role.sources, ...(copy ? roles.get(copy)!.sources : [])]
    return [...new Set(sources.filter(isRuleId))]
  }
  function rulingWindow(state: State, seat: number, hook: string, now: number, allowedOverride?: GrimoireTool['op'][]): RuleWindow {
    const roleId = state.roster.get(seat)!
    const role = roles.get(roleId)!
    const copy = state.abilities.get(seat)
    const copied = copy ? roles.get(copy) : undefined
    const definition = copy ? state.definitions.get(copy) : undefined
    const perceivedId = state.variables.get(`perceived:${seat}`)
    const perceived = typeof perceivedId === 'string' && perceivedId !== roleId ? state.definitions.get(perceivedId) : undefined
    const playerFollowup = role.adjudication?.playerFollowup?.[hook as Hook]
    // 公聊声明只属于当前真实角色的裁定；复制到的能力不扩大取证范围。
    const publicSpeech = role.adjudication?.publicSpeech?.[hook as Hook]
    const permissions = adjudicationPermissions(state, seat, hook)
    if (allowedOverride) permissions.allowedOps = allowedOverride
    return { id: `mechanism-${++state.nextWindow}`, actor: 'moderator', expiresAt: now + 600_000,
      candidates: [{ id: 'adjudicate', label: '提交工具裁定' }],
      adjudication: { seat, roleId, hook, sources: rulingSources(state, seat), ...(permissions.allowedOps ? { allowedOps: permissions.allowedOps } : {}),
        ...(permissions.constraints.length ? { constraints: permissions.constraints } : {}), rules: [role.adjudication?.rules ??
        `${String(state.definitions.get(roleId)?.name)}：${state.definitions.get(roleId)?.ability ?? ''}\n${role.assumptions.join('\n')}`,
        ...(copied ? [`获得能力 ${copy}：${String(definition?.name)}。`, copied.adjudication?.rules ?? `${state.definitions.get(copy!)?.ability ?? ''}\n${copied.assumptions.join('\n')}`] : []),
        ...(perceived ? [`本人感知角色 ${perceived.name}（${perceivedId}）：${perceived.ability}；首夜顺位 ${perceived.firstNight}，后续夜晚顺位 ${perceived.night}。`] : [])].join('\n'),
        reminders: [...(role.adjudication?.reminders ?? []), ...role.gaps,
          ...(playerFollowup ? ['本阶段由引擎在裁定后安排规则指定的本人选择。先提交本阶段通知，无需使用 ask。'] : []),
          ...(copied ? [...(copied.adjudication?.reminders ?? []), ...copied.gaps] : [])],
        ...(publicSpeech ? { publicSpeech } : {}) } }
  }
  function pause(state: State, window: RuleWindow) {
    state.choice = { window, save: '', candidates: new Map() }
  }
  function nominationContext(state: State, actor: number | null = null, target: number | null = null): NominationContext {
    const publicAlive = list(state.variables.get('alive') ?? []).filter(seat => !statuses(state, 'apparentDead').includes(seat)) as number[]
    const nominators = list(state.variables.get('nominators') ?? []) as number[]
    const nominated = list(state.variables.get('nominated') ?? []) as number[]
    const skipped = list(state.variables.get('daySkipped') ?? []) as number[]
    const threshold = Math.ceil(publicAlive.length / 2)
    const topTarget = state.variables.get('topTarget')
    const tied = Boolean(state.variables.get('tied'))
    const resolved = Boolean(state.variables.get('executed')) || Number(state.variables.get('executedPlayer') ?? 0) > 0
    return {
      actor, target,
      remainingNominators: publicAlive.filter(seat => !nominators.includes(seat)),
      pendingExecution: resolved || tied || typeof topTarget !== 'number' ? null : topTarget,
      votes: Number(state.variables.get('voteCount') ?? 0),
      threshold,
      skipped: skipped.filter(seat => publicAlive.includes(seat)),
      nominated,
    }
  }
  function attachNomination(window: RuleWindow, state: State): RuleWindow {
    if (!['nomination-turn', 'nomination-reason', 'nomination-response', 'ballot-intent', 'ballot-confirm'].includes(window.intent ?? '')) return window
    const actor = window.actor === 'moderator' ? null : window.actor as number
    const target = typeof state.variables.get('nominationTarget') === 'number' ? state.variables.get('nominationTarget') as number : null
    return { ...window, nomination: nominationContext(state,
      window.intent === 'nomination-turn' ? actor : state.variables.get('nominationActor') as number | null ?? actor, target) }
  }
  function ballotDeadline(startsAt: number, position: number): number {
    return startsAt + (position + 1) * 2_000
  }
  function ballotProgress(ballot: NonNullable<State['ballot']>) {
    const { phase, samplingStartsAt, order, skipped, cursor } = ballot
    return {
      currentSeat: phase === 'sampling' ? order[cursor]! : null,
      currentDeadline: phase === 'sampling' ? ballotDeadline(samplingStartsAt!, cursor) : null,
      order, skipped,
    }
  }
  function syncBallotWindows(state: State, ballot: NonNullable<State['ballot']>, statementDeadline?: number) {
    const progress = ballotProgress(ballot)
    const pendingSeats = ballot.order.slice(ballot.cursor)
    const intents = pendingSeats.flatMap(seat => {
      const choice = ballot.intents.get(seat)
      return choice === undefined ? [] : [{ seat, choice }]
    })
    const votes = ballot.samples.filter(sample => sample.choice === '赞成').length
    const pendingExecution = nominationContext(state).pendingExecution
    for (const [seat, window] of ballot.intentWindows) {
      const position = ballot.order.indexOf(seat)
      const expiresAt = ballot.phase === 'statements'
        ? statementDeadline ?? window.expiresAt : ballotDeadline(ballot.samplingStartsAt!, position)
      const context: BallotContext = {
        ballotId: ballot.id, target: ballot.target, voter: seat, position, votes, pendingSeats, pendingExecution,
        threshold: Number(state.variables.get('ballotThreshold') ?? 0),
        state: ballot.phase, samplingStartsAt: ballot.phase === 'statements' ? null : ballot.samplingStartsAt, ...progress,
        intents, samples: [...ballot.samples],
      }
      ballot.intentWindows.set(seat, { ...attachNomination(window, state), expiresAt, ballot: context })
    }
  }
  function phaseEnd(state: State, phase: 'private' | 'public'): number | null {
    const value = phase === 'private' ? state.variables.get('discussionEndsAt') : state.variables.get('nominationsEndAt')
    return typeof value === 'number' ? value : null
  }
  function annotateDayPhase(state: State, window: RuleWindow): RuleWindow {
    const pending = state.phaseSkill
    if (!pending) return window
    const end = phaseEnd(state, pending.phase)
    return { ...window, dayPhase: pending.phase, ...(end !== null ? { expiresAt: Math.min(window.expiresAt, end) } : {}) }
  }

  function effectiveRole(state: State, seat: number): { roleId: string; copied: boolean } {
    return { roleId: state.abilities.get(seat) ?? state.roster.get(seat)!, copied: state.abilities.has(seat) }
  }
  function restoreSuspended(state: State, pending: NonNullable<State['phaseSkill']>, now?: number) {
    state.frames = pending.suspended.frames
    state.inquiry = pending.suspended.inquiry
    const choice = pending.suspended.choice
    if (!choice) { state.choice = null; return }
    // 白天主动技能只是插在主日流程之间：恢复被暂缓的开日窗口；它的期限由房间在进入提名时统一重算，
    // 不能因为技能消耗了时钟就把主日流程的选择窗口直接丢掉（否则整日将再没有任何可提交窗口）。
    const id = `mechanism-${++state.nextWindow}`
    state.choice = { ...choice, window: { ...choice.window, id } }
  }
  function activatePhaseJob(state: State, job: PhaseJob): void {
    state.frames = job.frames
    state.inquiry = job.inquiry
    state.choice = job.choice
    const pending = state.phaseSkill
    if (pending) pending.active = job
  }
  function parkActivePhaseJob(state: State) {
    const pending = state.phaseSkill
    if (!pending?.active) return
    pending.active.frames = state.frames
    pending.active.inquiry = state.inquiry
    if (state.choice) pending.active.choice = state.choice
    pending.jobs.push(pending.active)
    pending.active = null
  }
  function finishPhaseSkill(state: State, now?: number) {
    const pending = state.phaseSkill
    if (!pending) return
    pending.active = null
    const next = pending.jobs.shift()
    if (next) { activatePhaseJob(state, next); return }
    state.phaseSkill = null
    restoreSuspended(state, pending, now)
  }
  function abortPhaseSkill(state: State, now?: number) {
    const pending = state.phaseSkill
    if (!pending) return
    // 已提交并结算的技能留盘；退出阶段只撤销未完成窗口，不能用整阶段快照抹掉合法已完成结果。
    state.phaseSkill = null
    restoreSuspended(state, pending, now)
  }
  function startPhaseSkills(state: State, phase: 'private' | 'public', now: number,
    events: RuleTransition<State>['events'][number][]): { opened: boolean; events: RuleTransition<State>['events'][number][] } {
    const seats = [...state.roster.keys()].filter(seat => alive(state, seat)).sort((a, b) => a - b)
    const pending: NonNullable<State['phaseSkill']> = { phase,
      suspended: { frames: state.frames, choice: state.choice, inquiry: state.inquiry }, tried: seats, jobs: [], active: null }
    const jobs: PhaseJob[] = []
    state.phaseSkill = null
    for (const seat of seats) {
      const { roleId, copied } = effectiveRole(state, seat)
      const mechanism = roles.get(roleId)
      if (!mechanism || mechanism.dayPhase !== phase || !mechanism.steps.day.length) continue
      const auto = mechanism.adjudication?.autoHooks?.includes('day') || !mechanism.adjudication
      if (!auto) continue
      state.frames = [{ steps: mechanism.steps.day, at: 0, actor: seat, role: state.roster.get(seat)!, hook: 'day',
        ...(copied ? { copied: roleId } : {}) }]
      state.choice = null
      state.inquiry = null
      const out = advance(state, now, events)
      events = [...out.events]
      const active = (state as unknown as { choice: State['choice'] }).choice
      if (active !== null) {
        const end = phaseEnd(state, phase)
        active.window = { ...active.window, dayPhase: phase,
          ...(end !== null ? { expiresAt: Math.min(active.window.expiresAt, end) } : {}) }
        jobs.push({ phase, seat, frames: state.frames, choice: active, inquiry: state.inquiry })
      }
    }
    state.frames = pending.suspended.frames
    state.choice = pending.suspended.choice
    state.inquiry = pending.suspended.inquiry
    if (!jobs.length) return { opened: false, events }
    pending.jobs = jobs.slice(1)
    state.phaseSkill = pending
    activatePhaseJob(state, jobs[0]!)
    return { opened: true, events }
  }
  /** 当前对外的行动窗口：主窗口（陈述/确认/裁定）加上同时开放的本轮意向窗。 */
  function currentWindows(state: State): RuleWindow[] {
    const windows: RuleWindow[] = []
    const seen = new Set<string>()
    const add = (window: RuleWindow) => { if (!seen.has(window.id)) { seen.add(window.id); windows.push(window) } }
    if (state.choice) add(state.choice.window)
    if (state.phaseSkill) for (const job of state.phaseSkill.jobs) add(job.choice.window)
    if (state.ballot) for (const window of state.ballot.intentWindows.values()) add(window)
    return windows
  }
  function ballotTimer(id: string, expiresAt: number): RuleWindow {
    return { id, actor: 'moderator', expiresAt, timer: true, candidates: [{ id: '计时', label: '计票计时' }] }
  }
  function ballotIntentWindow(state: State, ballot: NonNullable<State['ballot']>, seat: number, expiresAt: number): RuleWindow {
    return { id: `ballot-${String(state.variables.get('ballotSerial'))}-intent-${seat}`, actor: seat, expiresAt, intent: 'ballot-intent', ballotId: ballot.id,
      prompt: `为 ${ballot.target} 号玩家投票，可在采样前改票`,
      candidates: [{ id: '赞成', label: '赞成' }, { id: '反对', label: '反对' }] }
  }
  function ballotEvent(ballot: NonNullable<State['ballot']>): RuleTransition<State>['events'][number] {
    return { audience: 'public', data: { type: 'rule.effect', kind: 'ballot-sampling', data: {
      ballotId: ballot.id, player: ballot.target, phase: ballot.phase, startsAt: ballot.samplingStartsAt,
      ...ballotProgress(ballot),
    } } }
  }
  function sampleBallotSeat(state: State, ballot: NonNullable<State['ballot']>, seat: number, sampledAt: number,
    events: RuleTransition<State>['events'][number][]) {
    const choice = ballot.intents.get(seat) ?? null
    const status = choice !== null ? 'chosen' : ballot.unsubmitted.has(seat) ? 'unsubmitted' : 'timeout'
    const sample = { seat, choice, status } as const
    // sampledAt 是逻辑截止；事件信封的 at 由 RuleMatch 写入实际推进时刻。
    ballot.samples.push(sample)
    if (choice === '赞成') recordYes(state, seat)
    ballot.intentWindows.delete(seat)
    ballot.intents.delete(seat)
    ballot.unsubmitted.delete(seat)
    events.push({ audience: 'public', data: { type: 'rule.effect', kind: 'ballot-confirm', data: {
      ballotId: ballot.id, target: ballot.target, ...sample, sampledAt,
    } } })
  }
  function freshBallotId(state: State): string {
    state.variables.set('ballotSerial', number(state.variables.get('ballotSerial') ?? 0) + 1)
    return `ballot-${String(state.variables.get('dayNumber') ?? 0)}-${String(state.variables.get('ballotSerial'))}`
  }
  function orderedVoters(state: State, target: number, voters: number[]): number[] {
    const seats = [...state.roster.keys()]
    const start = seats.indexOf(target)
    const result: number[] = []
    for (let offset = 1; offset <= seats.length; offset++) {
      const seat = seats[(start + offset) % seats.length]!
      if (voters.includes(seat)) result.push(seat)
    }
    return result
  }
  function recordYes(state: State, seat: number) {
    const votes = list(state.variables.get('yesVotes') ?? [])
    state.variables.set('yesVotes', [...votes, seat])
    const publicAlive = list(state.variables.get('alive') ?? []).filter(item => !statuses(state, 'apparentDead').includes(item))
    if (!publicAlive.includes(seat)) {
      state.variables.set('ghostVotes', list(state.variables.get('ghostVotes') ?? []).filter(item => item !== seat))
    }
  }
  function snapshot(state: State): Json {
    return { phase: state.variables.get('phase') ?? null, day: state.variables.get('dayNumber') ?? 0,
      players: [...state.roster].map(([seat, roleId]) => ({ seat, roleId,
        alignment: state.alignments.get(seat) ?? null, alive: alive(state, seat),
        ability: state.abilities.get(seat) ?? null,
        perceivedAlignment: state.variables.get(`perceivedAlignment:${seat}`) ?? state.alignments.get(seat) ?? null,
        perceived: state.variables.get(`perceived:${seat}`) ?? roleId,
        statuses: ['poisoned', 'drunken', 'disabled', 'protected', 'suppressed', 'abilityAfterDeath', 'apparentDead']
          .filter(key => statuses(state, key).includes(seat)) })),
      answers: state.answers.filter((_, index) => {
        const meta = state.answerMeta[index]
        const current = state.choice?.window.adjudication ? state.choice.window.id : undefined
        if (!meta || meta.consumed || current === undefined) return false
        const skillId = state.skillWindows.get(current) ?? current
        return meta.skillId === skillId && meta.day === Number(state.variables.get('dayNumber'))
      }),
      marks: [...state.tokens].map(([id, token]) => ({ id, ...token })),
      effects: [...state.effects].map(([id, effect]) => ({ id, ...effect })),
      winHolds: [...state.winHolds].map(([seat, roleId]) => ({ seat, roleId })),
      // 麻脸巫婆造出恶魔的当夜事实：只在当夜（同一 dayNumber 且仍在夜晚）可见，供主持核对裁量范围。
      pitHagDemon: (() => {
        const night = state.variables.get('pit-hag:created:night')
        if (night === null || night === undefined || night !== state.variables.get('dayNumber') ||
            state.variables.get('phase') !== 'night') return null
        return { night, player: state.variables.get('pit-hag:created:player') ?? null,
          roleId: state.variables.get('pit-hag:created:role') ?? null }
      })(),
      context: Object.fromEntries(['victim', 'deathCause', 'deathActor', 'deathRole', 'aliveBeforeDeath', 'preventDeath',
        'nominationActor', 'nominationTarget', 'executed', 'executedPlayer', 'lastExecutedRole', 'voteHistory',
        'nominationHistory', 'woke', 'nightDeaths', 'suppressDeaths',
        ...(state.choice?.window.adjudication?.hook === 'afterVote' ? ['yesVotes'] : [])]
        .map(key => [key, state.variables.get(key) ?? null])) }
  }
  function hookConditionMet(state: State, condition: HookCondition): boolean {
    if (condition.phase && state.variables.get('phase') !== condition.phase) return false
    if (condition.sameDayVariable && state.variables.get(condition.sameDayVariable) !== state.variables.get('dayNumber')) return false
    return true
  }
  function effectiveAdjudication(state: State, seat: number, hook: string) {
    const roleId = state.roster.get(seat)!
    const copyId = state.abilities.get(seat)
    const copy = copyId ? roles.get(copyId) : undefined
    const role = roles.get(roleId)!
    const adj = (copy?.adjudication?.hooks.includes(hook as Hook) ? copy.adjudication : undefined) ?? role.adjudication
    return { role, copy, adj }
  }
  function adjudicationPermissions(state: State, seat: number, hook: string): { allowedOps: GrimoireTool['op'][] | undefined; constraints: string[] } {
    const { adj } = effectiveAdjudication(state, seat, hook)
    const declared = adj?.allowedOps?.[hook as Hook]
    const allowedOps = hook === 'setup' ? setupRulingOps.filter(op => !declared || declared.includes(op)) : declared
    const constraints = adj?.constraints?.[hook as Hook] ?? []
    return { allowedOps, constraints }
  }
  function toolAllowedByRule(state: State, rule: ToolRule, tool: GrimoireTool): boolean {
    if (Array.isArray(rule.op) ? !rule.op.includes(tool.op) : rule.op !== tool.op) return true
    if (rule.when) {
      if (rule.when.phase && state.variables.get('phase') !== rule.when.phase) return false
      if (rule.when.sameDayVariable && state.variables.get(rule.when.sameDayVariable) !== state.variables.get('dayNumber')) return false
      if (rule.when.killCause && (tool.op !== 'kill' || tool.cause !== rule.when.killCause)) return false
      if (rule.when.deathPrevent !== undefined && (tool.op !== 'death' || tool.prevent !== rule.when.deathPrevent)) return false
      if (rule.when.deathTargetCurrentVictim && (tool.op !== 'death' || tool.target !== state.variables.get('victim'))) return false
      if (rule.when.deathCause && state.variables.get('deathCause') !== rule.when.deathCause) return false
    }
    if (tool.op === 'effect' && rule.denyStatuses?.includes(String(tool.status))) return false
    return true
  }
  function adjudicationIssue(state: State, window: RuleWindow, ruling: RuleRuling): AdjudicationRejection | undefined {
    const context = window.adjudication!
    const sources = rulingSources(state, context.seat)
    if (ruling.sources.some(source => !sources.includes(source))) return { issue: 'source' }
    if (context.hook === 'setup') {
      // setup 只允许说书人在魔典上静默准备：采用允许清单，不询问、不唤醒、不投票、不排夜序、不结算死亡或胜负。
      // 真角色与阵营由程序发牌；setup 裁定可以设置感知或标记，不能按座改发。
      for (const [index, tool] of ruling.tools.entries()) {
        const operation = index + 1
        if (!setupRulingOps.includes(tool.op) || tool.op === 'message' &&
            (tool.audience === 'public' || tool.audience.some(viewer => viewer !== 'moderator'))) return { issue: 'hook', operation }
      }
    }
    if (ruling.tools.some(tool => tool.op === 'ask') && ruling.tools.length !== 1) return { issue: 'ask_alone' }
    const askTool = ruling.tools.find(tool => tool.op === 'ask')
    if (askTool) {
      // 同一角色、同一阶段、同一白天已经用同一问题取得过答案时不得重复询问。
      const day = Number(state.variables.get('dayNumber'))
      const asked = state.answers.some((answer, index) => {
        const meta = state.answerMeta[index]
        return meta && meta.hook === context.hook && meta.day === day && !meta.consumed &&
          answer.seat === context.seat && answer.roleId === context.roleId && answer.answer !== null &&
          answer.question === askTool.question && answer.target === askTool.target &&
          JSON.stringify(meta.candidates) === JSON.stringify(askTool.candidates)
      })
      if (asked) return { issue: 'already_asked', operation: 1 }
    }
    if (roles.get(context.roleId)?.adjudication?.playerFollowup?.[context.hook as Hook] &&
        ruling.tools.some(tool => tool.op === 'ask')) return { issue: 'hook' }
    if (!askTool) {
      // 只有规则资料显式声明本阶段需要先取得本人选择的角色，才要求结算带对应答案。
      const requiredHooks = roles.get(context.roleId)?.adjudication?.requiresChoice ?? []
      if (requiredHooks.includes(context.hook as Hook)) {
        const skillId = state.skillWindows.get(window.id) ?? window.id
        const needed = Math.max(1, requiredChoices(context.roleId, context.hook as Hook))
        const answers = state.answers.filter((answer, index) =>
          state.answerMeta[index]?.skillId === skillId && answer.answer !== null)
        if (answers.length < needed) return { issue: 'choice_required' }
        // 修改角色的裁定必须与本次取得的选人、选角两条答案一致；直接核对答案值，不解析问句。
        for (const [index, tool] of ruling.tools.entries()) {
          if (tool.op !== 'role') continue
          const values = answers.map(answer => answer.answer)
          const seatChosen = values.some(value => String(value) === String(tool.target))
          const roleChosen = values.some(value => String(value) === String(tool.roleId))
          if (!seatChosen || !roleChosen) return { issue: 'choice_required', operation: index + 1 }
        }
      }
    }
    // 标记与效果的归属同时看来源席位和来源角色：同席换了角色或复制能力，不能撤掉其它角色创建的效果。
    const owned = new Map([...state.tokens, ...state.effects].map(([id, token]) => [id, `${token.sourceSeat}:${token.roleId}`]))
    const mine = `${context.seat}:${context.roleId}`
    for (const [index, tool] of ruling.tools.entries()) {
      const operation = index + 1
      if ('target' in tool && !state.roster.has(tool.target)) return { issue: 'target', operation }
      if ('expires' in tool && tool.expires && tool.expires.day < Number(state.variables.get('dayNumber'))) {
        return { issue: 'expiration', operation }
      }
      if (tool.op === 'role' || (tool.op === 'perceived' || tool.op === 'ability') && tool.roleId !== null) {
        const next = roles.get(tool.roleId!)
        if (!next || next.gaps.length && !next.adjudication) return { issue: 'role', operation }
      }
      if (tool.op === 'message' && tool.audience !== 'public' && tool.audience.some(seat => seat !== 'moderator' && !state.roster.has(seat))) {
        return { issue: 'audience', operation }
      }
      if (tool.op === 'win' && operation !== ruling.tools.length) return { issue: 'win_last', operation }
      if (tool.op === 'win') {
        // win 只允许该角色在当前阶段的结构化步骤里确实声明过对应胜负分支时提交。
        const declared = roleSteps(context.roleId)[context.hook as Hook]
        const flow = tool.winner === 'good' ? 'win-good' : 'win-evil'
        if (!declared || !declaresFlow(declared, flow)) return { issue: 'win_permission', operation }
      }
      if (tool.op === 'holdWin' && !winRoles.has(context.roleId)) return { issue: 'win_permission', operation }
      if (tool.op === 'death' && context.hook !== 'beforeDeath' || tool.op === 'vote' && context.hook !== 'afterVote' ||
          tool.op === 'nomination' && context.hook !== 'nomination' || tool.op === 'suppressDeaths' && context.hook !== 'night') {
        return { issue: 'hook', operation }
      }
      const effective = effectiveAdjudication(state, context.seat, context.hook)
      const staticAllowed = effective.adj?.allowedOps?.[context.hook as Hook]
      if (staticAllowed && !staticAllowed.includes(tool.op)) return { issue: 'hook', operation }
      for (const rule of effective.adj?.toolRules?.[context.hook as Hook] ?? []) {
        if (!toolAllowedByRule(state, rule, tool)) return { issue: 'hook', operation }
      }
      if (tool.op === 'mark' || tool.op === 'effect') {
        if (owned.has(tool.id) && ruling.mode !== 'exception' && owned.get(tool.id) !== mine) return { issue: 'ownership', operation }
        owned.set(tool.id, mine)
      }
      if (tool.op === 'remove') {
        if (!owned.has(tool.id)) return { issue: 'missing_mark', operation }
        if (ruling.mode !== 'exception' && owned.get(tool.id) !== mine) return { issue: 'ownership', operation }
        owned.delete(tool.id)
      }
      // 同一次技能（同一席、同一有效能力、同一阶段）不能把同一席再排进同一阶段，避免重复发信息。
      // 复制到的能力（哲学家）仍可为自己安排被复制角色的阶段。
      if (tool.op === 'schedule' && tool.target === context.seat && tool.hook === context.hook &&
          state.roster.get(tool.target) === context.roleId && !state.abilities.has(tool.target)) {
        return { issue: 'hook', operation }
      }
    }
  }
  function applyTool(state: State, tool: GrimoireTool, sourceSeat: number, roleId: string,
    events: RuleTransition<State>['events'][number][]) {
    state.mutationSerial++
    const put = (key: string, next: Value) => {
      state.variables.set(key, next)
      state.frames.findLast(frame => frame.deathContext)?.deathContext?.set(key, next)
    }
    switch (tool.op) {
      case 'mark':
        state.effects.delete(tool.id)
        state.tokens.set(tool.id, { sourceSeat, roleId, target: tool.target, label: tool.label, value: tool.value, expires: tool.expires })
        break
      case 'effect': {
        const wasAlive = alive(state, tool.target)
        const wasApparentDead = statuses(state, 'apparentDead').includes(tool.target)
        state.tokens.delete(tool.id)
        state.effects.set(tool.id, { sourceSeat, roleId, target: tool.target, status: tool.status, expires: tool.expires, policy: tool.policy })
        if (tool.status === 'apparentDead' && !wasApparentDead) {
          if (!alive(state, tool.target)) state.variables.set('alive',
            [...list(state.variables.get('alive') ?? []), tool.target].sort((a, b) => number(a) - number(b)))
          if (state.variables.get('phase') === 'night') state.variables.set('nightDeaths',
            [...new Set([...list(state.variables.get('nightDeaths') ?? []), tool.target])])
          else if (wasAlive) events.push({ audience: 'public', data: { type: 'rule.effect', kind: 'player-died', data: { player: tool.target, cause: 'ability' } } })
        }
        break
      }
      case 'remove': state.tokens.delete(tool.id); state.effects.delete(tool.id); break
      case 'ability':
        if (tool.roleId === null) state.abilities.delete(tool.target)
        else state.abilities.set(tool.target, tool.roleId)
        break
      case 'role': {
        state.abilities.delete(tool.target)
        const oldRole = state.roster.get(tool.target)!
        state.roster.set(tool.target, tool.roleId)
        for (const [id, effect] of state.effects) if (effect.sourceSeat === tool.target && effect.roleId === oldRole &&
          effect.policy !== 'persistent') state.effects.delete(id)
        for (const key of state.variables.keys()) if (key.startsWith(`${tool.roleId}:${tool.target}:`)) state.variables.delete(key)
        for (const [id, token] of state.tokens) if (token.sourceSeat === tool.target) state.tokens.delete(id)
        state.variables.delete(`perceived:${tool.target}`)
        state.variables.delete(`perceivedAlignment:${tool.target}`)
        state.variables.set(`roleDay:${tool.target}`, Number(state.variables.get('dayNumber') ?? 0) || 1)
        identityChanged(state, tool.target, events)
        break
      }
      case 'alignment':
        state.alignments.set(tool.target, tool.alignment)
        identityChanged(state, tool.target, events)
        break
      case 'perceived':
        for (const [key, item] of [[`perceived:${tool.target}`, tool.roleId], [`perceivedAlignment:${tool.target}`, tool.alignment]] as const) {
          if (item === null) state.variables.delete(key)
          else state.variables.set(key, item)
        }
        identityChanged(state, tool.target, events)
        break
      case 'wake': {
        const woke = list(state.variables.get('woke') ?? []).filter(seat => seat !== tool.target)
        state.variables.set('woke', tool.awake ? [...woke, tool.target] : woke)
        break
      }
      case 'kill': {
        if (tool.cause === 'execution') {
          if (state.variables.get('phase') === 'day') {
            state.variables.set('executed', true); state.variables.set('executedPlayer', tool.target)
            state.variables.set('lastExecutedRole', state.roster.get(tool.target)!)
            state.variables.set('dayOpen', false); state.variables.set('ballotCancelled', true)
          }
          events.push({ audience: 'public', data: { type: 'rule.effect', kind: 'player-executed', data: { player: tool.target } } })
        }
        if (!alive(state, tool.target)) break
        state.frames.push({ actor: sourceSeat, at: 0, steps: [
          { op: 'set', key: 'victim', value: tool.target }, { op: 'set', key: 'deathCause', value: tool.cause },
          { op: 'set', key: 'deathActor', value: sourceSeat }, { op: 'call', flow: 'eliminate' },
        ] })
        break
      }
      case 'revive': {
        if (alive(state, tool.target)) break
        state.variables.set('alive', [...list(state.variables.get('alive') ?? []), tool.target].sort((a, b) => number(a) - number(b)))
        state.variables.set('ghostVotes', [...new Set([...list(state.variables.get('ghostVotes') ?? []), tool.target])])
        state.variables.set('nightDeaths', list(state.variables.get('nightDeaths') ?? []).filter(seat => seat !== tool.target))
        for (const [id, effect] of state.effects) if (effect.target === tool.target && effect.status === 'apparentDead') state.effects.delete(id)
        if (tool.resetAbility) {
          for (const key of state.variables.keys()) if (key.startsWith(`${state.roster.get(tool.target)}:${tool.target}:`)) state.variables.delete(key)
          for (const [id, token] of state.tokens) if (token.sourceSeat === tool.target) state.tokens.delete(id)
          for (const [id, effect] of state.effects) if (effect.sourceSeat === tool.target) state.effects.delete(id)
        }
        events.push({ audience: 'public', data: { type: 'rule.effect', kind: 'player-revived', data: { player: tool.target } } })
        break
      }
      case 'death': put('victim', tool.target); put('preventDeath', tool.prevent); break
      case 'suppressDeaths': state.variables.set('suppressDeaths', tool.suppressDemon ? Number(state.variables.get('dayNumber')) : null); break
      case 'vote': {
        const votes = list(state.variables.get('yesVotes') ?? []).filter(seat => seat !== tool.target)
        state.variables.set('yesVotes', tool.counts ? [...votes, tool.target] : votes)
        break
      }
      case 'nomination': state.variables.set('ballotCancelled', tool.cancel); break
      case 'schedule': {
        const copy = state.abilities.get(tool.target)
        const mechanism = roles.get(copy ?? state.roster.get(tool.target)!)!
        // 复制到的能力若该阶段自己也由自动步骤执行（如钟表匠的首夜信息），当夜直接执行它的步骤。
        const copyAuto = Boolean(copy) && Boolean(mechanism.adjudication?.autoHooks?.includes(tool.hook as Hook))
        // 同阶段沿用角色自身自动/裁定判断：声明 autoHooks 的能力被复制时走同一自动步骤。
        const runCopied = Boolean(copy) && (copyAuto || !mechanism.adjudication) && mechanism.steps[tool.hook].length > 0
        // 该阶段本来就由角色自动步骤执行的（如亡骨魔的夜间选目标），调度到的当夜也执行同一份步骤。
        const runAuto = !copy && Boolean(mechanism.adjudication?.autoHooks?.includes(tool.hook as Hook)) &&
          mechanism.steps[tool.hook].length > 0
        const frame: Frame = { actor: tool.target, at: 0, role: state.roster.get(tool.target)!, hook: tool.hook, allowDead: true,
          steps: runCopied || runAuto ? mechanism.steps[tool.hook]
            : mechanism.adjudication || copy ? [] : mechanism.steps[tool.hook],
          ...(runCopied ? { copied: copy! } : {}) }
        const currentHook = state.frames.findLast(item => item.hook)?.hook
        // 获得/复制能力后，声明 acquiredNightStart 的角色可按目标能力原槽在当前夜晚立即执行一次。
        const philosopherCopy = Boolean(copy) && Boolean(roles.get(state.roster.get(tool.target)!)?.acquiredNightStart) &&
          state.variables.get('phase') === 'night' && state.frames.length > 0
        if (!philosopherCopy) { state.frames.push(frame); break }
        const field = currentHook === 'firstNight' ? 'firstNight' : 'night'
        const targetOrder = Number(state.definitions.get(copy!)?.[field] ?? 0)
        const orderOf = (item: Frame) => {
          const roleId = item.copied ?? state.roster.get(item.actor ?? -1) ?? ''
          return Number(state.definitions.get(roleId)?.[field] ?? 0)
        }
        const active = state.frames.length - 1
        let insertAt = active
        if (currentHook === 'firstNight') {
          // 官方首夜锚点：哲学家 → 爪牙信息 → 疯子 → 恶魔信息 → 其余首夜顺位。
          // 只在顶层首夜角色帧中按原槽定位：跳过嵌套 if/each 帧，复制帧不越过 demon-info 锚点。
          const demonInfo = state.frames.findLastIndex((item, index) =>
            index < active && item.flow === 'demon-info')
          if (demonInfo >= 0) {
            insertAt = demonInfo
            if (roles.get(copy!)?.firstNightSlot === 'beforeDemon') {
              // 首夜锚点在 minion-info 与 demon-info 之间；同槽时先获得能力者先行动。
              const anchorRole = state.frames.findLastIndex((item, index) => index > demonInfo && index < active &&
                item.actor !== null && item.role !== undefined && roles.get(item.role!)?.firstNightSlot === 'beforeDemon' && item.hook === currentHook)
              insertAt = anchorRole >= 0 ? anchorRole + 1 : demonInfo + 1
            } else {
              // 顶层原槽帧越靠右越早执行；找到早于目标的末位，插到它之后（更靠左）。
              for (let index = demonInfo - 1; index >= 0; index--) {
                const item = state.frames[index]!
                if (item.actor === null || item.role === undefined || item.hook !== currentHook) continue
                if (orderOf(item) >= targetOrder) break
                insertAt = index
              }
            }
            state.frames.splice(insertAt, 0, frame)
            break
          }
        }
        // 栈顶先执行；后续夜晚沿用 255c109 已验证的顺位。
        if (currentHook !== 'firstNight') {
          for (let index = active - 1; index >= 0; index--) {
            const item = state.frames[index]!
            if (item.actor === null || item.hook !== currentHook) continue
            if (orderOf(item) <= targetOrder) { insertAt = index; break }
          }
        }
        state.frames.splice(insertAt, 0, frame)
        break
      }
      case 'holdWin':
        if (tool.hold) state.winHolds.set(sourceSeat, roleId)
        else state.winHolds.delete(sourceSeat)
        break
      case 'win':
        for (const player of state.dirtyIdentity) events.push(...identity(state, player))
        state.dirtyIdentity.clear()
        events.push({ audience: 'public', data: { type: 'rule.effect', kind: 'game-over', data: { winner: tool.winner } } })
        state.frames = []; state.choice = null; state.intervention = null; state.toolDepth = 0
        break
      case 'ask': throw new Error('玩家询问必须单独提交')
      case 'message': events.push({ audience: tool.audience, data: { type: 'rule.effect', kind: 'adjudicated-message', data: { text: tool.text } } }); break
    }
    reconcile(state)
  }
  function tryAfterAuto(state: State, frame: Frame, now: number, events: RuleTransition<State>['events'][number][]): boolean {
    if (!frame.hook || !frame.role || frame.actor === null || state.choice) return false
    const ownerHook = frame.hook
    const ownerRole = frame.role
    const ownerActor = frame.actor
    const auto = roles.get(ownerRole)?.adjudication?.afterAuto?.find(item => item.after === ownerHook &&
      (!item.when || hookConditionMet(state, item.when)))
    if (!auto) return false
    const key = `${ownerActor}:${ownerRole}:${ownerHook}:${String(state.variables.get('dayNumber'))}`
    if (state.opportunitiesOpened.has(key)) return false
    state.opportunitiesOpened.add(key)
    pause(state, rulingWindow(state, ownerActor, auto.open, now))
    events.push({ audience: ['moderator'], data: { type: 'rule.effect', kind: 'adjudication-required',
      data: { seat: ownerActor, roleId: ownerRole, hook: auto.open } } })
    return true
  }
  /** 调度出后续同夜行动后，在行动前检查栈中仍挂起的角色自动能力是否需要立即开一次当夜裁定。 */
  function tryAfterAutoInStack(state: State, now: number, events: RuleTransition<State>['events'][number][]): boolean {
    for (let index = state.frames.length - 1; index >= 0; index--) {
      const item = state.frames[index]!
      if (!item.hook || !item.role || item.actor === null || item.simulated) continue
      if (tryAfterAuto(state, item, now, events)) return true
    }
    return false
  }
  function advance(state: State, now: number, events: RuleTransition<State>['events'][number][]): RuleTransition<State> {
    let budget = 5_000
    while (!state.choice && state.frames.length) {
      if (--budget === 0) throw new Error('规则流程未在限定步骤内暂停或结束')
      const frame = state.frames.at(-1)!
      reconcile(state)
      if (frame.at === 0 && frame.role) {
        const night = frame.hook === 'firstNight' || frame.hook === 'night'
        const firstNight = night && state.variables.get('phase') === 'night' && state.variables.get('dayNumber') === 1
        const skill = state.definitions.get(state.abilities.get(frame.actor!) ?? frame.role)
        if (state.roster.get(frame.actor!) !== frame.role || firstNight && readRoleTiming(skill?.ability).skipGlobalFirstNight || (night &&
            ((!frame.allowDead && !alive(state, frame.actor!) && !statuses(state, 'abilityAfterDeath').includes(frame.actor!)) ||
             (!roles.get(frame.role)?.adjudication && statuses(state, 'suppressed').includes(frame.actor!))))) {
          state.frames.pop()
          continue
        }
        const adjudication = roles.get(frame.role)?.adjudication
        // 只有该阶段确实交给主持裁定的角色才暂停；角色自身的自动步骤（如哲学家的选角）照常执行。
        const auto = Boolean(adjudication?.autoHooks?.includes(frame.hook as Hook)) && !state.abilities.has(frame.actor!)
        // 自动夜间步骤也遵守受压制：被压制时不打开该席位的夜间窗口，不产生击杀或信息。
        if ((auto || frame.copied) && night && statuses(state, 'suppressed').includes(frame.actor!)) {
          state.frames.pop()
          continue
        }
        const adjudicatedHook = !auto && !frame.copied && Boolean(adjudication || state.abilities.has(frame.actor!))
        if (adjudicatedHook && frame.hook && !frame.adjudicated) {
          const when = effectiveAdjudication(state, frame.actor!, frame.hook).adj?.hookWhen?.[frame.hook]
          if (when !== undefined && !value(state, frame.actor, when, now)) {
            // 只有规则明确声明整个钩子不适用才跳过；不合成裁定，也不提前放行其它钩子。
            state.frames.pop()
            continue
          }
          frame.adjudicated = true
          pause(state, rulingWindow(state, frame.actor!, frame.hook, now))
          events.push({ audience: ['moderator'], data: { type: 'rule.effect', kind: 'adjudication-required',
            data: { seat: frame.actor!, roleId: frame.role, hook: frame.hook } } })
          continue
        }
      }
      if (frame.bind) {
        state.variables.set(frame.bind.name, frame.bind.value)
        delete frame.bind
      }
      const step = frame.steps[frame.at++]
      if (!step) {
        if (frame.restore) for (const [key, item] of frame.restore) state.variables.set(key, item)
        if (frame.flow === 'check-win') state.lastWinSerial = state.mutationSerial
        if (frame.publishIdentity) {
          state.identitiesReady = true
          for (const seat of state.roster.keys()) events.push(...identity(state, seat))
        }
        // 自动能力完成后可声明当夜一次性裁定机会；只在角色阶段帧结束时判断，避免中途误触。
        if (!(frame.hook === 'night' && tryAfterAuto(state, frame, now, events))) state.frames.pop()
        continue
      }
      const evaluate = (expr: Expression) => value(state, frame.actor, expr, now)
      const childFrame = (fields: Partial<Frame> & Pick<Frame, 'steps'>): Frame =>
        ({ at: 0, actor: frame.actor, ...fields, ...(frame.simulated ? { simulated: true as const } : {}) })
      const push = (steps: Step[]) => state.frames.push(childFrame({ steps }))
      switch (step.op) {
        case 'grimoire': applyTool(state, step.tool, step.sourceSeat, step.roleId, events); break
        case 'settled':
          state.toolDepth--
          if (state.toolDepth === 0) {
            for (const player of state.dirtyIdentity) events.push(...identity(state, player))
            state.dirtyIdentity.clear()
          }
          if (step.check && state.toolDepth === 0 && !state.frames.some(frame => frame.deathContext) &&
              !state.frames.some(frame => frame.flow === 'check-win') && state.lastWinSerial !== state.mutationSerial) {
            state.frames.push({ steps: flows.get('check-win')!, at: 0, actor: null, flow: 'check-win' })
          }
          break
        case 'set': {
          const name = evaluate(step.key)
          if (frame.simulated && ['alive','poisoned','drunken','suppressed','disabled','protected','woke','nightDeaths','victim','deathCause','deathActor','deathRole','preventDeath','executed','executedPlayer','lastExecutedRole','winBlocked','dayOpen','yesVotes','ghostVotes','suppressDeaths'].includes(String(name))) break
          if (typeof name !== 'string' || !name.trim()) throw new Error('状态变量键需要非空字符串')
          const key = name
          const next = evaluate(step.value)
          const previous = key === 'phase' ? state.variables.get('phase') : undefined
          state.variables.set(key, next)
          state.mutationSerial++
          if (key === 'phase' && next === 'night') {
            if (previous !== 'night') state.variables.set('suppressDeaths', null)
            reconcile(state, 'night')
          }
          if (key === 'phase' && next === 'day') state.variables.set('suppressDeaths', null)
          if (key === 'alive') reconcile(state)
          if (['preventDeath', 'deathRole', 'aliveBeforeDeath', 'deathCheckedTarget'].includes(key)) {
            const context = state.frames.findLast(item => item.deathContext)?.deathContext
            context?.set(key, next)
            if (key === 'deathRole') {
              for (const name of ['victim', 'deathCause', 'deathActor']) context?.set(name, state.variables.get(name) ?? null)
            }
          }
          if (state.identitiesReady && key.startsWith('perceived:')) {
            const seat = Number(key.slice('perceived:'.length))
            if (state.roster.has(seat)) events.push(...identity(state, seat))
          }
          break
        }
        case 'emit': {
          const audience = evaluate(step.audience) as RuleAudience
          const data: RuleEffectEvent = { type: 'rule.effect', kind: step.kind, data: evaluate(step.data) }
          events.push({ audience: frame.simulated ? [frame.actor!, 'moderator'] : audience, data })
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
          const prompt = step.prompt === undefined ? null : evaluate(step.prompt)
          const timeout = evaluate(step.timeoutMs)
          assertChoiceDuration(timeout)
          const intent = step.save === 'openNominations' ? 'open-nominations' as const
            : step.save === 'dayChoice' ? 'nomination-turn' as const : undefined
          const visibility = step.visibility ?? 'public'
          let window: RuleWindow = { id: `mechanism-${++state.nextWindow}`, actor: actor as RuleViewer, expiresAt: now + timeout,
            input: 'choose', visibility,
            ...(intent ? { intent } : {}),
            ...(typeof prompt === 'string' ? { prompt } : {}), candidates: [...candidates].map(([id, option]) => ({
              id, label: typeof option === 'number' ? `${option} 号位` : String(state.definitions.get(id)?.name ?? id),
            })) }
          window = attachNomination(annotateDayPhase(state, window), state)
          state.choice = { window, save: step.save, candidates,
            ...(typeof step.timeoutMs === 'object' ? { keepDeadline: true } : {}) }
          break
        }
        case 'say': {
          const actor = evaluate(step.actor)
          if (actor === null) { state.variables.set(step.save, null); break }
          if (actor !== 'moderator' && (typeof actor !== 'number' || !state.roster.has(actor))) {
            throw new Error('规则陈述没有合法的操作者')
          }
          const timeout = evaluate(step.timeoutMs)
          assertChoiceDuration(timeout)
          const prompt = step.prompt === undefined ? null : evaluate(step.prompt)
          const maxLength = step.maxLength === undefined ? 300 : number(evaluate(step.maxLength))
          if (!Number.isSafeInteger(maxLength) || maxLength <= 0 || maxLength > 100_000) {
            throw new Error('规则陈述的长度上限无效')
          }
          const intent = step.intent ?? (step.save === 'nominationReason' ? 'nomination-reason' as const
            : step.save === 'nominationResponse' ? 'nomination-response' as const : undefined)
          const speechDuration = (intent === 'nomination-reason' || intent === 'nomination-response') && typeof actor === 'number'
            ? nominationSpeechDurationFor(state.controllers.get(actor) ?? 'human') : timeout
          const skipId = intent === 'nomination-reason' ? '跳过陈述' : intent === 'nomination-response' ? '跳过回应' : '跳过'
          const rawWindow: RuleWindow = { id: `mechanism-${++state.nextWindow}`, actor: actor as RuleViewer,
            expiresAt: now + speechDuration, input: 'speak', visibility: step.visibility ?? 'public', maxLength,
            ...(intent ? { intent } : {}),
            ...(typeof step.ballotId === 'string' ? { ballotId: step.ballotId }
              : typeof state.variables.get('ballotId') === 'string' && (intent === 'nomination-reason' || intent === 'nomination-response')
                ? { ballotId: state.variables.get('ballotId') as string } : {}),
            ...(typeof prompt === 'string' ? { prompt } : {}),
            candidates: [{ id: skipId, label: skipId }] }
          const window = attachNomination(annotateDayPhase(state, rawWindow), state)
          state.choice = { window, save: step.save, candidates: new Map([[skipId, null]]), maxLength,
            ...(typeof step.timeoutMs === 'object' ? { keepDeadline: true } : {}) }
          if (state.ballot && window.ballotId === state.ballot.id && state.ballot.phase === 'statements') {
            syncBallotWindows(state, state.ballot, window.expiresAt)
          }
          break
        }
        case 'guesses': {
          const actor = evaluate(step.actor)
          if (actor === null) { state.variables.set(step.save, []); break }
          if (typeof actor !== 'number' || !state.roster.has(actor)) throw new Error('规则猜测行动没有合法的操作者')
          const max = number(evaluate(step.max))
          if (!Number.isSafeInteger(max) || max < 1 || max > 20) throw new Error('规则猜测上限无效')
          const timeout = evaluate(step.timeoutMs)
          assertChoiceDuration(timeout)
          const prompt = step.prompt === undefined ? null : evaluate(step.prompt)
          const guessSeats = step.seats === undefined ? [...state.roster.keys()] : list(evaluate(step.seats)).map(number)
          const guessRoles = step.roles === undefined ? [...roles.keys()] : list(evaluate(step.roles)).map(String)
          if (new Set(guessSeats).size !== guessSeats.length || guessSeats.some(seat => !state.roster.has(seat)) ||
              !guessRoles.length || new Set(guessRoles).size !== guessRoles.length || guessRoles.some(roleId => !roles.has(roleId))) {
            throw new Error('规则猜测的合法候选无效')
          }
          const window: RuleWindow = { id: `mechanism-${++state.nextWindow}`, actor, expiresAt: now + timeout,
            input: 'guess', visibility: step.visibility ?? 'public', maxGuesses: max,
            guessSeats: guessSeats.map(String), guessRoles: [...guessRoles],
            ...(typeof prompt === 'string' ? { prompt } : {}),
            candidates: [{ id: '提交猜测', label: '提交猜测' }, { id: '跳过', label: '跳过（不公开猜测、不使用能力）' }].concat(guessSeats.map(seat => ({ id: String(seat), label: `${seat} 号位` }))).concat(guessRoles.map(roleId => ({ id: roleId, label: String(state.definitions.get(roleId)?.name ?? roleId) }))) }
          state.choice = { window: annotateDayPhase(state, window), save: step.save, candidates: new Map(), maxGuesses: max, guessSeats, guessRoles }
          break
        }
        case 'open-ballot': {
          const target = number(evaluate(step.target))
          if (!state.roster.has(target)) throw new Error('规则投票的目标席位无效')
          const voters = list(evaluate(step.voters)).map(number)
          if (!voters.length || new Set(voters).size !== voters.length || voters.some(seat => !state.roster.has(seat))) {
            throw new Error('规则投票的合法席位无效')
          }
          const timeout = evaluate(step.timeoutMs)
          assertChoiceDuration(timeout)
          const thinkMs = step.thinkMs === undefined ? 0 : evaluate(step.thinkMs)
          if (typeof thinkMs !== 'number' || !Number.isSafeInteger(thinkMs) || thinkMs < 0 || thinkMs > 86_400_000) {
            throw new Error('规则投票思考时间需要在 0 毫秒与 24 小时之间')
          }
          if (state.ballot && state.ballot.target === target) break
          const id = freshBallotId(state)
          const order = orderedVoters(state, target, voters)
          const skipped = [...state.roster.keys()].filter(seat => !order.includes(seat))
          const ballot: NonNullable<State['ballot']> = {
            id, target, order, cursor: 0, intents: new Map(), unsubmitted: new Set(), intentWindows: new Map(),
            thinkMs, phase: 'statements', skipped, samplingStartsAt: null, samples: [],
          }
          // 正式提名后真人即可投；AI 在回应完成后再获窗口。
          for (const seat of order) {
            if (state.controllers.get(seat) !== 'ai') ballot.intentWindows.set(seat, ballotIntentWindow(state, ballot, seat, now + timeout))
          }
          state.ballot = ballot
          state.variables.set('ballotId', id)
          state.variables.set('ballotTarget', target)
          state.variables.set('yesVotes', [])
          state.variables.set('demonVotes', [])
          state.variables.set('voteCount', 0)
          state.variables.set('ballotRawYes', [])
          state.variables.set('ballotEffectiveYes', [])
          const publicAlive = list(state.variables.get('alive') ?? []).filter(item => !statuses(state, 'apparentDead').includes(item))
          state.variables.set('ballotThreshold', Math.ceil(publicAlive.length / 2))
          syncBallotWindows(state, ballot)
          events.push({ audience: 'public', data: { type: 'rule.effect', kind: 'ballot-opened', data: {
            player: target, ballotId: id, voters: order, order, skipped, state: 'statements',
          } } })
          break
        }
        case 'vote': {
          const ballot = state.ballot
          if (!ballot) break
          if (ballot.phase === 'statements') {
            const voters = list(evaluate(step.voters)).map(number)
            if (!voters.length || new Set(voters).size !== voters.length || voters.some(seat => !state.roster.has(seat))) {
              throw new Error('规则投票的合法席位无效')
            }
            ballot.order = orderedVoters(state, ballot.target, voters)
            ballot.skipped = [...state.roster.keys()].filter(seat => !ballot.order.includes(seat))
            for (const seat of ballot.intentWindows.keys()) if (!ballot.order.includes(seat)) ballot.intentWindows.delete(seat)
            ballot.samplingStartsAt ??= now + ballot.thinkMs
            ballot.phase = 'buffer'
            events.push(ballotEvent(ballot))
          }
          const startsAt = ballot.samplingStartsAt!
          if (ballot.phase === 'buffer' && now >= startsAt) {
            ballot.phase = 'sampling'
            events.push(ballotEvent(ballot))
          }
          // 追赶时按固定截止锁票；只对尚未轮到的席位发放意向窗。
          while (ballot.phase === 'sampling' && ballot.cursor < ballot.order.length) {
            const deadline = ballotDeadline(startsAt, ballot.cursor)
            if (now < deadline) break
            sampleBallotSeat(state, ballot, ballot.order[ballot.cursor++]!, deadline, events)
            if (ballot.cursor === ballot.order.length) ballot.phase = 'finished'
            events.push(ballotEvent(ballot))
          }
          if (ballot.phase === 'finished') {
            state.variables.set('ballotRawYes', [...list(state.variables.get('yesVotes') ?? [])])
            const publicAlive = list(state.variables.get('alive') ?? []).filter(item => !statuses(state, 'apparentDead').includes(item))
            state.variables.set('ballotThreshold', Math.ceil(publicAlive.length / 2))
            state.ballot = null
            break
          }
          for (let index = ballot.cursor; index < ballot.order.length; index++) {
            const seat = ballot.order[index]!
            if (!ballot.intentWindows.has(seat)) {
              ballot.intentWindows.set(seat, ballotIntentWindow(state, ballot, seat, ballotDeadline(startsAt, index)))
            }
          }
          syncBallotWindows(state, ballot)
          if (ballot.phase === 'buffer') pause(state, ballotTimer(`${ballot.id}-buffer`, startsAt))
          else pause(state, ballotTimer(`${ballot.id}-sample-${ballot.cursor}`, ballotDeadline(startsAt, ballot.cursor)))
          frame.at--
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
            state.frames.push(childFrame({ steps: step.steps, bind: { name: step.save, value: item } }))
          }
          break
        case 'call': {
          if (frame.simulated && (step.flow === 'eliminate' || step.flow === 'check-win')) break
          if (step.flow === 'eliminate' && state.variables.get('phase') === 'night' &&
              state.variables.get('suppressDeaths') === state.variables.get('dayNumber') && state.variables.get('deathCause') === 'demon') break
          if (step.flow === 'check-win') {
            if (state.toolDepth > 0 || state.frames.some(item => item.flow === 'check-win')) break
            if (state.lastWinSerial === state.mutationSerial) break
          }
          const next: Frame = childFrame({ steps: flows.get(step.flow)!, flow: step.flow })
          if (step.flow === 'eliminate') {
            const keys = ['victim', 'deathCause', 'deathActor', 'preventDeath', 'deathRole', 'aliveBeforeDeath', 'deathCheckedTarget']
            const current = new Map(keys.map(key => [key, state.variables.get(key) ?? null]))
            next.restore = new Map(state.frames.findLast(item => item.deathContext)?.deathContext ?? current)
            next.deathContext = current
          }
          state.frames.push(next)
          break
        }
        case 'hook': {
          reconcile(state, step.hook)
          const players = list(evaluate(step.players)).map(number)
          const field = step.hook === 'firstNight' || step.hook === 'night' ? step.hook : null
          const order = (seat: number) => {
            if (!field) return 0
            const roleId = state.roster.get(seat) ?? ''
            const sim = roles.get(roleId)?.simulatePerceived
            const perceived = sim ? state.variables.get(`perceived:${seat}`) : undefined
            const effective = typeof perceived === 'string' ? perceived : state.abilities.get(seat) ?? roleId
            return state.definitions.get(effective)?.[field] ?? 0
          }
          const sorted = players.sort((a, b) => order(b) - order(a) || b - a)
          const seated = (seat: number): { seat: number } => ({ seat })
          const anchor = step.hook === 'firstNight' && sorted.length === state.roster.size &&
            sorted.every(seat => state.roster.has(seat)) && flows.has('minion-info') && flows.has('demon-info')
          // 首夜按数值升序执行；帧栈后进先出，因此按执行顺序的倒序压栈。
          const entries: ({ seat: number } | { flow: string })[] = anchor
            ? (() => {
                // 首夜锚点由角色数据声明：beforeMinion → 爪牙信息 → beforeDemon → 恶魔信息 → 其余首夜顺位。
                const exec = [...sorted].reverse()
                const beforeMinion = exec.filter(seat => roles.get(state.roster.get(seat) ?? '')?.firstNightSlot === 'beforeMinion')
                const beforeDemon = exec.filter(seat => roles.get(state.roster.get(seat) ?? '')?.firstNightSlot === 'beforeDemon')
                const rest = exec.filter(seat => !['beforeMinion', 'beforeDemon'].includes(roles.get(state.roster.get(seat) ?? '')?.firstNightSlot ?? ''))
                return [
                  ...beforeMinion.map(seated), { flow: 'minion-info' },
                  ...beforeDemon.map(seated), { flow: 'demon-info' },
                  ...rest.map(seated),
                ].reverse()
              })()
            : (() => {
                if (step.hook !== 'night') return sorted.map(seated)
                const exec = [...sorted].reverse()
                const early = exec.filter(seat => roles.get(state.roster.get(seat) ?? '')?.nightSlot !== 'beforeDemon')
                const delayed = exec.filter(seat => roles.get(state.roster.get(seat) ?? '')?.nightSlot === 'beforeDemon')
                const demonIndex = early.findIndex(seat => teamOf(state, seat) === 'demon')
                const position = demonIndex < 0 ? early.length : demonIndex
                const ordered = [...early.slice(0, position), ...delayed, ...early.slice(position)]
                return ordered.reverse().map(seated)
              })()
          for (const entry of entries) {
            if ('flow' in entry) {
              state.frames.push({ steps: flows.get(entry.flow)!, at: 0, actor: frame.actor, flow: entry.flow })
              continue
            }
            const seat = entry.seat
            const role = state.roster.get(seat)
            const mechanism = role ? roles.get(role) : undefined
            const simulatedId = mechanism?.simulatePerceived ? state.variables.get(`perceived:${seat}`) : undefined
            const simulatedRole = typeof simulatedId === 'string' ? roles.get(simulatedId) : undefined
            const simulatedSteps = simulatedRole?.steps[step.hook] ?? []
            const simulatedAdjudicated = mechanism?.adjudication?.hooks.includes(step.hook) ||
              Boolean(mechanism?.adjudication?.playerFollowup?.[step.hook as Hook])
            if (mechanism?.simulatePerceived && simulatedRole && simulatedSteps.length && role && !simulatedAdjudicated) {
              const trace: Step[] = step.track ? [{ op: 'set', key: step.track, value: { fn: 'append', args: [{ fn: 'get', args: [step.track] }, seat] } }] : []
              state.frames.push({ steps: [...trace, ...simulatedSteps], at: 0, actor: seat, role: role as string, hook: step.hook, simulated: true })
              continue
            }
            const copied = state.abilities.has(seat) ? roles.get(state.abilities.get(seat)!) : undefined
            // 复制/获得的能力与自身角色使用同一 autoHooks 判据：自动能力在后续夜晚也自动执行。
            const copyId = state.abilities.get(seat)
            const copyRole = copyId ? roles.get(copyId) : undefined
            const copiedAuto = Boolean(copyId && copyRole && role && (copyRole.adjudication?.autoHooks?.includes(step.hook) || !copyRole.adjudication) && copyRole.steps[step.hook].length)
            if (copiedAuto && copyId && copyRole && role) {
              const trace: Step[] = step.track ? [{ op: 'set', key: step.track, value: { fn: 'append', args: [{ fn: 'get', args: [step.track] }, seat] } }] : []
              state.frames.push({ steps: [...trace, ...copyRole.steps[step.hook]!], at: 0, actor: seat, role, hook: step.hook, copied: copyId })
              continue
            }
            // 明确列为 autoHooks 的阶段由角色自身自动步骤执行，不走主持裁定。
            const auto = mechanism?.adjudication?.autoHooks?.includes(step.hook) && !state.abilities.has(seat)
            // 只为获得能力而保留本席的阶段不打开空裁定窗口。
            if (role && roles.get(role)?.acquiredNightStart && !mechanism?.steps[step.hook].length) {
              const copyId = state.abilities.get(seat)
              const copyRole = copyId ? roles.get(copyId) : undefined
              const copyHandles = Boolean(copyRole &&
                (copyRole.adjudication?.hooks.includes(step.hook) || copyRole.steps[step.hook].length))
              if (!copyHandles) continue
            }
            const mediated = !auto && (mechanism?.adjudication?.hooks.includes(step.hook) || copied?.adjudication?.hooks.includes(step.hook) ||
              copied?.steps[step.hook].length)
            const steps = auto ? mechanism?.steps[step.hook] : mechanism?.adjudication || copied ? [] : mechanism?.steps[step.hook]
            if ((!mediated && !steps?.length) || !role) continue
            const trace: Step[] = step.track ? [{
              op: 'set', key: step.track, value: { fn: 'append', args: [{ fn: 'get', args: [step.track] }, seat] },
            }] : []
            state.frames.push({ steps: auto ? [...trace, ...steps!] : mechanism?.adjudication || copied ? [] : [...trace, ...steps!], at: 0, actor: seat, role, hook: step.hook })
          }
          break
        }
        case 'assign': {
          if (frame.simulated) break
          state.mutationSerial++
          const player = number(evaluate(step.player))
          const role = String(evaluate(step.role))
          if (!state.roster.has(player) || !roles.has(role)) throw new Error('规则试图分配规则池外的角色或玩家')
          if (!assignableRole(role)) throw new Error(`角色 ${role} 尚有未覆盖规则，不能分配`)
          const oldRole = state.roster.get(player)!
          state.roster.set(player, role)
          // 换角统一初始化：旧角色与目标角色在本席的变量（含已用限次）都清掉，该席旧的来源标记同样失效。
          for (const key of [...state.variables.keys()]) {
            if (key.startsWith(`${oldRole}:${player}:`) || key.startsWith(`${role}:${player}:`)) state.variables.delete(key)
          }
          for (const [id, token] of state.tokens) if (token.sourceSeat === player) state.tokens.delete(id)
          for (const [id, effect] of state.effects) {
            if (effect.sourceSeat === player && effect.roleId === oldRole && effect.policy !== 'persistent') state.effects.delete(id)
          }
          state.abilities.delete(player)
          state.variables.delete(`perceived:${player}`)
          state.variables.delete(`perceivedAlignment:${player}`)
          state.variables.set(`roleDay:${player}`, Number(state.variables.get('dayNumber') ?? 0) || 1)
          identityChanged(state, player, events)
          break
        }
        case 'setAlignment': {
          if (frame.simulated) break
          state.mutationSerial++
          const player = number(evaluate(step.player))
          const alignment = evaluate(step.alignment)
          if (!state.roster.has(player) || (alignment !== 'good' && alignment !== 'evil')) {
            throw new Error('规则试图设置无效玩家或阵营')
          }
          state.alignments.set(player, alignment)
          identityChanged(state, player, events)
          break
        }
        case 'ability': {
          if (frame.simulated) break
          state.mutationSerial++
          // 复用裁定层已有的能力挂载写入：只改变附加能力，不改变真实角色与阵营。
          const target = number(evaluate(step.target))
          const roleId = evaluate(step.role)
          if (!state.roster.has(target) || roleId !== null && !roles.has(String(roleId))) {
            throw new Error('规则试图授予无效席位或角色能力')
          }
          applyTool(state, { op: 'ability', target, roleId: roleId === null ? null : String(roleId) }, frame.actor ?? target, frame.role ?? '', events)
          break
        }
        case 'effect': {
          if (frame.simulated) break
          // 复用裁定层已有的持续效果写入，按来源记录以便失能、改角或死亡时自动撤销。
          const target = number(evaluate(step.target))
          if (!state.roster.has(target)) throw new Error('规则试图写入无效席位的持续效果')
          const value = evaluate(step.expires) as Value
          const expires = value === null ? null : value as { phase: 'night' | 'dawn' | 'dayEnd'; day: number }
          // each/loop 内层帧不继承 role，按当前席位真实角色记录来源，便于失能/改角时撤销。
          const sourceRole = frame.role ?? state.roster.get(frame.actor ?? target) ?? ''
          applyTool(state, { op: 'effect', id: String(evaluate(step.id)), target,
            status: String(evaluate(step.status)) as 'poisoned' | 'drunken' | 'disabled' | 'protected' | 'suppressed' | 'abilityAfterDeath' | 'apparentDead',
            expires, policy: String(evaluate(step.policy)) as EffectPolicy }, frame.actor ?? target, sourceRole, events)
          break
        }
        case 'schedule': {
          if (frame.simulated) break
          state.mutationSerial++
          const target = number(evaluate(step.target))
          if (!state.roster.has(target)) throw new Error('规则试图安排无效席位的行动')
          applyTool(state, { op: 'schedule', target, hook: step.hook as 'firstNight' | 'night' | 'day' },
            frame.actor ?? target, frame.role ?? '', events)
          if (tryAfterAutoInStack(state, now, events)) break
          break
        }
        case 'stop':
          state.frames = []
          break
      }
    }
    if (!state.choice && !state.frames.length && state.phaseSkill) {
      finishPhaseSkill(state, now)
    }
    if (!state.choice && !state.frames.length && state.intervention) {
      const suspended = state.intervention
      state.intervention = null
      state.frames = suspended.frames
      if (suspended.choice) {
        const owner = suspended.window.actor
        const closedDay = state.variables.get('dayOpen') === false && suspended.dayOpen !== false
        const changedOwner = typeof owner === 'number' &&
          (suspended.ownerAlive && !alive(state, owner) || suspended.ownerRole !== state.roster.get(owner))
        const expiresAt = suspended.choice.keepDeadline ? suspended.window.expiresAt : now + 600_000
        if (closedDay || changedOwner || expiresAt <= now) {
          state.variables.set(suspended.choice.save, null)
          if (closedDay) {
            const day = state.frames.findLastIndex(frame => frame.flow === 'day')
            if (day >= 0) state.frames = state.frames.slice(0, day + 1)
          }
          return advance(state, now, events)
        }
        const resumedId = `mechanism-${++state.nextWindow}`
        state.choice = { ...suspended.choice, window: { ...suspended.window,
          id: resumedId, expiresAt } }
        // 介入恢复的窗口沿用原技能会话，之前取得的答案仍属于同一次技能。
        const suspendedSkill = state.skillWindows.get(suspended.choice.window.id)
        if (suspendedSkill) state.skillWindows.set(resumedId, suspendedSkill)
        // 原技能正在等待的玩家询问一并恢复，答案仍写回原技能的那一条记录。
        if (suspended.inquiry) state.inquiry = suspended.inquiry
      }
    }
    if (!state.frames.length && !state.choice && state.toolDepth > 0) {
      // 角色流程直接结束整局（如 beforeDeath 调 win-evil）不会回到 settled 帧；
      // 结束残留事务并照常投递已产生事件，避免胜负事件留在待发队列里。
      state.toolDepth = 0
      for (const player of state.dirtyIdentity) events.push(...identity(state, player))
      state.dirtyIdentity.clear()
    }
    let delivered = events
    if (state.toolDepth > 0) {
      delivered = []
      for (const event of events) {
        if (event.audience !== 'public' && event.audience.every(viewer => viewer === 'moderator')) delivered.push(event)
        else state.pendingEvents.push(event)
      }
    } else if (state.pendingEvents.length) {
      delivered = [...state.pendingEvents, ...events]
      state.pendingEvents = []
    }
    return { state, windows: currentWindows(state), events: delivered }
  }

  return {
    ...(rules.roles.some(role => role.adjudication) ? { execution: 'adjudicated' as const } : {}),
    binding,
    roleIds: [...roles.keys()],
    assess({ script, seats }) {
      const issues: ModuleCoverageIssue[] = []
      if (seats.length !== assigned.length) issues.push({ code: 'SEATS_UNSUPPORTED', roleIds: [], message: '人数与外部规则阵容不一致' })
      if (mechanismScriptDigest(script) !== rules.scriptDigest ||
          script.roles.some(role => !roles.has(role.id) || role.kind !== 'definition')) {
        issues.push({ code: 'SCRIPT_UNSUPPORTED', roleIds: [], message: '剧本角色或内容与外部规则不一致' })
      }
      for (const id of assigned) {
        if (!roles.get(id)!.adjudication) for (const message of roles.get(id)!.gaps) issues.push({ code: 'ROLE_UNVERIFIED', roleIds: [id], message })
      }
      return issues.length ? { outcome: 'incomplete', issues } : { outcome: 'covered' }
    },
    initialize({ script, seats, controllers }, now) {
      const definitions: State['definitions'] = new Map()
      for (const { id, source } of script.roles) {
        if (typeof source === 'string') throw new Error(`缺少角色 ${id} 的剧本定义`)
        definitions.set(id, {
          name: source.name ?? id, team: source.team ?? null, ability: String(source.ability ?? ''),
          firstNight: Number(source.firstNight ?? 0), night: Number(source.otherNight ?? 0),
        })
      }
      for (const [id, definition] of definitions) {
        const phase = roles.get(id)?.dayPhase
        if (phase) definition.dayPhase = phase
      }
      const roster = new Map(seats.map((seat, index) => [seat, assigned[index]!]))
      const variables = new Map<string, Value>([
        ['alive', [...seats]], ['ghostVotes', [...seats]], ['dayNumber', 0], ['phase', 'night'],
        ['poisoned', []], ['drunken', []], ['suppressed', []], ['disabled', []],
        ['protected', []], ['woke', []], ['nightDeaths', []], ['suppressDeaths', null], ['voteHistory', []],
        ['nominationHistory', []], ['nominationLog', []], ['daySkipped', []], ['nominated', []], ['nominators', []], ['daySkillsUsed', []],
        ['ballotSerial', 0], ['ballotId', null], ['ballotRawYes', []], ['ballotEffectiveYes', []], ['ballotThreshold', 0],
        ['executed', false], ['executedPlayer', null], ['lastExecutedRole', null],
        ['victim', null], ['deathCause', null], ['deathActor', null], ['preventDeath', false],
        ['deathRole', null], ['aliveBeforeDeath', seats.length], ['winBlocked', false], ['dayPhase', null],
      ])
      const alignments = new Map(seats.map(seat => [seat,
        ['minion', 'demon'].includes(String(definitions.get(roster.get(seat)!)?.team)) ? 'evil' : 'good']))
      for (const seat of seats) variables.set(`roleDay:${seat}`, 1)
      const state: State = {
        variables, roster, alignments, identitiesReady: false, definitions,
        controllers: new Map(seats.map(seat => [seat, controllers?.[seat] === 'ai' ? 'ai' : 'human'])),
        frames: [
          { steps: flows.get('start')!, at: 0, actor: null },
          { steps: [{ op: 'hook', hook: 'setup', players: { fn: 'players', args: [] }, track: null }],
            at: 0, actor: null, publishIdentity: true },
        ], nextWindow: 0, choice: null, tokens: new Map(), effects: new Map(), winHolds: new Map(), guesses: null, mutationSerial: 0, lastWinSerial: -1,
        adjudications: new Set(), halted: null, intervention: null, phaseSkill: null, inquiry: null, ballot: null, pendingEvents: [], dirtyIdentity: new Set(), answers: [], answerMeta: [], skillWindows: new Map(), abilities: new Map(), opportunitiesOpened: new Set(), toolDepth: 0,
      }
      return advance(state, now, [])
    },
    grimoire(state) { return snapshot(state) },
    daySummary(state) {
      const alive = list(state.variables.get('alive') ?? []).filter(seat => !statuses(state, 'apparentDead').includes(seat)) as number[]
      const nominators = list(state.variables.get('nominators') ?? []) as number[]
      const topTarget = state.variables.get('topTarget')
      const tied = Boolean(state.variables.get('tied'))
      // 引擎已实际发出本日处决（含前一位玩家在日终/技能中被处决，或因免死未死亡）后，不再把旧最高票当作待处决人选。
      const resolved = Boolean(state.variables.get('executed')) ||
        Number(state.variables.get('executedPlayer') ?? 0) > 0
      return {
        publicAlive: alive,
        nominators,
        pendingExecution: resolved || tied || typeof topTarget !== 'number' ? null : topTarget,
        dayOpen: !state.halted && !resolved && state.variables.get('dayOpen') !== false,
        executedPlayer: resolved && typeof (state.variables.get('executedPlayer') ?? null) === 'number'
          ? state.variables.get('executedPlayer') as number : null,
      }
    },
    beginDayPhase(state, phase, now) {
      if (state.halted) return null
      if (phase === 'nomination') {
        const had = state.phaseSkill !== null
        abortPhaseSkill(state, now)
        state.variables.set('dayPhase', null)
        return had ? { state, windows: currentWindows(state), events: [] } : null
      }
      if (state.variables.get('phase') !== 'day') return null
      if (state.phaseSkill?.phase === phase) return null
      const had = state.phaseSkill !== null
      abortPhaseSkill(state, now)
      state.variables.set('dayPhase', phase)
      const started = startPhaseSkills(state, phase, now, [])
      if (!started.opened) {
        state.variables.set('dayPhase', null)
        return had || started.events.length ? { state, windows: currentWindows(state), events: started.events } : null
      }
      return { state, windows: currentWindows(state), events: started.events }
    },
    reanchorDay(state, now) {
      if (state.halted) return null
      const alive = list(state.variables.get('alive') ?? []).filter(seat => !statuses(state, 'apparentDead').includes(seat)).length
      if (alive <= 0) return null
      const nominationsEndAt = now + alive * 60_000
      // 开日的 dayStartAt / discussionEndsAt 已由房间按开日权威值使用；这里只接管提名流程截止。
      state.variables.set('nominationsEndAt', nominationsEndAt)
      return nominationsEndAt
    },
    intervene(state, window, sourceSeat, reason, now) {
      if (state.intervention || state.choice?.window.id !== window.id || window.adjudication || !state.roster.has(sourceSeat)) return null
      const role = roles.get(state.roster.get(sourceSeat)!)!
      if (!role.adjudication) return null
      state.intervention = { window, frames: state.frames, choice: state.choice, inquiry: state.inquiry,
        ownerAlive: typeof window.actor === 'number' && alive(state, window.actor),
        ownerRole: typeof window.actor === 'number' ? state.roster.get(window.actor)! : null,
        dayOpen: state.variables.get('dayOpen') ?? null }
      state.frames = []
      // 原询问随玩家窗口一起挂起；介入若自己发问，走介入自己的询问会话，不覆盖原技能。
      state.inquiry = null
      pause(state, rulingWindow(state, sourceSeat, 'intervention', now))
      return { state, windows: [state.choice!.window], events: [{ audience: ['moderator'],
        data: { type: 'rule.effect', kind: 'adjudication-intervention', data: { sourceSeat, roleId: role.id, reason } } }] }
    },
    adjudicate(state, window, ruling, now) {
      const context = window.adjudication
      if (state.halted || !context || state.choice?.window.id !== window.id || state.adjudications.has(window.id) ||
          state.roster.get(context.seat) !== context.roleId) return null
      const rejection = adjudicationIssue(state, window, ruling)
      if (rejection) return rejection
      if (context.hook === 'intervention' && ruling.mode !== 'exception') return { issue: 'mode' }
      state.adjudications.add(window.id)
      state.choice = null
      const skillId = state.skillWindows.get(window.id) ?? window.id
      const ask = ruling.tools.find(tool => tool.op === 'ask')
      if (!ask) {
        // 本次技能裁定完成：仅消费同一技能的答案，不影响其它角色或其它技能。
        state.answerMeta.forEach((meta, index) => {
          if (!meta.consumed && meta.skillId === skillId) meta.consumed = true
        })
      }
      const events: RuleTransition<State>['events'][number][] = [{ audience: ['moderator'],
        data: { type: 'rule.effect', kind: 'adjudication-applied', data: { windowId: window.id,
          sourceSeat: context.seat, roleId: context.roleId, hook: context.hook, ...ruling } } }]
      if (ask) {
        const index = state.answers.length
        state.answers.push({ seat: context.seat, roleId: context.roleId, target: ask.target, question: ask.question, answer: null })
        state.answerMeta.push({ hook: context.hook, day: Number(state.variables.get('dayNumber')), consumed: false,
          candidates: [...ask.candidates], skillId })
        state.inquiry = { window, skillId, answerIndex: index }
        const next: RuleWindow = { id: `mechanism-${++state.nextWindow}`, actor: ask.target, expiresAt: now + 120_000,
          prompt: ask.question, candidates: ask.candidates.map(id => ({ id, label: String(state.definitions.get(id)?.name ?? id) })) }
        state.choice = { window: next, save: '', candidates: new Map(ask.candidates.map(id => [id, id])) }
        events.push({ audience: [ask.target, 'moderator'], data: { type: 'rule.effect', kind: 'ability-question', data: { text: ask.question } } })
        return { state, windows: [next], events }
      }
      const steps: ExecutionStep[] = ruling.tools.map(tool => ({ op: 'grimoire', tool, sourceSeat: context.seat, roleId: context.roleId }))
      if (ruling.tools.length) {
        state.toolDepth++
        steps.push({ op: 'settled', check: !['setup', 'checkWin', 'beforeDeath', 'afterVote', 'nomination'].includes(context.hook) })
      }
      steps.push(...(roles.get(context.roleId)?.adjudication?.playerFollowup?.[context.hook as Hook] ?? []))
      state.frames.push({ steps, at: 0, actor: context.seat })
      return advance(state, now, events)
    },
    resolve(state, resolution, now) {
      const resolutionWindow = resolution.window
      if (resolutionWindow.dayPhase) {
        const pending = state.phaseSkill
        const end = pending ? phaseEnd(state, pending.phase) : null
        if (!pending || end !== null && now >= end) {
          abortPhaseSkill(state, now)
          return advance(state, now, [])
        }
        if (state.choice?.window.id !== resolutionWindow.id) {
          const index = pending.jobs.findIndex(job => job.choice.window.id === resolutionWindow.id)
          if (index < 0) { abortPhaseSkill(state, now); return advance(state, now, []) }
          parkActivePhaseJob(state)
          const job = pending.jobs.splice(index, 1)[0]!
          activatePhaseJob(state, job)
        }
      }
      if (resolution.type === 'guesses' && state.choice?.window.id === resolutionWindow.id &&
          resolutionWindow.input === 'guess') {
        const choice = state.choice
        const seats = choice.guessSeats ?? [...state.roster.keys()]
        const allowedRoles = new Set(choice.guessRoles ?? [...roles.keys()])
        if (resolution.guesses.length > (choice.maxGuesses ?? 0) ||
            resolution.guesses.some(guess => !seats.includes(guess.seat) || !allowedRoles.has(guess.roleId))) {
          throw new Error('规则猜测内容无效')
        }
        const values: Value = resolution.guesses.map(guess => ({ seat: guess.seat, roleId: guess.roleId }))
        state.variables.set(choice.save, values)
        state.choice = null
        return advance(state, now, [])
      }
      if (resolutionWindow.input === 'guess' && state.choice?.window.id === resolutionWindow.id &&
          (resolution.type === 'timeout' || (resolution.type === 'choice' && resolution.candidateId === '跳过'))) {
        // 超时与主动跳过都不算公开声明，不得产生当夜 0 的结果；显式 guesses:[] 才是公开声明零组。
        state.variables.set(state.choice.save, null)
        state.choice = null
        return advance(state, now, [])
      }
      if (resolution.type === 'timeout' && resolutionWindow.timer && state.choice?.window.id === resolutionWindow.id) {
        state.choice = null
        return advance(state, now, [])
      }
      if (state.ballot && resolutionWindow.ballotId === state.ballot.id && resolutionWindow.intent === 'ballot-intent') {
        const seat = resolutionWindow.actor
        const current = typeof seat === 'number' ? state.ballot.intentWindows.get(seat) : undefined
        if (typeof seat !== 'number' || current?.id !== resolutionWindow.id) {
          throw new Error('规则投票意向窗口无效')
        }
        const value = resolution.type === 'choice' ? resolution.candidateId : null
        const events: RuleTransition<State>['events'][number][] = []
        if (value === '赞成' || value === '反对') {
          state.ballot.intents.set(seat, value)
          events.push({ audience: 'public', data: { type: 'rule.effect', kind: 'ballot-intent', data: {
            ballotId: state.ballot.id, seat, target: state.ballot.target, choice: value,
          } } })
        } else if (!state.ballot.intents.has(seat)) {
          // 未提交不等于主动反对，也不覆盖已有有效票。
          if (resolution.type === 'timeout' && resolution.unsubmitted) state.ballot.unsubmitted.add(seat)
        }
        syncBallotWindows(state, state.ballot)
        return { state, windows: currentWindows(state), events }
      }
      const choice = state.choice!
      if (!choice) throw new Error('规则没有待解决窗口')
      if (choice.window.adjudication) {
        const context = choice.window.adjudication
        if (state.inquiry?.window.id === choice.window.id) state.inquiry = null
        state.choice = null
        // 目前没有任何角色能把裁定声明为可空动作：超时/未提交一律 fail-closed，绝不跳过可能的清理或效果。
        state.frames = []
        state.intervention = null
        state.phaseSkill = null
        state.ballot = null
        state.inquiry = null
        state.toolDepth = 0
        state.halted = { reason: 'adjudication-blocked', windowId: choice.window.id,
          seat: context.seat, roleId: context.roleId, hook: context.hook }
        return { state, windows: [], events: [
          { audience: ['moderator'], data: { type: 'rule.effect', kind: 'adjudication-blocked',
            data: { windowId: choice.window.id, seat: context.seat, roleId: context.roleId, hook: context.hook,
              unsubmitted: resolution.type === 'timeout' && Boolean(resolution.unsubmitted) } } },
          // 公开侧只说明对局因裁定阻塞停止，不暴露席位、角色、钩子或窗口等隐藏信息。
          { audience: 'public', data: { type: 'rule.effect', kind: 'game-stopped',
            data: { reason: 'adjudication-blocked' } } },
        ] }
      }
      if (state.inquiry) {
        const inquiry = state.inquiry
        const prior = inquiry.window.adjudication!
        const answer = resolution.type === 'choice' ? choice.candidates.get(resolution.candidateId)! : null
        state.answers[inquiry.answerIndex]!.answer = answer
        state.inquiry = null
        const window = rulingWindow(state, prior.seat, prior.hook, now)
        state.skillWindows.set(window.id, inquiry.skillId)
        pause(state, window)
        return { state, windows: [state.choice!.window], events: [{ audience: [choice.window.actor, 'moderator'],
          data: { type: 'rule.effect', kind: 'ability-answer', data: { target: choice.window.actor, answer } } }] }
      }
      if (choice.window.input === 'speak') {
        if (resolution.type === 'speech') {
          state.variables.set(choice.save, resolution.text)
          state.variables.set(`${choice.save}Status`, 'spoken')
        } else if (resolution.type === 'choice') {
          state.variables.set(choice.save, null)
          state.variables.set(`${choice.save}Status`, 'skipped')
        } else {
          state.variables.set(choice.save, null)
          state.variables.set(`${choice.save}Status`, 'unsubmitted')
        }
        const ballot = state.ballot
        if (ballot && choice.window.intent === 'nomination-response' && choice.window.ballotId === ballot.id) {
          // 自然超时以回应窗口截止为准；主动提交、跳过或未提交报告以处理时刻为准。
          const endedAt = resolution.type === 'timeout' && !resolution.unsubmitted ? choice.window.expiresAt : now
          ballot.samplingStartsAt = endedAt + ballot.thinkMs
        }
        state.choice = null
        return advance(state, now, [])
      }
      const chosen = resolution.type === 'choice' ? choice.candidates.get(resolution.candidateId)! : null
      state.variables.set(choice.save, chosen)
      if (choice.save === 'dayChoice' && choice.window.intent === 'nomination-turn') {
        const actor = choice.window.actor
        if (typeof actor === 'number') {
          const skipped = list(state.variables.get('daySkipped') ?? [])
          const skip = chosen === null || String(chosen) === '跳过提名'
          state.variables.set('daySkipped', skip ? (skipped.includes(actor) ? skipped : [...skipped, actor]) : skipped.filter(seat => seat !== actor))
        }
      }
      state.choice = null
      return advance(state, now, [])
    },
  }
}
