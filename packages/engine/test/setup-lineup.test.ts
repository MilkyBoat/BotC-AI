import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { readFileSync } from 'node:fs'
import { parseScriptJson } from '../../script-format/src/index.ts'
import type { ScriptDocument } from '../../script-format/src/index.ts'
import { createMechanismModule } from '../src/mechanism-rules.ts'
import { assertLineup, expectedCounts, randomLineup, seededRandom, setupCountOptions } from '../src/random-lineup.ts'
import { readRoleLibrary, rulesForScript } from '../src/role-library.ts'
import { RuleMatch } from '../src/rule-match.ts'

const library = readRoleLibrary(JSON.parse(await readFile(new URL('../../../data/rule/roles.json', import.meta.url), 'utf8')))
const sau = parseScriptJson(await readFile(new URL('../../../data/script/%23梦殒春宵.json', import.meta.url), 'utf8'))
assert(sau.ok)
const VIGOR = '3_50'
const script = sau.document
const team = (role: { source: unknown }) => typeof role.source === 'object' && role.source !== null ? String((role.source as { team?: unknown }).team ?? '') : ''

const idsByTeam = (script: ScriptDocument, teamName: string) =>
  script.roles.filter(role => team(role) === teamName).map(role => role.id)
const dealFrom = (script: ScriptDocument, full: { townsfolk: number; outsider: number; minion: number; demon: number }, replace: { team: string; position?: number; id?: string } = { team: '' }) => {
  const list = [
    ...idsByTeam(script, 'townsfolk').slice(0, full.townsfolk),
    ...idsByTeam(script, 'outsider').slice(0, full.outsider),
    ...idsByTeam(script, 'minion').slice(0, full.minion),
    ...idsByTeam(script, 'demon').slice(0, full.demon),
  ]
  if (replace.id) {
    const offset = ({ townsfolk: 0, outsider: full.townsfolk, minion: full.townsfolk + full.outsider, demon: full.townsfolk + full.outsider + full.minion } as Record<string, number>)[replace.team]!
    list[offset + (replace.position ?? 0)] = replace.id
  }
  return list
}

test('外来者增减声明来自导入注记，固定减法无外来者可减时停在 0 且不补镇民', () => {
  const drain = script.roles.find(role => role.id === VIGOR)!
  const baron = script.roles.find(role => role.id === '3_51')!
  assert.deepEqual(drain.setupModifiers, [{ team: 'outsider', deltas: [-1] }])
  assert.deepEqual(baron.setupModifiers, [{ team: 'outsider', deltas: [1] }])
  const withOutsider = dealFrom(script, { townsfolk: 8, outsider: 0, minion: 2, demon: 1 }, { team: 'demon', id: VIGOR })
  assert.equal(new Set(withOutsider).size, 11)
  assert.deepEqual(expectedCounts(script, withOutsider), [{ townsfolk: 8, outsider: 0, minion: 2, demon: 1 }])
  assert.doesNotThrow(() => assertLineup(script, withOutsider))
  const noOutsider = dealFrom(script, { townsfolk: 7, outsider: 1, minion: 2, demon: 1 }, { team: 'demon', id: VIGOR })
  assert.deepEqual(expectedCounts(script, noOutsider), [{ townsfolk: 8, outsider: 0, minion: 2, demon: 1 }])
  const extra = dealFrom(script, { townsfolk: 7, outsider: 1, minion: 2, demon: 1 }, { team: 'demon', id: '3_51' })
  assert.deepEqual(expectedCounts(script, extra), [{ townsfolk: 6, outsider: 2, minion: 2, demon: 1 }])
  assert.throws(() => assertLineup(script, extra), /人数不符合配置要求/)
})

test('人数配置与角色排列无关：固定减法与可选加一换序结果一致', () => {
  const script = parseScriptJson(JSON.stringify([
    { id: 'fixed-minus', name: '固定减', team: 'demon', ability: '固定减少。[ -1 外来者 ]' },
    { id: 'choice-plus', name: '可选加', team: 'minion', ability: '可选增加。[+1 外来者]' },
    { id: 'd', name: '恶魔', team: 'demon', ability: '无' },
    ...Array.from({ length: 10 }, (_, index) => ({ id: `t${index}`, name: `镇${index}`, team: 'townsfolk', ability: '无' })),
    ...Array.from({ length: 6 }, (_, index) => ({ id: `o${index}`, name: `外${index}`, team: 'outsider', ability: '无' })),
    { id: 'm2', name: '爪牙', team: 'minion', ability: '无' },
  ]))
  assert(script.ok)
  const roles = script.document.roles
  const a = roles.find(role => role.id === 'fixed-minus')!
  const b = roles.find(role => role.id === 'choice-plus')!
  assert.deepEqual(setupCountOptions(8, [a, b]), setupCountOptions(8, [b, a]), '换角色顺序不改变合法人数')
  assert.deepEqual(setupCountOptions(8, [a]), [{ townsfolk: 6, outsider: 0, minion: 1, demon: 1 }])
  assert.deepEqual(setupCountOptions(10, [a]), [{ townsfolk: 7, outsider: 0, minion: 2, demon: 1 }], '基础外来者为 0 时固定 -1 授权停在 0')
  const deal = ['fixed-minus', 'choice-plus', 't0', 't1', 't2', 't3', 't4', 'o0']
  assert.equal(deal.length, 8)
  assert.deepEqual(expectedCounts(script.document, deal), [{ townsfolk: 5, outsider: 1, minion: 1, demon: 1 }])
  assert.deepEqual(expectedCounts(script.document, [...deal].reverse()), expectedCounts(script.document, deal))
  assert.doesNotThrow(() => assertLineup(script.document, deal))
  const shuffleOrder = ['o0', 't0', 'choice-plus', 't1', 't2', 'fixed-minus', 't3', 't4']
  assert.doesNotThrow(() => assertLineup(script.document, shuffleOrder), '同一角色集合换座位后仍合法')
  const onlyFixed = ['fixed-minus', 'm2', 't0', 't1', 't2', 't3', 't4', 'o0']
  assert.equal(onlyFixed.length, 8)
  assert.equal(expectedCounts(script.document, onlyFixed)[0]?.outsider, 0, '固定负值与可选负值不同：固定负值无可减时允许停在 0')
})

test('教父只声明 ±1，不补 0；抽签枚举合法选项，负数不截断，零外来者不是全局禁令', () => {
  const bmr = parseScriptJson(readFileSync(new URL('../../../data/script/%23黯月初升.json', import.meta.url), 'utf8'))
  assert(bmr.ok)
  const godfather = bmr.document.roles.find(role => role.id === '2_30')!
  assert.deepEqual(godfather.setupModifiers, [{ team: 'outsider', deltas: [-1, 1] }])
  assert.deepEqual(setupCountOptions(10, [godfather]), [{ townsfolk: 6, outsider: 1, minion: 2, demon: 1 }])
  assert.deepEqual(setupCountOptions(11, [godfather]).map(option => option.outsider).sort(), [0, 2])
  const deal = (outsiders: number, count: number) =>
    dealFrom(bmr.document, { townsfolk: count - 3 - outsiders, outsider: outsiders,
      minion: count >= 10 ? 2 : 1, demon: 1 }, { team: 'minion', id: '2_30' })
  assert.throws(() => assertLineup(bmr.document, deal(0, 10)), /人数不符合配置要求/)
  assert.throws(() => assertLineup(bmr.document, deal(2, 10)), /人数不符合配置要求/)
  assert.doesNotThrow(() => assertLineup(bmr.document, deal(1, 10)))
  assert.doesNotThrow(() => assertLineup(bmr.document, deal(0, 11)))
  assert.doesNotThrow(() => assertLineup(bmr.document, deal(2, 11)))
  let seenZero = false, seenTwo = false
  for (let seed = 1; seed <= 80; seed++) {
    const a = randomLineup(bmr.document, 11, seededRandom(seed))
    if (!a.deal.includes('2_30')) continue
    if (a.counts.outsider === 0) seenZero = true
    if (a.counts.outsider === 2) seenTwo = true
    assert(a.counts.outsider === 0 || a.counts.outsider === 2)
  }
  assert(seenZero && seenTwo)
})

test('多变更各自独立枚举；不支持的人数类别明确报错，不按角色名分支', () => {
  const script = parseScriptJson(JSON.stringify([
    { id: 'm-one', name: '甲', team: 'minion', ability: '开局变化。[+1 外来者][-1 外来者]' },
    { id: 'd', name: '恶魔', team: 'demon', ability: '无' },
    ...Array.from({ length: 12 }, (_, index) => ({ id: `t${index}`, name: `镇${index}`, team: 'townsfolk', ability: '无' })),
    ...Array.from({ length: 10 }, (_, index) => ({ id: `o${index}`, name: `外${index}`, team: 'outsider', ability: '无' })),
    { id: 'm2', name: '爪牙', team: 'minion', ability: '无' },
  ]))
  assert(script.ok)
  const role = script.document.roles.find(role => role.id === 'm-one')!
  assert.deepEqual(role.setupModifiers, [{ team: 'outsider', deltas: [1] }, { team: 'outsider', deltas: [-1] }])
  const deity = randomLineup(script.document, 8, seededRandom(3))
  assert.equal(deity.deal.length, 8)
  assert.deepEqual(assertLineup(script.document, deity.deal), deity.counts)
  const invalid = parseScriptJson(JSON.stringify([{ id: 'bad', name: '坏', team: 'minion', ability: '。[+1 镇民]' }]))
  assert.equal(invalid.ok, false)
  assert.match(!invalid.ok ? invalid.issues[0]!.message : '', /暂不支持镇民人数变更/)
})

test('亡骨魔没有 setup 裁定窗口，发牌后无法用裁定把爪牙换角色', () => {
  const role = library.roles.find(item => item.mechanism.id === VIGOR)!
  assert.equal(role.mechanism.adjudication?.hooks.includes('setup'), false)
  assert.match(role.mechanism.adjudication?.reminders.join('\n') ?? '', /抽签处理/)
  const rules = structuredClone(rulesForScript(library, script))
  const flow = rules.game.flows.find(item => item.id === 'start')!
  flow.steps = [{ op: 'set', key: 'phase', value: 'night' }, { op: 'set', key: 'dayNumber', value: 1 },
    { op: 'hook', hook: 'setup', players: { fn: 'players', args: [] }, track: null }]
  const deal = [VIGOR, '3_52', '3_67', '3_71', '3_51']
  const module = createMechanismModule(rules, deal)
  const started = RuleMatch.start({ script, seats: [1, 2, 3, 4, 5], binding: module.binding, module }, 0)
  assert(started.ok)
  const view = started.match.view('moderator', 0)
  assert.equal(view.windows.some(window => window.adjudication?.hook === 'setup'), false)
  const snapshot = started.match.grimoireSnapshot() as { players: { roleId: string; alignment: string }[] }
  assert.deepEqual(snapshot.players.map(player => player.roleId), deal)
  assert.equal(snapshot.players[1]?.alignment, 'evil', '爪牙阵营不因开局改动')
})

test('普通抽签保持合法独立座位分配，显式种子保持同一份历史发牌顺序', () => {
  for (const count of [5, 10, 15]) {
    const { deal, counts } = randomLineup(script, count)
    assert.equal(deal.length, count)
    assert.deepEqual(assertLineup(script, deal), counts)
  }
  const seed = 0x5a17c0de
  const fixed = randomLineup(script, 10, seededRandom(seed)).deal
  assert.deepEqual(fixed, ['3_65', '3_63', '3_67', '3_64', '3_57', '3_66', '3_52', '3_55', '3_71', '3_51'])
  assert.deepEqual(randomLineup(script, 10, seededRandom(seed)).deal, fixed)
  const source = seededRandom(seed)
  const demonSeats = new Set<number>()
  for (let i = 0; i < 256; i++) {
    const { deal } = randomLineup(script, 10, seededRandom(Math.floor(source() * 2 ** 32)))
    const demons = idsByTeam(script, 'demon')
    const position = deal.findIndex(id => demons.includes(id))
    assert(position >= 0)
    demonSeats.add(position + 1)
  }
  assert.equal(demonSeats.size, 10, '按组抽角色不把阵营固定在座位区段；不以随机样本波动作为测试门槛')
})
