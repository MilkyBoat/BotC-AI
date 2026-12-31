import { isRuleId } from '../../contracts/src/rules.ts'
import type { AdjudicationRejection } from '../../contracts/src/index.ts'
import type { Json, RuleAudience, RuleDayPhase, RuleEffectEvent, RuleRuling, RuleWindow } from '../../contracts/src/rules.ts'
import type { ScriptDocument } from '../../script-format/src/index.ts'

export interface RuleBinding {
  moduleId: string
  version: string
}

export interface RuleSetup {
  script: ScriptDocument
  seats: readonly number[]
  /** 大厅席位控制者；影响仅限公开计时（真人 120 秒 / AI 30 秒）与 AI 投票窗口发放时机。 */
  controllers?: Readonly<Record<number, 'human' | 'ai'>>
}

export interface ModuleCoverageIssue {
  code: 'ROLE_UNVERIFIED' | 'INTERACTION_UNVERIFIED' | 'SEATS_UNSUPPORTED' | 'SCRIPT_UNSUPPORTED'
  roleIds: readonly string[]
  message: string
}

export interface RuleCoverageIssue {
  code: ModuleCoverageIssue['code'] | 'MODULE_REQUIRED' | 'MODULE_UNAVAILABLE' | 'MODULE_ASSESSMENT_FAILED'
    | 'MODULE_IMPORT_FAILED' | 'MODULE_CONTRACT_INVALID' | 'ROLE_UNBOUND'
  roleIds: readonly string[]
  message: string
}

export interface RuleCoverageReport {
  binding: RuleBinding | null
  automatic: boolean
  playable?: boolean
  execution?: 'automatic' | 'adjudicated'
  issues: readonly RuleCoverageIssue[]
}

export interface RuleTransition<State> {
  state: State
  windows: readonly RuleWindow[]
  events: readonly { audience: RuleAudience; data: RuleEffectEvent }[]
}

export type RuleResolution =
  | { type: 'choice'; window: RuleWindow; candidateId: string }
  | { type: 'speech'; window: RuleWindow; text: string }
  | { type: 'guesses'; window: RuleWindow; guesses: readonly { seat: number; roleId: string }[] }
  | { type: 'timeout'; window: RuleWindow; unsubmitted?: true }

/** Trusted server-side rules for one module version. Methods must be deterministic over their inputs. */
export interface RuleModule<State> {
  execution?: 'adjudicated'
  binding: RuleBinding
  roleIds: readonly string[]
  assess(setup: RuleSetup): { outcome: 'covered' } | { outcome: 'incomplete'; issues: readonly ModuleCoverageIssue[] }
  initialize(setup: RuleSetup, now: number): RuleTransition<State>
  resolve(state: State, resolution: RuleResolution, now: number): RuleTransition<State>
  adjudicate?(state: State, window: RuleWindow, ruling: RuleRuling, now: number): RuleTransition<State> | AdjudicationRejection | null
  intervene?(state: State, window: RuleWindow, sourceSeat: number, reason: string, now: number): RuleTransition<State> | null
  grimoire?(state: State): Json
  /** 仅投影引擎已结算的公开日程摘录，不让房间重复判定。 */
  /** 引擎结算的当天公开摘要；dayOpen=false 表示当天已实际处决或引擎已关闭白天，不再有白天操作。 */
  daySummary?(state: State): {
    publicAlive: number[]; nominators: number[]; pendingExecution: number | null
    dayOpen?: boolean; executedPlayer?: number | null
  }
  /** 房间在自由讨论结束、真正开放提名时重算当天引擎计时，返回新的提名截止。 */
  reanchorDay?(state: State, now: number): number | null
  /** 房间进入开日私聊、公聊或提名时调用；引擎只在该阶段开启对应白天主动技能。 */
  beginDayPhase?(state: State, phase: RuleDayPhase, now: number): RuleTransition<State> | null
}

export interface RuleMatchConfig<State> extends RuleSetup {
  /** Chosen configuration. The server supplies the registered module for this exact binding. */
  binding: RuleBinding | null
  module: RuleModule<State> | null
}

function validRuleSeat(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0
}

function parseModuleAssessment(value: unknown): ReturnType<RuleModule<unknown>['assess']> | null {
  if (typeof value !== 'object' || value === null || !('outcome' in value)) return null
  if (value.outcome === 'covered' && !('issues' in value)) return { outcome: 'covered' }
  if (value.outcome !== 'incomplete' || !('issues' in value) || !Array.isArray(value.issues)) return null

  const issues: ModuleCoverageIssue[] = []
  for (const entry of value.issues as unknown[]) {
    if (typeof entry !== 'object' || entry === null) return null
    const { code, roleIds, message } = entry as Partial<ModuleCoverageIssue>
    if (code !== 'ROLE_UNVERIFIED' && code !== 'INTERACTION_UNVERIFIED' &&
        code !== 'SEATS_UNSUPPORTED' && code !== 'SCRIPT_UNSUPPORTED') return null
    if (!Array.isArray(roleIds) || typeof message !== 'string' || !message.trim()) return null
    const ids = [...roleIds]
    if (!ids.every(isRuleId)) return null
    issues.push({ code, roleIds: ids, message })
  }
  return { outcome: 'incomplete', issues }
}

export function assessRuleCoverage<State>(config: RuleMatchConfig<State>): RuleCoverageReport {
  const { script, seats, binding, module } = config
  const issues: RuleCoverageIssue[] = []
  const uniqueSeats = [...new Set(seats)]
  const validSeats = seats.length > 0 && uniqueSeats.length === seats.length && uniqueSeats.every(validRuleSeat)
  if (!validSeats) issues.push({ code: 'SEATS_UNSUPPORTED', roleIds: [], message: '需要至少一个不重复的有效席位' })
  const matchingModule = binding && isRuleId(binding.moduleId) && isRuleId(binding.version) &&
    module?.binding.moduleId === binding.moduleId && module.binding.version === binding.version ? module : null
  if (!binding) {
    issues.push({ code: 'MODULE_REQUIRED', roleIds: [], message: '未选择规则模块及版本' })
  } else if (!matchingModule) {
    issues.push({ code: 'MODULE_UNAVAILABLE', roleIds: [], message: '未加载指定 ID 和版本的规则模块' })
  }

  const supported = new Set(matchingModule?.roleIds ?? [])
  for (const { id } of script.roles) {
    if (!supported.has(id)) {
      issues.push({
        code: 'ROLE_UNBOUND',
        roleIds: [id],
        message: matchingModule ? '该版本的规则模块未声明此角色' : '没有可用于绑定此角色的规则模块',
      })
    }
  }

  if (matchingModule && validSeats) {
    try {
      const assessment = parseModuleAssessment(matchingModule.assess(structuredClone({ script, seats })))
      if (!assessment) {
        issues.push({ code: 'MODULE_ASSESSMENT_FAILED', roleIds: [], message: '规则模块返回的整局覆盖结果格式无效' })
      } else if (assessment.outcome === 'covered' && issues.length === 0) {
        return matchingModule.execution === 'adjudicated'
          ? { binding: { ...matchingModule.binding }, automatic: false, playable: true, execution: 'adjudicated', issues }
          : { binding: { ...matchingModule.binding }, automatic: true, issues }
      } else if (assessment.outcome === 'incomplete') {
        issues.push(...assessment.issues)
      }
    } catch {
      issues.push({ code: 'MODULE_ASSESSMENT_FAILED', roleIds: [], message: '无法完成规则模块的整局覆盖校验' })
    }
  }
  if (!issues.some(issue => issue.code === 'INTERACTION_UNVERIFIED')) {
    issues.push({
      code: 'INTERACTION_UNVERIFIED',
      roleIds: script.roles.map(role => role.id),
      message: '此剧本和席位配置缺少整局规则与角色交互覆盖确认',
    })
  }
  return { binding: binding && { ...binding }, automatic: false, issues }
}
