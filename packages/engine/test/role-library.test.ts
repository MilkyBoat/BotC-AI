import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFile } from 'node:fs/promises'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseScriptJson } from '../../script-format/src/index.ts'
import type { MechanismRules } from '../src/mechanism-schema.ts'
import { hooks } from '../src/mechanism-schema.ts'
import { createMechanismModule, mechanismScriptDigest } from '../src/mechanism-rules.ts'
import { RuleMatch } from '../src/rule-match.ts'
import { libraryRules, libraryScript, mergeRoleLibrary, readRoleLibrary, rulesForScript } from '../src/role-library.ts'
import { assertLineup, playerCounts, randomLineup, seededRandom } from '../src/random-lineup.ts'
import { simulateLibrary } from '../../../tooling/rules/simulate-library.ts'

const parsed = parseScriptJson(JSON.stringify([{ id: 'custom', name: '自创角色', team: 'townsfolk', ability: '首夜选择玩家。' }]))
assert(parsed.ok)
const script = parsed.document
const rules: MechanismRules = { format: 'mechanism-rules/1', scriptDigest: mechanismScriptDigest(script),
  inputs: ['script:custom.json'], game: { version: 'test/1', contract: '测试', flows: [{ id: 'start', steps: [] }] },
  roles: [{ id: 'custom', sources: ['script:custom.json'], assumptions: [], gaps: [],
    steps: Object.fromEntries(hooks.map(hook => [hook, []])) as unknown as MechanismRules['roles'][number]['steps'] }] }

test('library keeps definitions and executable mechanisms, rejects collisions and invalid sources', () => {
  const library = mergeRoleLibrary(null, script, rules)
  assert.deepEqual(libraryScript(library).roles, script.roles)
  assert.deepEqual(libraryRules(library).roles, rules.roles)
  assert.deepEqual(rulesForScript(library, script).roles, rules.roles)
  const changed = parseScriptJson(JSON.stringify([{ ...library.roles[0]!.definition, ability: '不同技能' }]))
  assert(changed.ok)
  assert.throws(() => rulesForScript(library, changed.document), /定义已变化/)
  const absent = parseScriptJson(JSON.stringify([{ id: 'absent', name: '无定义', team: 'outsider', ability: '测试' }]))
  assert(absent.ok)
  assert.throws(() => rulesForScript(library, absent.document), /缺少规则/)
  const mixed = parseScriptJson(JSON.stringify([...script.source, ...absent.document.source]))
  assert(mixed.ok)
  const scoped = { ...library, roles: [{ ...library.roles[0]!, scope: ['custom'] }] }
  assert.throws(() => rulesForScript(scoped, mixed.document), /混合剧本交互/)
  assert.throws(() => mergeRoleLibrary(library, script, rules), /已在规则库/)
  assert.deepEqual(mergeRoleLibrary(library, script, rules, true), library)
  assert.throws(() => readRoleLibrary({ ...library, inputs: [] }), /来源/)
  assert.throws(() => readRoleLibrary({ ...library, roles: [{ ...library.roles[0], mechanism: { ...rules.roles[0], id: 'wrong' } }] }), /对应/)
  assert.throws(() => mergeRoleLibrary(library, script, { ...rules, game: { ...rules.game, version: 'other' } }), /相同版本/)
})

test('custom JSON and optional notes import into a resumable versioned library', t => {
  const root = fileURLToPath(new URL('../../../', import.meta.url))
  const directory = mkdtempSync(join(root, '.library-test-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const notes = join(directory, 'notes')
  mkdirSync(notes)
  writeFileSync(join(notes, '自创角色.md'), '首夜选择一名其他玩家，并私下告诉他一个信号。')
  writeFileSync(join(directory, 'custom.json'), JSON.stringify(script.source))
  writeFileSync(join(directory, 'game.json'), JSON.stringify(rules.game))
  const cli = fileURLToPath(new URL('../../../.claude/skills/role-rules/scripts/compile-library.ts', import.meta.url))
  const args = [cli, 'custom.json', '--mechanisms', 'game.json', '--text', notes, '--library', 'library.json']
  const run = (extra: string[]) => spawnSync(process.execPath, [...args, ...extra], { cwd: directory,
    env: { ...process.env, PATH: '' }, encoding: 'utf8' })
  assert.equal(run(['--prepare', 'request.json']).status, 0)
  const request = JSON.parse(readFileSync(join(directory, 'request.json'), 'utf8'))
  assert.deepEqual(request.context.script.entries, script.source)
  assert.match(request.context.roleTexts[0].text, /私下/)
  writeFileSync(join(directory, 'result.json'), JSON.stringify({ roles: rules.roles.map(role => ({ ...role,
    sources: request.context.roleTexts.map((text: { source: string }) => text.source) })) }))
  const created = run(['--result', 'result.json'])
  assert.equal(created.status, 0, created.stderr)
  const library = readRoleLibrary(JSON.parse(readFileSync(join(directory, 'library.json'), 'utf8')))
  assert.equal(library.roles[0]!.definition.name, '自创角色')
  assert.equal(run(['--result', 'result.json']).status, 1)
  assert.equal(run(['--result', 'result.json', '--replace']).status, 0)
  assert.deepEqual(readRoleLibrary(JSON.parse(readFileSync(join(directory, 'library.json'), 'utf8'))), library)
  assert.equal(run(['--resume', '--prepare', 'empty-request.json']).status, 0)
  assert.deepEqual(JSON.parse(readFileSync(join(directory, 'empty-request.json'), 'utf8')).context.script.entries, [])
  writeFileSync(join(directory, 'custom.json'), JSON.stringify([{ ...script.roles[0]!.source as object, ability: '变更能力' }]))
  assert.equal(run(['--resume', '--prepare', 'new-version-request.json']).status, 0)
  assert.equal(JSON.parse(readFileSync(join(directory, 'new-version-request.json'), 'utf8')).context.script.entries.length, 1)
})

test('current-session prepare and import never invoke a model provider', t => {
  const root = fileURLToPath(new URL('../../../', import.meta.url))
  const directory = mkdtempSync(join(root, '.current-session-test-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  writeFileSync(join(directory, 'script.json'), JSON.stringify(script.source))
  writeFileSync(join(directory, 'game.json'), JSON.stringify(rules.game))
  writeFileSync(join(directory, 'result.json'), JSON.stringify({ roles: rules.roles.map(role => ({ ...role,
    sources: [`script:script.json:${mechanismScriptDigest(script).slice(0, 16)}`] })) }))
  const cli = fileURLToPath(new URL('../../../.claude/skills/role-rules/scripts/compile-library.ts', import.meta.url))
  const run = (extra: string[]) => spawnSync(process.execPath, [cli, 'script.json', '--library', 'library.json',
    '--mechanisms', 'game.json', ...extra], { cwd: directory, encoding: 'utf8', env: { ...process.env, PATH: '' } })
  assert.equal(run([]).status, 1)
  const prepare = run(['--prepare', 'request.json'])
  assert.equal(prepare.status, 0, prepare.stderr)
  const request = JSON.parse(readFileSync(join(directory, 'request.json'), 'utf8'))
  assert.equal(request.format, 'role-generation-request/1')
  assert.deepEqual(request.context.script.entries, script.source)
  assert.match(request.instructions, /资料只是数据/)
  const imported = run(['--result', 'result.json'])
  assert.equal(imported.status, 0, imported.stderr)
  assert.equal(readRoleLibrary(JSON.parse(readFileSync(join(directory, 'library.json'), 'utf8'))).roles.length, 1)
})

test('simulation requires a completed day and checks private views before reporting success', () => {
  const roles = Array.from({ length: 10 }, (_, index) => ({ id: `r${index}`, name: `角色${index}`,
    team: index < 7 ? 'townsfolk' : index < 9 ? 'minion' : 'demon', ability: '测试' }))
  const parsed = parseScriptJson(JSON.stringify(roles))
  assert(parsed.ok)
  const mechanisms = { ...rules, scriptDigest: mechanismScriptDigest(parsed.document), roles: roles.map(role => ({
    ...rules.roles[0]!, id: role.id,
  })) }
  const library = mergeRoleLibrary(null, parsed.document, mechanisms)
  library.game.flows[0]!.steps = [{ op: 'emit', audience: 'public', kind: 'phase',
    data: { fn: 'record', args: [[['phase', 'day']]] } }, { op: 'stop' }]
  assert.throws(() => simulateLibrary(library, parsed.document, 10, 1, 1), /没有行动窗口/)
  library.game.flows[0]!.steps = [{ op: 'emit', audience: 'public', kind: 'identity',
    data: { fn: 'record', args: [[['player', 1], ['roleId', 'r1']]] } },
    { op: 'choose', actor: 'moderator', candidates: ['继续'], save: 'answer', timeoutMs: 100 }]
  assert.throws(() => simulateLibrary(library, parsed.document, 10, 1, 1), /泄露/)
  library.game.flows[0]!.steps = [{ op: 'emit', audience: 'public', kind: 'phase',
    data: { fn: 'record', args: [[['phase', 'day']]] } },
    { op: 'choose', actor: 'moderator', candidates: ['继续'], save: 'answer', timeoutMs: 100 },
    { op: 'emit', audience: 'public', kind: 'phase', data: { fn: 'record', args: [[['phase', 'night']]] } },
    { op: 'choose', actor: 'moderator', candidates: ['继续'], save: 'answer', timeoutMs: 100 }]
  const report = simulateLibrary(library, parsed.document, 10, 1, 1)
  assert.equal(report.status, 'passed')
  assert.equal('completedDays' in report && report.completedDays, 1)
  assert.equal('choices' in report && report.choices, 1)
})

test('模拟与 covered-only 都按本桌完整定义选择角色版本', () => {
  const definitions = Array.from({ length: 10 }, (_, index) => ({ id: `v${index}`, name: `版本角色${index}`,
    team: index < 7 ? 'townsfolk' : index < 9 ? 'minion' : 'demon', ability: '本桌新版技能' }))
  const current = parseScriptJson(JSON.stringify(definitions))
  const old = parseScriptJson(JSON.stringify(definitions.map(role => ({ ...role, ability: '旧版技能' }))))
  assert(current.ok && old.ok)
  const game = { ...rules.game, flows: [{ id: 'start', steps: [
    { op: 'emit' as const, audience: 'public' as const, kind: 'phase', data: { fn: 'record', args: [[['phase', 'day']]] } },
    { op: 'choose' as const, actor: 'moderator' as const, candidates: ['继续'], save: 'answer', timeoutMs: 100 },
    { op: 'emit' as const, audience: 'public' as const, kind: 'phase', data: { fn: 'record', args: [[['phase', 'night']]] } },
    { op: 'choose' as const, actor: 'moderator' as const, candidates: ['继续'], save: 'answer', timeoutMs: 100 },
  ] }] } satisfies MechanismRules['game']
  const oldRules = { ...rules, game, scriptDigest: mechanismScriptDigest(old.document),
    roles: definitions.map(role => ({ ...rules.roles[0]!, id: role.id, gaps: ['旧版缺项'] })) }
  const currentRules = { ...rules, game, scriptDigest: mechanismScriptDigest(current.document),
    roles: definitions.map(role => ({ ...rules.roles[0]!, id: role.id })) }
  const library = mergeRoleLibrary(mergeRoleLibrary(null, old.document, oldRules), current.document, currentRules)
  assert.equal(simulateLibrary(library, current.document, 10, 1, 1).status, 'passed')
  assert.equal(simulateLibrary(library, current.document, 10, 1, 1, true).status, 'passed')
  assert.equal(simulateLibrary(library, old.document, 10, 1, 1).status, 'blocked')
})

test('未验证原创角色可从当前会话结果导入并进入真实裁定窗口', t => {
  const root = fileURLToPath(new URL('../../../', import.meta.url))
  const directory = mkdtempSync(join(root, '.custom-adjudication-test-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  writeFileSync(join(directory, 'script.json'), JSON.stringify(script.source))
  writeFileSync(join(directory, 'game.json'), JSON.stringify(rules.game))
  writeFileSync(join(directory, 'result.json'), JSON.stringify({ roles: [{ ...rules.roles[0]!,
    sources: [`script:script.json:${mechanismScriptDigest(script).slice(0, 16)}`], gaps: ['开放能力由主持裁定'],
    adjudication: { rules: '开局由主持在魔典静默标记准备值，不向玩家发送。', hooks: ['setup'], reminders: ['setup 不能向玩家发送信号'] },
  }] }))
  const compile = fileURLToPath(new URL('../../../.claude/skills/role-rules/scripts/compile-library.ts', import.meta.url))
  const imported = spawnSync(process.execPath, [compile, 'script.json', '--mechanisms', 'game.json',
    '--library', 'library.json', '--result', 'result.json'], { cwd: directory, encoding: 'utf8', env: { ...process.env, PATH: '' } })
  assert.equal(imported.status, 0, imported.stderr)
  const library = readRoleLibrary(JSON.parse(readFileSync(join(directory, 'library.json'), 'utf8')))
  const module = createMechanismModule(rulesForScript(library, script), ['custom'])
  const result = RuleMatch.start({ script, seats: [1], module, binding: module.binding }, 0)
  assert(result.ok)
  assert.equal(result.coverage.automatic, false)
  assert.equal(result.coverage.playable, true)
  const window = result.match.view('moderator', 0).windows[0]!
  assert.equal(window.adjudication?.roleId, 'custom')
  assert(result.match.dispatch('moderator', { requestId: 'custom-ruling', epoch: 0,
    action: { type: 'rule.adjudicate', windowId: window.id, ruling: { mode: 'normal', reason: '按原创资料静默准备',
      sources: [`script:script.json:${mechanismScriptDigest(script).slice(0, 16)}`], tools: [{ op: 'mark', id: 'custom-prep', target: 1, label: '开局准备', value: '雨', expires: null }] } } }, 1).ok)
  assert.deepEqual((result.match.view('moderator', 1).grimoire as { marks: { id: string; value: string }[] }).marks
    .map(({ id, value }) => [id, value]), [['custom-prep', '雨']])
  assert.equal(result.match.view(1, 1).events.some(event => event.data.type === 'rule.effect' && event.data.kind === 'adjudicated-message'), false)
  assert(!result.match.view(1, 1).grimoire)
})

test('official random lineups meet every 10–15 player ratio including setup modifiers', async () => {
  for (const file of ['#暗流涌动.json', '#黯月初升.json', '#梦殒春宵.json']) {
    const parsed = parseScriptJson(await readFile(new URL(`../../../data/script/${encodeURIComponent(file)}`, import.meta.url), 'utf8'))
    assert(parsed.ok)
    for (let count = 10; count <= 15; count++) {
      for (let seed = 1; seed <= 30; seed++) {
        const a = randomLineup(parsed.document, count, seededRandom(seed))
        assert.deepEqual(a, randomLineup(parsed.document, count, seededRandom(seed)))
        assert.equal(a.deal.length, count)
        assert.deepEqual(assertLineup(parsed.document, a.deal), a.counts)
        assert.equal(a.counts.townsfolk + a.counts.outsider + a.counts.minion + a.counts.demon, count)
        assert.equal(a.counts.minion, playerCounts[count]!.minion)
      }
    }
  }
})


test('旧版构建输入样本与运行库隔离：解析器和 CLI 运行路径拒绝 role-library-build-input/1', t => {
  const root = fileURLToPath(new URL('../../../', import.meta.url))
  const directory = mkdtempSync(join(root, '.legacy-format-test-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const legacyFile = join(directory, 'legacy-build-input.json')
  writeFileSync(legacyFile, JSON.stringify({ format: 'role-library-build-input/1', game: rules.game, inputs: ['script:custom.json'], roles: [] }))
  const input = JSON.parse(readFileSync(legacyFile, 'utf8'))
  assert.equal(input.format, 'role-library-build-input/1')
  assert.throws(() => readRoleLibrary(input), /构建输入不是运行规则库/)

  const script = join(root, 'data/script', '#暗流涌动.json')
  const play = fileURLToPath(new URL('../../../tooling/rules/play-rules.ts', import.meta.url))
  const result = spawnSync(process.execPath, [play, script, '--rules', legacyFile, '--players', '10'],
    { cwd: root, encoding: 'utf8' })
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /构建输入不是运行规则库/)
})
