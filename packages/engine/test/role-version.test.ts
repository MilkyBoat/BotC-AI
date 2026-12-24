import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { parseScriptJson } from '../../script-format/src/index.ts'
import type { ScriptDocument } from '../../script-format/src/index.ts'
import { mechanismScriptDigest } from '../src/mechanism-rules.ts'
import type { MechanismRules, RoleMechanism } from '../src/mechanism-schema.ts'
import { findLibraryRole, libraryRules, libraryScript, mergeRoleLibrary, readRoleLibrary, roleVersion, rulesForScript } from '../src/role-library.ts'
import type { LibraryRole } from '../src/role-library.ts'

const oldDefinition: LibraryRole['definition'] = { id: 'balloonist', name: '气球驾驶员', team: 'townsfolk',
  ability: '每个夜晚，你会得知一名不同角色类型的玩家，直到你得知所有角色类型。[+1外来者]',
  firstNight: 50, otherNight: 90, ruleVersion: '旧版' }
const newDefinition: LibraryRole['definition'] = { ...oldDefinition,
  ability: '每个夜晚，你会得知一名与上个夜晚得知的玩家角色类型不同的玩家。[+0~1外来者]', ruleVersion: '新版' }
const game: MechanismRules['game'] = { version: 'fixture/1', contract: '版本回归', flows: [{ id: 'start', steps: [] }] }
const steps: RoleMechanism['steps'] = { setup: [], firstNight: [], night: [], day: [], death: [], dawn: [],
  dayEnd: [], beforeDeath: [], afterDeath: [], nomination: [], afterVote: [], checkWin: [] }

function script(definition: LibraryRole['definition'], version: string): ScriptDocument {
  const parsed = parseScriptJson(JSON.stringify([{ id: '_meta', name: '瓦釜雷鸣', version }, definition]))
  assert(parsed.ok)
  return parsed.document
}
function rules(document: ScriptDocument, source: string): MechanismRules {
  return { format: 'mechanism-rules/1', scriptDigest: mechanismScriptDigest(document), inputs: [source], game,
    roles: [{ id: 'balloonist', sources: [source], assumptions: [source], gaps: [], steps }] }
}
function bothVersions() {
  const oldScript = script(oldDefinition, '旧剧本')
  const newScript = script(newDefinition, 'v11.1.1')
  const oldRules = rules(oldScript, 'script:旧版.json')
  const newRules = rules(newScript, 'script:新版.json')
  const oldLibrary = mergeRoleLibrary(null, oldScript, oldRules)
  const library = mergeRoleLibrary(oldLibrary, newScript, newRules)
  return { oldScript, newScript, oldRules, newRules, oldLibrary, library }
}

test('同 ID 气球驾驶员新旧技能并存，由各版剧本完整定义选择', () => {
  const { library, oldScript, newScript, oldRules, newRules } = bothVersions()
  assert.equal(library.roles.length, 2)
  assert.notEqual(roleVersion(oldDefinition), roleVersion(newDefinition))
  assert.deepEqual(library.roles.map(role => role.version), [roleVersion(oldDefinition), roleVersion(newDefinition)])
  assert.deepEqual(library.roles.map(role => role.definition.ruleVersion), ['旧版', '新版'])
  const selectedOld = rulesForScript(library, oldScript)
  const selectedNew = rulesForScript(library, newScript)
  assert.deepEqual(selectedOld.roles, oldRules.roles)
  assert.deepEqual(selectedNew.roles, newRules.roles)
  assert.equal(selectedOld.scriptDigest, mechanismScriptDigest(oldScript))
  assert.equal(selectedNew.scriptDigest, mechanismScriptDigest(newScript))
  assert.equal(selectedNew.roles[0]!.id, 'balloonist')
})

test('同一技能版本需要显式替换，替换新版不删除旧版', () => {
  const { library, newScript, newRules, oldRules } = bothVersions()
  assert.throws(() => mergeRoleLibrary(library, newScript, newRules), /已在规则库/)
  const replacement = { ...newRules, roles: [{ ...newRules.roles[0]!, assumptions: ['重新复核新版'] }] }
  const merged = mergeRoleLibrary(library, newScript, replacement, true)
  assert.equal(merged.roles.length, 2)
  assert.deepEqual(merged.roles[0]!.mechanism, oldRules.roles[0])
  assert.deepEqual(merged.roles[1]!.mechanism.assumptions, ['重新复核新版'])
  assert.equal(merged.roles[1]!.version, roleVersion(newDefinition))
})

test('仅 ID 的多版本引用拒绝猜测，明确摘要或标签可选版', () => {
  const { library, oldLibrary } = bothVersions()
  const parse = (entry: unknown) => {
    const parsed = parseScriptJson(JSON.stringify([entry]))
    assert(parsed.ok)
    return parsed.document.roles[0]!
  }
  assert.throws(() => findLibraryRole(library, parse('balloonist')), /多个规则版本/)
  assert.throws(() => rulesForScript(library, { metadata: null, roles: [parse('balloonist')], source: ['balloonist'] }), /多个规则版本/)
  assert.equal(findLibraryRole(oldLibrary, parse('balloonist'))?.version, roleVersion(oldDefinition))
  assert.equal(findLibraryRole(library, parse({ id: 'balloonist', ruleVersion: '新版' }))?.version, roleVersion(newDefinition))
  assert.equal(findLibraryRole(library, parse({ id: 'balloonist', ruleVersion: roleVersion(oldDefinition) }))?.version,
    roleVersion(oldDefinition))
  assert.equal(findLibraryRole(library, parse({ id: 'balloonist', ruleVersion: '不存在的版本' })), undefined)
  const conflictingLabels = { ...library, roles: library.roles.map(role => ({ ...role,
    definition: { ...role.definition, ruleVersion: '同标签' } })) }
  assert.throws(() => findLibraryRole(conflictingLabels, parse({ id: 'balloonist', ruleVersion: '同标签' })), /多个规则版本/)
})

test('完整原文不匹配时不选最新版，scope 仍限制自动规则跨本使用', () => {
  const { library, newScript } = bothVersions()
  const different = script({ ...newDefinition, ability: '另一版技能原文' }, '待确认')
  assert.throws(() => rulesForScript(library, different), /定义已变化/)
  const otherDefinition = { id: 'other', name: '另一角色', team: 'townsfolk', ability: '测试' }
  const parsed = parseScriptJson(JSON.stringify([...newScript.source, otherDefinition]))
  assert(parsed.ok)
  const scoped = { ...library, roles: library.roles.map(role => ({ ...role, scope: ['balloonist'] })) }
  assert.throws(() => rulesForScript(scoped, parsed.document), /混合剧本交互/)
})

test('读取多版本库校验每项定义、摘要、来源与同版本重复', () => {
  const { library } = bothVersions()
  assert.equal(readRoleLibrary(library), library)
  assert.throws(() => readRoleLibrary({ ...library, roles: [{ ...library.roles[0]!, version: '0000000000000000' }] }), /版本摘要不匹配/)
  assert.throws(() => readRoleLibrary({ ...library, roles: [library.roles[0]!, library.roles[0]!] }), /同一规则版本重复/)
  assert.throws(() => readRoleLibrary({ ...library, inputs: [] }), /来源/)
  assert.throws(() => readRoleLibrary({ ...library, roles: [{ ...library.roles[0]!,
    mechanism: { ...library.roles[0]!.mechanism, sources: ['没有提供的来源'] } }] }), /来源/)
  assert.throws(() => readRoleLibrary({ ...library, roles: [{ ...library.roles[0]!, definition: { id: 'balloonist' } }] }), /完整 JSON 定义/)
})

test('旧库没有显式版本仍可读取并选择，不能扁平化多版本全库', async () => {
  const { library, oldLibrary, oldScript } = bothVersions()
  const legacy = { ...oldLibrary, roles: oldLibrary.roles.map(({ version: _version, ...role }) => role) }
  assert.equal(readRoleLibrary(legacy), legacy)
  assert.deepEqual(rulesForScript(legacy, oldScript).roles, oldLibrary.roles.map(role => role.mechanism))
  assert.deepEqual(libraryScript(legacy).roles.map(role => role.source), [oldDefinition])
  assert.equal(libraryRules(legacy).roles.length, 1)
  assert.throws(() => libraryScript(library), /按剧本选择/)
  assert.throws(() => libraryRules(library), /按剧本选择/)
  const official = readRoleLibrary(JSON.parse(await readFile(new URL('../../../data/rule/roles.json', import.meta.url), 'utf8')))
  assert.equal(official.roles.length, 87)
  assert.equal(libraryRules(official).roles.length, 87)
})
