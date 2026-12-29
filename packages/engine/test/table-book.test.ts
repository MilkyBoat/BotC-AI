import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { adjudicatorMaterials, seatMaterials } from '../../contracts/src/materials.ts'
import type { TableBook } from '../../contracts/src/materials.ts'
import type { RuleView } from '../../contracts/src/rules.ts'
import { parseScriptJson } from '../../script-format/src/index.ts'
import { createMechanismModule } from '../src/mechanism-rules.ts'
import { readRoleLibrary, rulesForScript } from '../src/role-library.ts'
import { buildTableBook, readPublicGameRules } from '../src/table-book.ts'
import { RuleMatch } from '../src/rule-match.ts'

const publicRules = JSON.parse(await readFile(new URL('../../../data/rule/table-rules.json', import.meta.url), 'utf8'))
const library = readRoleLibrary(JSON.parse(await readFile(new URL('../../../data/rule/roles.json', import.meta.url), 'utf8')))
async function scriptOf(file: string) {
  const parsed = parseScriptJson(await readFile(new URL(`../../../data/script/${encodeURIComponent(file)}`, import.meta.url), 'utf8'))
  assert(parsed.ok)
  return parsed.document
}

test('《梦殒春宵》公开资料包含完整角色卡和公开规则，不含实际阵容', async () => {
  const script = await scriptOf('#梦殒春宵.json')
  const rules = rulesForScript(library, script)
  assert.equal(rules.game.version, 'social-deduction-table/5')
  const book = buildTableBook(script, rules.game.version, readPublicGameRules(publicRules, rules.game.version))
  assert.equal(book.scriptName, '梦殒春宵')
  assert.equal(book.roleCards.length, script.roles.length)
  assert.equal(book.roleCards.length, 30)
  assert.equal(book.roleCards.find(role => role.id === '3_50')?.team, '恶魔')
  assert(book.roleCards.every(role => role.name && role.ability))
  assert(book.publicRules.length > 0 && book.winConditions.length > 0)
  assert.throws(() => readPublicGameRules(publicRules, 'missing-version'), /缺少规则版本/)
  const idsOnly = parseScriptJson('["_1"]')
  assert(idsOnly.ok)
  assert.throws(() => buildTableBook(idsOnly.document, rules.game.version, readPublicGameRules(publicRules, rules.game.version)), /缺少公开定义/)
})

test('疯子只从本席身份事件读到感知恶魔和相关技能，裁定资料只给本次窗口', async () => {
  const script = await scriptOf('#黯月初升.json')
  const fullBook = buildTableBook(script, 'social-deduction-table/5', readPublicGameRules(publicRules, 'social-deduction-table/5'))
  const deal = ['2_31', '2_25', '2_37', '2_40', '2_43']
  const rules = structuredClone(rulesForScript(library, script))
  rules.game.flows.find(flow => flow.id === 'start')!.steps = []
  const module = createMechanismModule(rules, deal)
  const started = RuleMatch.start({ script, seats: [1, 2, 3, 4, 5], binding: module.binding, module }, 0)
  assert(started.ok)
  const match = started.match
  const setup = match.view('moderator', 0).windows[0]!
  assert.equal(setup.adjudication?.roleId, '2_31')
  const judge = adjudicatorMaterials(fullBook, match.view('moderator', 0))
  assert.deepEqual(judge.adjudication?.roleId, '2_31')
  assert.deepEqual(judge.adjudication?.sources, setup.adjudication?.sources)
  assert.match(JSON.stringify(judge), /2_31/)
  const before = seatMaterials(fullBook, match.view(1, 0), 1)
  assert.equal(before.identity, undefined, '裁定前不下发身份')

  const first = match.view('moderator', 0).windows[0]!
  assert.equal(first.adjudication?.roleId, '2_31')
  assert(match.dispatch('moderator', { requestId: 'setup', epoch: 0, action: { type: 'rule.adjudicate', windowId: first.id,
    ruling: { mode: 'normal', reason: '配置疯子感知身份。', tools: [{ op: 'perceived', target: 1, roleId: '2_25', alignment: 'evil' }],
      sources: [first.adjudication!.sources![0]!] } } }, 1).ok)

  let now = 2
  for (let step = 0; step < 12; step++) {
    const current = match.view('moderator', now).windows[0]
    if (!current?.adjudication) break
    if (current.adjudication.roleId !== '2_31') { now++; continue }
    const source = rules.roles.find(role => role.id === '2_31')!.sources[0]!
    const adjudicated = match.dispatch('moderator', { requestId: `lunatic-${now}`, epoch: 0,
      action: { type: 'rule.adjudicate', windowId: current.id, ruling: { mode: 'normal', reason: '按资料结算疯子首夜。',
        tools: current.adjudication.hook === 'firstNight' && seatMaterials(fullBook, match.view(1, now), 1).identity
          ? [{ op: 'message', audience: [2, 'moderator'], text: '1号是疯子。' }] : [],
        sources: [source] } } }, now)
    assert(adjudicated.ok, JSON.stringify(adjudicated))
    now++
  }
  const perceived = seatMaterials(fullBook, match.view(1, now), 1)
  assert(perceived.identity, '发放后疯子应看到感知恶魔')
  assert.notEqual(perceived.identity.roleId, '2_31')
  assert.equal(perceived.identity.name, fullBook.roleCards.find(role => role.id === perceived.identity!.roleId)!.name)
  assert.equal(perceived.identity.ability, fullBook.roleCards.find(role => role.id === perceived.identity!.roleId)!.ability)
  assert.equal(perceived.book.roleCards.length, fullBook.roleCards.length)
  assert.doesNotMatch(JSON.stringify(perceived), /grimoire|poisoned|drunken/)
  assert.equal(perceived.identity.roleId, '2_25')
  assert.notEqual(perceived.identity.name, '疯子')
  const other = seatMaterials(fullBook, match.view(4, now), 4)
  assert.notDeepEqual(other.identity, perceived.identity)
  const judgeWithout = adjudicatorMaterials(fullBook, match.view('moderator', now + 601))
  assert.equal(judgeWithout.adjudication, undefined, '没有活跃裁定窗口时不下发裁定材料')
  assert.deepEqual(judgeWithout.book, fullBook)
})

test('真实规则窗口按角色声明下发公聊取证范围：洗脑师全桌、畸形秀演员本席、无声明行动不带', async () => {
  const script = await scriptOf('#梦殒春宵.json')
  const rules = structuredClone(rulesForScript(library, script))
  rules.game.flows.find(flow => flow.id === 'start')!.steps = [
    { op: 'set', key: 'dayNumber', value: 1 },
    { op: 'set', key: 'phase', value: 'day' },
    { op: 'hook', hook: 'day', players: { fn: 'players', args: [] }, track: null },
    { op: 'choose', actor: 'moderator', candidates: ['继续'], save: 'continued', timeoutMs: 600_000 },
  ]
  const deal = ['3_53', '3_52', '3_51']
  const module = createMechanismModule(rules, deal)
  const started = RuleMatch.start({ script, seats: [1, 2, 3], binding: module.binding, module }, 0)
  assert(started.ok)
  const day = started.match.view('moderator', 0).windows.find(window => window.adjudication?.roleId === '3_53' && window.adjudication.hook === 'day')
  assert(day, '真实洗脑师白天裁定窗口')
  assert.deepEqual(day.adjudication?.publicSpeech, { scope: 'table' })
  const book = buildTableBook(script, 'social-deduction-table/5', readPublicGameRules(publicRules, 'social-deduction-table/5'))
  const materials = adjudicatorMaterials(book, started.match.view('moderator', 0))
  assert.deepEqual(materials.adjudication?.publicSpeech, { scope: 'table' })
})

test('裁定公开发言按席位和所属白天取，换角后本席材料跟着身份事件更新，开局邪恶资料单列带引用', async () => {
  const { withPublicSpeech } = await import('../../contracts/src/materials.ts')
  const script = await scriptOf('#梦殒春宵.json')
  const book = buildTableBook(script, 'social-deduction-table/5', readPublicGameRules(publicRules, 'social-deduction-table/5'))
  const speech = [
    { from: 1, text: '我猜 2 号是镇民', at: 10, day: 1 },
    { from: 1, text: '今天继续猜', at: 20, day: 2 },
    { from: 2, text: '我觉得 3 号可疑', at: 11, day: 1 },
  ]
  const previousSeat = { book, adjudication: { seat: 1, roleId: 'fixture', hook: 'day', sources: ['s'],
    publicSpeech: { scope: 'seat' as const, previousDay: true as const } } }
  assert.deepEqual(withPublicSpeech(previousSeat, speech, 2).publicSpeech, [speech[0]], '前一日本席取证只取本人前一白天')
  assert.equal(withPublicSpeech(previousSeat, speech, 1).publicSpeech?.length, 0, '第一天没有前一白天')
  const cerenovus = { book, adjudication: { seat: 1, roleId: 'fixture', hook: 'nomination', sources: ['s'],
    publicSpeech: { scope: 'table' as const } } }
  assert.deepEqual(withPublicSpeech(cerenovus, speech, 1).publicSpeech, [speech[0], speech[2]])
  const mutant = { book, adjudication: { seat: 1, roleId: 'fixture', hook: 'day', sources: ['s'],
    publicSpeech: { scope: 'seat' as const } } }
  assert.deepEqual(withPublicSpeech(mutant, speech, 1).publicSpeech, [speech[0]])
  const undeclared = { book, adjudication: { seat: 1, roleId: 'fixture', hook: 'day', sources: ['s'] } }
  assert.equal(withPublicSpeech(undeclared, speech, 1).publicSpeech, undefined, '没有声明不附公聊')

  const role: RuleView = {
    viewer: 1, epoch: 0, windows: [], cursor: 2,
    events: [
      { cursor: 1, data: { type: 'rule.effect', kind: 'identity', data: { player: 1, roleId: '3_61', name: '杂耍艺人' } } },
      { cursor: 2, data: { type: 'rule.effect', kind: 'identity', data: { player: 1, roleId: '1_7', name: '陌客' } } },
    ],
  }
  assert.equal(seatMaterials(book, role, 1).identity?.roleId, '1_7')
  const evil: RuleView = {
    viewer: 1, epoch: 0, windows: [], cursor: 3,
    events: [
      { cursor: 1, data: { type: 'rule.effect', kind: 'identity', data: { player: 1, roleId: 'imp', name: '小恶魔', alignment: 'evil' } } },
      { cursor: 2, data: { type: 'rule.effect', kind: 'evil-team', data: { minions: [3] } } },
      { cursor: 3, data: { type: 'rule.effect', kind: 'evil-bluffs', data: ['saint'] } },
    ],
  }
  const opening = seatMaterials(book, evil, 1, 'ABCDEF').openingKnowledge
  assert.deepEqual(opening?.map(item => item.kind), ['evil-team', 'evil-bluffs'])
  assert.deepEqual(opening?.map(item => item.ref), ['ABCDEF:1:rule:2', 'ABCDEF:1:rule:3'])
  assert.match(opening?.[0]?.note ?? '', /可能已变化/)
  assert.equal(opening?.[0]?.data && JSON.stringify(opening[0].data), '{"minions":[3]}')
  assert.equal(seatMaterials(book, evil, 2, 'ABCDEF').openingKnowledge, undefined, '其他席位看不到别人的开局资料')
})
