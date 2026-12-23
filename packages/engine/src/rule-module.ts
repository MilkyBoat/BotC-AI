import { isRuleId } from '../../contracts/src/rules.ts'
import type { RuleAudience, RuleEffectEvent, RuleWindow } from '../../contracts/src/rules.ts'
import type { ScriptDocument } from '../../script-format/src/index.ts'

export interface RuleBinding {
  moduleId: string
  version: string
}

export interface RuleSetup {
  script: ScriptDocument
  seats: readonly number[]
}

export interface ModuleCoverageIssue {
  code: 'ROLE_UNVERIFIED' | 'INTERACTION_UNVERIFIED' | 'SEATS_UNSUPPORTED' | 'SCRIPT_UNSUPPORTED'
  roleIds: readonly string[]
  message: string
}

export interface RuleCoverageIssue {
  code: ModuleCoverageIssue['code'] | 'MODULE_REQUIRED' | 'MODULE_UNAVAILABLE' | 'MODULE_ASSESSMENT_FAILED' | 'ROLE_UNBOUND'
  roleIds: readonly string[]
  message: string
}

export interface RuleCoverageReport {
  binding: RuleBinding | null
  automatic: boolean
  issues: readonly RuleCoverageIssue[]
}

export interface RuleTransition<State> {
  state: State
  windows: readonly RuleWindow[]
  events: readonly { audience: RuleAudience; data: RuleEffectEvent }[]
}

export type RuleResolution =
  | { type: 'choice'; window: RuleWindow; candidateId: string }
  | { type: 'timeout'; window: RuleWindow }

/** Trusted server-side rules for one module version. Methods must be deterministic over their inputs. */
export interface RuleModule<State> {
  binding: RuleBinding
  roleIds: readonly string[]
  assess(setup: RuleSetup): { outcome: 'covered' } | { outcome: 'incomplete'; issues: readonly ModuleCoverageIssue[] }
  initialize(setup: RuleSetup, now: number): RuleTransition<State>
  resolve(state: State, resolution: RuleResolution, now: number): RuleTransition<State>
}

export interface RuleMatchConfig<State> extends RuleSetup {
  /** Chosen configuration. The server supplies the registered module for this exact binding. */
  binding: RuleBinding | null
  module: RuleModule<State> | null
}

function validRuleSeat(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0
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
      const assessment = matchingModule.assess(structuredClone({ script, seats }))
      if (assessment.outcome === 'covered' && issues.length === 0) {
        return { binding: { ...matchingModule.binding }, automatic: true, issues }
      }
      if (assessment.outcome === 'incomplete') issues.push(...structuredClone(assessment.issues))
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
