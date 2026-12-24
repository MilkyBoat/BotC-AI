import { createHash } from 'node:crypto'
import { isRuleId } from '../../contracts/src/rules.ts'
import type { RuleWindow } from '../../contracts/src/rules.ts'
import type { ScriptDocument } from '../../script-format/src/index.ts'
import type { ModuleCoverageIssue, RuleBinding, RuleModule } from './rule-module.ts'

interface Candidate {
  roleId: string
  sources: string[]
  trigger: string | null
  conditions: string[]
  target: string | null
  effects: string[]
  audience: string | null
}

interface Choice {
  roleId: string
  seat: number
  timeoutMs: number
  options: { id: string; label: string; message: string }[]
}

interface Extraction {
  candidates: Candidate[]
  gaps: { roleId: string; message: string }[]
  privateOpeningChoice: Choice | null
}

interface RuleDraft extends Extraction {
  schemaVersion: 1
  binding: RuleBinding
  scriptDigest: string
  inputs: string[]
  reviewedSeats: number[] | null
}

const string = { type: 'string' }
const optionalText = { type: ['string', 'null'] }
const integer = { type: 'integer' }
const array = (items: object) => ({ type: 'array', items })
const object = (properties: Record<string, object>) => ({
  type: 'object', properties, required: Object.keys(properties), additionalProperties: false,
})

export function extractionSchema(script: ScriptDocument, inputs: string[]) {
  const roleId = { type: 'string', enum: script.roles.map(role => role.id) }
  const sources = { type: 'string', enum: inputs }
  const role = object({
    candidate: { anyOf: [object({
      sources: array(sources), trigger: optionalText, conditions: array(string),
      target: optionalText, effects: array(string), audience: optionalText,
    }), { type: 'null' }] },
    gaps: array(string),
  })
  return object({
    roles: object(Object.fromEntries(roleId.enum.map(id => [id, role]))),
    privateOpeningChoice: { anyOf: [object({
      roleId, seat: integer, timeoutMs: integer,
      options: array(object({ id: string, label: string, message: string })),
    }), { type: 'null' }] },
  })
}

function text(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

function texts(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(text)
}

function optional(value: unknown): boolean {
  return value === null || text(value)
}

function positiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

function validChoice(choice: Choice | null): boolean {
  return choice === null || (choice != null && isRuleId(choice.roleId) && positiveInteger(choice.seat) &&
    positiveInteger(choice.timeoutMs) && choice.timeoutMs <= 86_400_000 && Array.isArray(choice.options) &&
    choice.options.length > 0 && choice.options.every(option => option && isRuleId(option.id) &&
      text(option.label) && text(option.message)) && new Set(choice.options.map(option => option.id)).size === choice.options.length)
}

function extraction(value: unknown): Extraction {
  const data = value as Partial<Extraction> | null
  if (!data || !Array.isArray(data.candidates) || !data.candidates.every(item =>
    item && isRuleId(item.roleId) && texts(item.sources) && optional(item.trigger) && texts(item.conditions) &&
    optional(item.target) && texts(item.effects) && optional(item.audience)) ||
    !Array.isArray(data.gaps) || !data.gaps.every(item => item && isRuleId(item.roleId) && text(item.message)) ||
    data.privateOpeningChoice === undefined || !validChoice(data.privateOpeningChoice)) {
    throw new Error('规则候选结构无效')
  }
  return { candidates: data.candidates, gaps: [...data.gaps], privateOpeningChoice: data.privateOpeningChoice }
}

function digest(script: ScriptDocument): string {
  return createHash('sha256').update(JSON.stringify(script.source)).digest('hex')
}

function draftVersion(scriptDigest: string, data: Extraction): string {
  return createHash('sha256').update(scriptDigest).update(JSON.stringify(data)).digest('hex').slice(0, 16)
}

export function makeRuleDraft(value: unknown, script: ScriptDocument, inputs: string[]): RuleDraft {
  const result = extraction(value)
  const roleIds = new Set(script.roles.map(role => role.id))
  const extracted = new Set<string>()
  for (const { roleId, sources } of result.candidates) {
    if (!roleIds.has(roleId)) throw new Error(`候选角色 ID 不在剧本中：${roleId}`)
    if (extracted.has(roleId)) throw new Error(`角色候选重复：${roleId}`)
    const unknownSources = sources.filter(source => !inputs.includes(source))
    if (unknownSources.length) {
      throw new Error(`角色 ${roleId} 引用了本次未提供的来源：${JSON.stringify(unknownSources)}`)
    }
    extracted.add(roleId)
  }
  if (result.gaps.some(gap => !roleIds.has(gap.roleId)) ||
      (result.privateOpeningChoice && !extracted.has(result.privateOpeningChoice.roleId))) {
    throw new Error('缺项或行动引用了本次未提供的角色')
  }
  const reported = new Set(result.gaps.map(gap => gap.roleId))
  for (const roleId of roleIds) {
    if (!extracted.has(roleId) && !reported.has(roleId)) result.gaps.push({ roleId, message: '模型未提取此角色的规则' })
  }
  const scriptDigest = digest(script)
  return {
    schemaVersion: 1,
    // Hash the generated content as well as the script so successive extractions bind to distinct versions.
    binding: { moduleId: 'local.rule-draft', version: draftVersion(scriptDigest, result) },
    scriptDigest, inputs, reviewedSeats: null, ...result,
  }
}

export function makeRuleDraftFromRoleExtraction(value: unknown, script: ScriptDocument, inputs: string[]): RuleDraft {
  const data = value as {
    roles?: Record<string, { candidate: Omit<Candidate, 'roleId'> | null; gaps: string[] }>
    privateOpeningChoice?: unknown
  } | null
  if (!data?.roles || Object.keys(data.roles).length !== script.roles.length) {
    throw new Error('模型返回的角色清单与剧本不符')
  }
  const candidates: Candidate[] = []
  const gaps: Extraction['gaps'] = []
  for (const { id } of script.roles) {
    const entry = data.roles[id]
    if (!Object.hasOwn(data.roles, id) || !entry || entry.candidate === undefined || !texts(entry.gaps)) {
      throw new Error(`角色 ${id} 的候选或缺项结构无效`)
    }
    if (entry.candidate !== null) candidates.push({ ...entry.candidate, roleId: id })
    gaps.push(...entry.gaps.map(message => ({ roleId: id, message })))
  }
  return makeRuleDraft({ candidates, gaps, privateOpeningChoice: data.privateOpeningChoice }, script, inputs)
}

export function readRuleDraft(value: unknown, script?: ScriptDocument): RuleDraft {
  const data = structuredClone(value) as RuleDraft | null
  if (!data || data.schemaVersion !== 1 || !isRuleId(data.binding?.moduleId) || !isRuleId(data.binding?.version) ||
      typeof data.scriptDigest !== 'string' || !/^[a-f0-9]{64}$/.test(data.scriptDigest) ||
      (data.reviewedSeats !== null && (!Array.isArray(data.reviewedSeats) || !data.reviewedSeats.every(positiveInteger)))) {
    throw new Error('规则文件的版本或复核字段无效')
  }
  const rule = extraction(data)
  if (data.binding.version !== draftVersion(data.scriptDigest, rule)) throw new Error('规则草稿内容与绑定版本不匹配')
  if (script && digest(script) !== data.scriptDigest) throw new Error('规则草稿与原剧本内容不匹配')
  return { ...data, ...rule }
}

/** Trusted tooling adapts one fixed action. Candidates are data and never executed as code. */
export function ruleModuleFromDraft(value: unknown): RuleModule<null> {
  const data = readRuleDraft(value)
  const { gaps, privateOpeningChoice: choice } = data
  const roleIds = choice ? [choice.roleId] : []
  const binding = { ...data.binding }
  return {
    binding, roleIds,
    assess({ script, seats }) {
      const ids = script.roles.map(role => role.id)
      const issues: ModuleCoverageIssue[] = []
      if (digest(script) !== data.scriptDigest) {
        issues.push({ code: 'SCRIPT_UNSUPPORTED', roleIds: ids, message: '规则文件与原剧本内容不匹配' })
      }
      for (const { roleId, message } of gaps) issues.push({ code: 'ROLE_UNVERIFIED', roleIds: [roleId], message })
      if (!choice || ids.length !== 1 || ids[0] !== choice.roleId) {
        issues.push({ code: 'INTERACTION_UNVERIFIED', roleIds: ids, message: '仅支持单规则的开场私有选择，其他交互待实现和复核' })
      }
      if (data.reviewedSeats === null || JSON.stringify(seats) !== JSON.stringify(data.reviewedSeats) ||
          (choice && !seats.includes(choice.seat))) {
        issues.push({ code: 'SEATS_UNSUPPORTED', roleIds: [], message: '当前席位未按规则文件中的开场选择复核' })
      }
      return issues.length ? { outcome: 'incomplete', issues } : { outcome: 'covered' }
    },
    initialize(_setup, now) {
      const windows: RuleWindow[] = choice ? [{
        id: 'opening-choice', actor: choice.seat, expiresAt: now + choice.timeoutMs,
        candidates: choice.options.map(({ id, label }) => ({ id, label })),
      }] : []
      return { state: null, windows, events: [] }
    },
    resolve(_state, resolution) {
      const option = choice && resolution.type === 'choice' && choice.options.find(({ id }) => id === resolution.candidateId)
      const events = option && choice ? [{
        audience: [choice.seat],
        data: { type: 'rule.effect' as const, kind: 'private-opening-choice', data: { message: option.message } },
      }] : []
      return { state: null, windows: [], events }
    },
  }
}
