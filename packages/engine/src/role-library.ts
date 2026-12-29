import { createHash } from 'node:crypto'
import type { ScriptDocument, RoleEntry } from '../../script-format/src/index.ts'
import { parseScriptJson } from '../../script-format/src/index.ts'
import { readRoleTiming } from '../../script-format/src/role-timing.ts'
import type { BaseMechanisms, MechanismRules, RoleMechanism, Step } from './mechanism-schema.ts'
import { mechanismScriptDigest, readBaseMechanisms, readMechanismRules } from './mechanism-rules.ts'

export interface LibraryRole {
  definition: Exclude<RoleEntry['source'], string>
  mechanism: RoleMechanism
  version?: string
  scope?: string[]
}
export interface RoleLibrary {
  format: 'role-library/1'
  game: BaseMechanisms
  inputs: string[]
  roles: LibraryRole[]
}

export function roleVersion(definition: LibraryRole['definition']): string {
  return createHash('sha256').update(JSON.stringify(definition)).digest('hex').slice(0, 16)
}

function opensFirstNightChoice(steps: readonly Step[], game: BaseMechanisms, visited = new Set<string>()): boolean {
  for (const step of steps) {
    if (step.op === 'choose') return true
    if (step.op === 'if' && (opensFirstNightChoice(step.yes, game, visited) || opensFirstNightChoice(step.no, game, visited))) return true
    if ((step.op === 'loop' || step.op === 'each') && opensFirstNightChoice(step.steps, game, visited)) return true
    if (step.op === 'call' && !visited.has(step.flow)) {
      visited.add(step.flow)
      const flow = game.flows.find(flow => flow.id === step.flow)
      if (flow && opensFirstNightChoice(flow.steps, game, visited)) return true
    }
  }
  return false
}

function validateRoleTiming({ definition, mechanism }: LibraryRole, game: BaseMechanisms) {
  if (!readRoleTiming(definition.ability).skipGlobalFirstNight) return
  if ((typeof definition.firstNight === 'number' && definition.firstNight > 0) ||
      mechanism.adjudication?.hooks.includes('firstNight') || opensFirstNightChoice(mechanism.steps.firstNight, game)) {
    throw new Error(`角色 ${mechanism.id} 的夜间频率带星号，与首夜顺位、自动行动或裁定冲突`)
  }
}

function roleKey(role: LibraryRole): string {
  return JSON.stringify([role.mechanism.id, roleVersion(role.definition)])
}

export function findLibraryRole(library: RoleLibrary, entry: RoleEntry): LibraryRole | undefined {
  const versions = library.roles.filter(role => role.mechanism.id === entry.id)
  if (entry.kind === 'definition') {
    return versions.find(role => JSON.stringify(role.definition) === JSON.stringify(entry.source))
  }
  const selected = typeof entry.source === 'object' ? entry.source.ruleVersion : undefined
  const matches = selected === undefined ? versions : versions.filter(role =>
    roleVersion(role.definition) === selected || role.definition.ruleVersion === selected)
  if (matches.length > 1) throw new Error(`角色 ${entry.id} 有多个规则版本，需要完整角色定义或明确 ruleVersion`)
  return matches[0]
}

export function libraryScript(library: RoleLibrary): ScriptDocument {
  if (new Set(library.roles.map(role => role.mechanism.id)).size !== library.roles.length) {
    throw new Error('规则库含同角色多个版本，需要按剧本选择，不能直接展开全库')
  }
  const parsed = parseScriptJson(JSON.stringify(library.roles.map(role => role.definition)))
  if (!parsed.ok) throw new Error(`规则库角色定义无效：${JSON.stringify(parsed.issues)}`)
  return parsed.document
}

export function libraryRules(library: RoleLibrary): MechanismRules {
  return readMechanismRules({ format: 'mechanism-rules/1', scriptDigest: mechanismScriptDigest(libraryScript(library)),
    inputs: library.inputs, game: library.game, roles: library.roles.map(role => role.mechanism) })
}

export function rulesForScript(library: RoleLibrary, script: ScriptDocument): MechanismRules {
  const roles = script.roles.map(entry => {
    const saved = findLibraryRole(library, entry)
    if (!saved) throw new Error(`剧本角色 ${entry.id} 缺少规则或定义已变化，需要重新生成`)
    if (saved.scope && script.roles.some(role => !saved.scope!.includes(role.id)) && !saved.mechanism.adjudication) {
      throw new Error(`角色 ${entry.id} 仅复核了原版角色池，混合剧本交互尚未覆盖`)
    }
    return saved.mechanism
  })
  return readMechanismRules({ format: 'mechanism-rules/1', scriptDigest: mechanismScriptDigest(script),
    inputs: library.inputs, game: library.game, roles })
}

export function readRoleLibrary(value: unknown): RoleLibrary {
  if ((value as { format?: unknown } | null)?.format === 'role-library-build-input/1') {
    throw new Error('构建输入不是运行规则库：请先转换为 role-library/1')
  }
  const library = value as RoleLibrary
  if (library?.format !== 'role-library/1' || !Array.isArray(library.roles) || !library.roles.length ||
      !Array.isArray(library.inputs) || library.roles.some(role => !role?.definition || !role.mechanism ||
        (role.definition as { id?: unknown }).id !== role.mechanism.id ||
        (role.scope !== undefined && (!Array.isArray(role.scope) || !role.scope.length ||
          role.scope.some(id => typeof id !== 'string' || !id.trim()))))) {
    throw new Error('规则库需要格式标记、来源和对应的角色定义与机制')
  }
  readBaseMechanisms(library.game)
  const keys = new Set<string>()
  for (const role of library.roles) {
    const parsed = parseScriptJson(JSON.stringify([role.definition]))
    if (!parsed.ok || parsed.document.roles[0]?.kind !== 'definition') throw new Error(`角色 ${role.mechanism.id} 缺少完整 JSON 定义`)
    const version = roleVersion(role.definition)
    if (role.version !== undefined && role.version !== version) throw new Error(`角色 ${role.mechanism.id} 的规则版本摘要不匹配`)
    const key = roleKey(role)
    if (keys.has(key)) throw new Error(`角色 ${role.mechanism.id} 的同一规则版本重复`)
    keys.add(key)
    readMechanismRules({ format: 'mechanism-rules/1', scriptDigest: mechanismScriptDigest(parsed.document),
      inputs: library.inputs, game: library.game, roles: [role.mechanism] })
    validateRoleTiming(role, library.game)
  }
  return library
}

export function mergeRoleLibrary(prior: RoleLibrary | null, script: ScriptDocument, rules: MechanismRules,
  replace = false): RoleLibrary {
  if (mechanismScriptDigest(script) !== rules.scriptDigest) throw new Error('规则与输入角色定义的摘要不一致')
  if (prior && JSON.stringify(prior.game) !== JSON.stringify(rules.game)) {
    throw new Error('追加角色需要使用相同版本的基础流程')
  }
  const roles = new Map(prior?.roles.map(role => [roleKey(role), role]) ?? [])
  for (const mechanism of rules.roles) {
    const definition = script.roles.find(role => role.id === mechanism.id)?.source
    if (!definition || typeof definition === 'string') throw new Error(`角色 ${mechanism.id} 缺少完整 JSON 定义`)
    const version = roleVersion(definition)
    const role: LibraryRole = { definition, mechanism, version }
    const key = roleKey(role)
    if (roles.has(key) && !replace) throw new Error(`角色 ${mechanism.id} 的版本 ${version} 已在规则库中；更新时显式使用 --replace`)
    roles.set(key, role)
  }
  return readRoleLibrary({ format: 'role-library/1', game: rules.game,
    inputs: [...new Set([...(prior?.inputs ?? []), ...rules.inputs])], roles: [...roles.values()] })
}

export function libraryVersion(library: RoleLibrary): string {
  return createHash('sha256').update(JSON.stringify(library)).digest('hex').slice(0, 16)
}
