import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { test } from 'node:test'
import type { TestContext } from 'node:test'
import { fileURLToPath } from 'node:url'
import { parseScriptJson } from '../../../../packages/script-format/src/index.ts'
import { readRoleTiming } from '../../../../packages/script-format/src/role-timing.ts'
import { mechanismScriptDigest } from '../../../../packages/engine/src/mechanism-rules.ts'
import type { BaseMechanisms, RoleMechanism } from '../../../../packages/engine/src/mechanism-schema.ts'
import { readRoleLibrary, roleVersion } from '../../../../packages/engine/src/role-library.ts'
import type { LibraryRole } from '../../../../packages/engine/src/role-library.ts'
import { roleTextFiles } from '../scripts/compile-library.ts'

const root = fileURLToPath(new URL('../../../../', import.meta.url))
const cli = fileURLToPath(new URL('../scripts/compile-library.ts', import.meta.url))
const alpha: LibraryRole['definition'] = { id: 'alpha', name: '测试角色甲', team: 'townsfolk', ability: '测试定义：首夜得知一个数字。' }
const zeta: LibraryRole['definition'] = { id: 'zeta', name: '测试角色乙', team: 'outsider', ability: '测试定义：白天可以公开声明。' }
const game: BaseMechanisms = { version: 'fixture/1', contract: '仅用于 skill 测试。', flows: [{ id: 'start', steps: [] }] }

function fixture(t: TestContext) {
  const directory = mkdtempSync(join(root, '.skill-library-test-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const library = join(directory, 'library.json')
  const mechanisms = join(directory, 'mechanisms.json')
  writeFileSync(mechanisms, JSON.stringify(game))
  function json(name: string, value: unknown) {
    const path = join(directory, name)
    writeFileSync(path, JSON.stringify(value))
    return path
  }
  function run(args: string[], env?: NodeJS.ProcessEnv, output = library) {
    const result = spawnSync(process.execPath, [cli, ...args, '--library', output, '--mechanisms', mechanisms], {
      cwd: directory, encoding: 'utf8', ...(env ? { env } : {}),
    })
    assert.ifError(result.error)
    return result
  }
  function importResult(script: string, roles: RoleMechanism[], options: string[] = []) {
    return run([script, '--result', json('result.json', { roles }), ...options])
  }
  return { directory, library, mechanisms, json, run, importResult }
}

function source(script: string) {
  const parsed = parseScriptJson(readFileSync(script, 'utf8'))
  assert(parsed.ok)
  return `script:${basename(script)}:${mechanismScriptDigest(parsed.document).slice(0, 16)}`
}

function mechanism(id: string, sources: string[], assumptions: string[] = []): RoleMechanism {
  const steps: RoleMechanism['steps'] = { setup: [], firstNight: [], night: [], day: [], death: [], dawn: [],
    dayEnd: [], beforeDeath: [], afterDeath: [], nomination: [], afterVote: [], checkWin: [] }
  return { id, steps, sources, assumptions, gaps: [] }
}

function success(result: ReturnType<typeof spawnSync>) {
  assert.equal(result.status, 0, String(result.stderr))
}

function libraryAt(path: string) {
  return readRoleLibrary(JSON.parse(readFileSync(path, 'utf8')))
}

test('资料目录只筛选精确中文名或 ID 的 Markdown，单文件不筛选', async t => {
  const f = fixture(t)
  const notes = join(f.directory, '角色 说明')
  mkdirSync(notes)
  mkdirSync(join(notes, 'nested'))
  for (const name of ['alpha.md', 'zeta.MD', '测试角色甲.md', '测试角色甲补充.md', '剧本名称.md', 'alpha.txt']) {
    writeFileSync(join(notes, name), name)
  }
  writeFileSync(join(notes, 'nested', 'alpha.md'), '不递归读取')
  const names = new Set(['alpha', 'zeta', '测试角色甲'])
  assert.deepEqual(await roleTextFiles(notes, names), ['alpha.md', 'zeta.MD', '测试角色甲.md'].map(name => join(notes, name)))
  const single = join(f.directory, '整份资料.txt')
  writeFileSync(single, '独立文件不按文件名过滤')
  assert.deepEqual(await roleTextFiles(single, new Set()), [single])
})

test('prepare 在无 PATH 且存在模型环境变量时仍只生成本地请求', t => {
  const f = fixture(t)
  const metadata = { id: '_meta', name: '测试剧本', version: '测试 v2', globalRules: ['仅测试全局规则'],
    jinxes: [{ id: 'alpha', other: 'zeta', reason: '测试相克' }], firstNight: ['alpha'], otherNight: ['zeta'] }
  const script = f.json('测试剧本.json', [metadata, alpha, zeta])
  const notes = join(f.directory, '说明')
  mkdirSync(notes)
  writeFileSync(join(notes, '测试角色甲.md'), '角色甲资料')
  writeFileSync(join(notes, 'zeta.md'), '未选中角色的资料')
  const single = join(f.directory, '补充.txt')
  writeFileSync(single, '独立说明')
  const request = join(f.directory, 'request.json')
  const result = f.run([script, '--text', notes, '--text', single, '--lineup', '测试角色甲', '--prepare', request], {
    PATH: '', HOME: f.directory, OPENAI_API_KEY: 'fixture-not-a-key', OPENAI_BASE_URL: 'invalid://fixture',
    BOTC_MODEL_PROVIDER: 'codex', CODEX_HOME: join(f.directory, '不存在的订阅配置'),
  })
  success(result)
  assert.equal(JSON.parse(result.stdout).provider, 'current-session')
  assert(!existsSync(f.library))
  const prepared = JSON.parse(readFileSync(request, 'utf8'))
  assert.equal(prepared.format, 'role-generation-request/1')
  assert.deepEqual(prepared.context.script.entries, [alpha])
  assert.deepEqual(prepared.context.referenceRoles, [alpha, zeta])
  assert.deepEqual(prepared.context.versions, [{ id: 'alpha', version: roleVersion(alpha), timing: readRoleTiming(alpha.ability) }])
  assert.deepEqual(prepared.context.scripts, [{ source: source(script), path: script, metadata,
    scriptDigest: mechanismScriptDigest(parseDocument(script)) }])
  const textSources = ['角色甲资料', '独立说明'].map((text, index) => ({
    source: `text:${index === 0 ? '测试角色甲.md' : '补充.txt'}:${createHash('sha256').update(text).digest('hex').slice(0, 16)}`, text,
  }))
  assert.deepEqual(prepared.context.roleTexts, textSources)
  assert.deepEqual(prepared.schema.properties.roles.items.properties.id.enum, ['alpha'])
  assert.deepEqual(prepared.schema.properties.roles.items.properties.sources.items.enum,
    [source(script), ...textSources.map(item => item.source)])
  assert.deepEqual(prepared.game, game)
  const before = readFileSync(request, 'utf8')
  assert.equal(f.run([script, '--prepare', request]).status, 1)
  assert.equal(readFileSync(request, 'utf8'), before)
})

test('角色提取请求识别夜晚星号，拒绝将其生成成首夜行动', t => {
  const f = fixture(t)
  const script = f.json('marked.json', [{ ...alpha, ability: '每个夜晚＊，选择一名玩家。', firstNight: 0 }])
  const request = join(f.directory, 'request.json')
  success(f.run([script, '--prepare', request]))
  assert.deepEqual(JSON.parse(readFileSync(request, 'utf8')).context.versions[0].timing,
    { laterNightsOnly: true, skipGlobalFirstNight: true })
  const role = mechanism('alpha', [source(script)])
  role.steps.firstNight = [{ op: 'choose', actor: { fn: 'actor', args: [] }, candidates: [1], save: 'selected', timeoutMs: 10 }]
  const result = f.importResult(script, [role])
  assert.equal(result.status, 1)
  assert.match(result.stderr, /夜间频率带星号.*首夜/)
  assert(!existsSync(f.library))
  assert.equal(readRoleTiming('每个夜晚*，选择。首夜，另外获得开局信息。').skipGlobalFirstNight, false)
  assert.equal(readRoleTiming('Each night*, choose a player.').skipGlobalFirstNight, true)
  assert.equal(readRoleTiming('每个夜晚，选择一名玩家。').skipGlobalFirstNight, false)
})

function parseDocument(script: string) {
  const parsed = parseScriptJson(readFileSync(script, 'utf8'))
  assert(parsed.ok)
  return parsed.document
}

test('result 只接收本批次完整且不重复的角色，不写入失败结果', t => {
  const f = fixture(t)
  const script = f.json('script.json', [alpha, zeta])
  const a = mechanism('alpha', [source(script)])
  const z = mechanism('zeta', [source(script)])
  for (const [roles, error] of [
    [[a], /本批次/],
    [[a, mechanism('other', [source(script)])], /本批次/],
    [[a, a], /唯一的角色/],
    [[], /唯一的角色/],
    [[{ ...a, sources: [] }, z], /来源/],
    [[{ ...a, sources: ['script:未提供.json'] }, z], /来源/],
    [[{ ...a, steps: {} }, z], /规则 JSON 无效/],
  ] as const) {
    const result = f.run([script, '--result', f.json('invalid.json', { roles })])
    assert.equal(result.status, 1)
    assert.match(result.stderr, error)
    assert(!existsSync(f.library))
    assert(!existsSync(`${f.library}.tmp`))
  }
  success(f.importResult(script, [a, z]))
  assert.deepEqual(libraryAt(f.library).roles.map(role => role.mechanism), [a, z])
  assert.deepEqual(libraryAt(f.library).roles.map(role => role.version), [roleVersion(alpha), roleVersion(zeta)])
})

test('无效来源不污染已保存的规则库', t => {
  const f = fixture(t)
  const script = f.json('alpha.json', [alpha])
  success(f.importResult(script, [mechanism('alpha', [source(script)])]))
  const before = readFileSync(f.library, 'utf8')
  const next = f.json('zeta.json', [zeta])
  const result = f.importResult(next, [mechanism('zeta', ['未提供资料'])])
  assert.equal(result.status, 1)
  assert.match(result.stderr, /来源/)
  assert.equal(readFileSync(f.library, 'utf8'), before)
  assert(!existsSync(`${f.library}.tmp`))
})

test('同 ID 测试定义可追加新版本，resume 只跳过同版，replace 只替换目标版', t => {
  const f = fixture(t)
  const oldDefinition = { ...alpha, ruleVersion: '测试旧版' }
  const newDefinition = { ...alpha, ability: '测试定义：每夜得知一个名字。', ruleVersion: '测试新版' }
  const oldScript = f.json('old.json', [oldDefinition])
  const newScript = f.json('new.json', [newDefinition])
  const oldRules = mechanism('alpha', [source(oldScript)], ['测试旧版规则'])
  const newRules = mechanism('alpha', [source(newScript)], ['测试新版规则'])
  success(f.importResult(oldScript, [oldRules]))
  const request = join(f.directory, 'resume-new.json')
  success(f.run([newScript, '--resume', '--prepare', request]))
  assert.deepEqual(JSON.parse(readFileSync(request, 'utf8')).context.script.entries, [newDefinition])
  success(f.importResult(newScript, [newRules], ['--resume']))
  assert.deepEqual(libraryAt(f.library).roles.map(role => role.definition), [oldDefinition, newDefinition])
  const before = readFileSync(f.library, 'utf8')
  const repeated = f.importResult(oldScript, [oldRules])
  assert.equal(repeated.status, 1)
  assert.match(repeated.stderr, /此版本已在规则库/)
  assert.equal(readFileSync(f.library, 'utf8'), before)
  const emptyRequest = join(f.directory, 'resume-old.json')
  success(f.run([oldScript, '--resume', '--prepare', emptyRequest]))
  assert.deepEqual(JSON.parse(readFileSync(emptyRequest, 'utf8')).context.script.entries, [])
  assert.equal(f.importResult(oldScript, [oldRules], ['--resume']).status, 1)
  const skipped = f.importResult(oldScript, [], ['--resume'])
  success(skipped)
  assert.equal(JSON.parse(skipped.stdout).unchanged, true)
  assert.equal(readFileSync(f.library, 'utf8'), before)
  const replacement = { ...newRules, assumptions: ['仅更新测试新版规则'] }
  success(f.importResult(newScript, [replacement], ['--replace']))
  const saved = libraryAt(f.library)
  assert.equal(saved.roles.length, 2)
  assert.deepEqual(saved.roles[0]!.mechanism, oldRules)
  assert.deepEqual(saved.roles[1]!.mechanism, replacement)
  assert.deepEqual(saved.roles.map(role => role.version), [roleVersion(oldDefinition), roleVersion(newDefinition)])
})

test('多输入保留各剧本元数据，相同角色定义去重，不同定义拒绝混编', t => {
  const f = fixture(t)
  const metadataA = { id: '_meta', name: '测试剧本甲', version: '测试 A', globalRules: ['全局说明甲'] }
  const metadataB = { id: '_meta', name: '测试剧本乙', version: '测试 B', jinxes: [{ id: 'alpha', other: 'zeta', reason: '测试' }] }
  const scriptA = f.json('a.json', [metadataA, alpha])
  const scriptB = f.json('b.json', [metadataB, alpha, zeta])
  const request = join(f.directory, 'multi.json')
  success(f.run([scriptA, scriptB, '--prepare', request]))
  const prepared = JSON.parse(readFileSync(request, 'utf8'))
  assert.deepEqual(prepared.context.script.entries, [alpha, zeta])
  assert.deepEqual(prepared.context.scripts.map((item: { metadata: unknown }) => item.metadata), [metadataA, metadataB])
  assert.deepEqual(prepared.context.scripts.map((item: { source: string }) => item.source), [source(scriptA), source(scriptB)])
  assert.notEqual(prepared.context.scripts[0].scriptDigest, prepared.context.scripts[1].scriptDigest)
  const conflicting = f.json('conflicting.json', [{ ...alpha, ability: '测试定义：另一版。' }])
  const out = join(f.directory, 'conflict-request.json')
  const result = f.run([scriptA, conflicting, '--prepare', out])
  assert.equal(result.status, 1)
  assert.match(result.stderr, /不同版本.*分别提取/)
  assert(!existsSync(out))
  assert(!existsSync(f.library))
})

test('分库 import 保留多版本与 scope，重复导致整批不落盘', t => {
  const f = fixture(t)
  const definitionA = { ...alpha, ruleVersion: '测试 A' }
  const definitionB = { ...alpha, ability: '测试定义：另一技能版本。', ruleVersion: '测试 B' }
  function part(name: string, definition: LibraryRole['definition']) {
    const script = f.json(`${name}-script.json`, [definition])
    const path = join(f.directory, `${name}-library.json`)
    success(f.run([script, '--result', f.json('result.json', { roles: [mechanism(String(definition.id), [source(script)])] })],
      undefined, path))
    const library = libraryAt(path)
    library.roles[0]!.scope = [String(definition.id)]
    writeFileSync(path, JSON.stringify(library))
    return path
  }
  const oldPart = part('old', definitionA)
  const newPart = part('new', definitionB)
  success(f.run([oldPart, newPart, '--import']))
  const merged = libraryAt(f.library)
  assert.deepEqual(merged.roles.map(role => role.definition), [definitionA, definitionB])
  assert.deepEqual(merged.roles.map(role => role.scope), [['alpha'], ['alpha']])
  assert.deepEqual(merged.inputs, [...libraryAt(oldPart).inputs, ...libraryAt(newPart).inputs])
  const extraPart = part('extra', zeta)
  const before = readFileSync(f.library, 'utf8')
  const repeated = f.run([extraPart, oldPart, '--import'])
  assert.equal(repeated.status, 1)
  assert.match(repeated.stderr, /已在规则库/)
  assert.equal(readFileSync(f.library, 'utf8'), before)
  assert(!existsSync(`${f.library}.tmp`))
  const updated = libraryAt(newPart)
  updated.roles[0]!.mechanism.assumptions = ['分库重新复核']
  writeFileSync(newPart, JSON.stringify(updated))
  success(f.run([newPart, '--import', '--replace']))
  assert.equal(libraryAt(f.library).roles.length, 2)
  assert.deepEqual(libraryAt(f.library).roles[0], merged.roles[0])
  assert.deepEqual(libraryAt(f.library).roles[1]!.mechanism.assumptions, ['分库重新复核'])
})

test('默认基础流程：已有库读库内 game，新库回退统一库 game，显式版本不一致仍拒绝', t => {
  const f = fixture(t)
  const script = f.json('script.json', [alpha])
  const customGame = { version: 'custom/default-test-1', contract: '仅用于默认基础流程测试。',
    flows: [{ id: 'start', steps: [] }] }
  const customGamePath = f.json('custom-mechanisms.json', customGame)
  const createdLibrary = join(f.directory, 'custom-library.json')
  const created = spawnSync(process.execPath, [cli, script, '--library', createdLibrary,
    '--mechanisms', customGamePath, '--prepare', join(f.directory, 'custom-request.json')],
  { cwd: f.directory, encoding: 'utf8' })
  success(created)
  const customResult = join(f.directory, 'custom-result.json')
  writeFileSync(customResult, JSON.stringify({ roles: [mechanism('alpha', [source(script)])] }))
  success(spawnSync(process.execPath, [cli, script, '--library', createdLibrary,
    '--mechanisms', customGamePath, '--result', customResult], { cwd: f.directory, encoding: 'utf8' }))

  const fromExisting = join(f.directory, 'from-existing.json')
  const existing = spawnSync(process.execPath, [cli, script, '--library', createdLibrary,
    '--resume', '--prepare', fromExisting], { cwd: f.directory, encoding: 'utf8' })
  success(existing)
  assert.deepEqual(JSON.parse(readFileSync(fromExisting, 'utf8')).game, customGame)

  const freshLibrary = join(f.directory, 'fresh-library.json')
  const fromFresh = join(f.directory, 'from-fresh.json')
  const fresh = spawnSync(process.execPath, [cli, script, '--library', freshLibrary,
    '--prepare', fromFresh], { cwd: f.directory, encoding: 'utf8' })
  success(fresh)
  const unifiedGame = JSON.parse(readFileSync(join(root, 'data/rule/roles.json'), 'utf8')).game
  assert.deepEqual(JSON.parse(readFileSync(fromFresh, 'utf8')).game, unifiedGame)

  const mismatch = spawnSync(process.execPath, [cli, script, '--library', createdLibrary,
    '--mechanisms', f.mechanisms, '--resume', '--prepare', join(f.directory, 'mismatch.json')],
  { cwd: f.directory, encoding: 'utf8' })
  assert.equal(mismatch.status, 1)
  assert.match(mismatch.stderr, /相同版本的基础流程/)
})

test('拒绝仅 ID 输入、旧订阅参数和冲突模式', t => {
  const f = fixture(t)
  const reference = f.json('reference.json', ['alpha'])
  const request = join(f.directory, 'request.json')
  const incomplete = f.run([reference, '--prepare', request])
  assert.equal(incomplete.status, 1)
  assert.match(incomplete.stderr, /只有 ID.*确认版本/)
  assert(!existsSync(request))
  const script = f.json('script.json', [alpha])
  const resultPath = f.json('result.json', { roles: [] })
  for (const [args, error] of [
    [['--codex', 'fixture'], /Unknown option.*codex/],
    [['--prepare', request, '--result', resultPath], /选择准备材料/],
    [['--prepare', request, '--resume', '--replace'], /不能同时/],
    [['--import', '--prepare', request], /选择准备材料/],
    [[], /选择准备材料/],
  ] as const) {
    const result = f.run([script, ...args])
    assert.equal(result.status, 1)
    assert.match(result.stderr, error)
    assert(!existsSync(request))
    assert(!existsSync(f.library))
  }
})
