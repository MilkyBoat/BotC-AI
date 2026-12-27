import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { parseScriptJson } from '../../script-format/src/index.ts'
import { createMechanismModule } from '../src/mechanism-rules.ts'
import { expectedCounts, randomLineup, seededRandom } from '../src/random-lineup.ts'
import { readRoleLibrary, rulesForScript } from '../src/role-library.ts'
import { RuleMatch } from '../src/rule-match.ts'

const library = readRoleLibrary(JSON.parse(await readFile(new URL('../../../data/rule/roles.json', import.meta.url), 'utf8')))
const sau = parseScriptJson(await readFile(new URL('../../../data/script/%23梦殒春宵.json', import.meta.url), 'utf8'))
assert(sau.ok)
const VIGOR = '3_50'
const script = sau.document
const other = script.roles.find(role => role.id !== VIGOR)!.id

test('亡骨魔的 -1 外来者在抽签时调整人数，无外来者可减时不补镇民', () => {
  assert.deepEqual(expectedCounts(script, [VIGOR, other], 11, 0), { townsfolk: 8, outsider: 0, minion: 2, demon: 1 })
  assert.deepEqual(expectedCounts(script, [VIGOR, other], 12, 0), { townsfolk: 8, outsider: 1, minion: 2, demon: 1 })
  assert.deepEqual(expectedCounts(script, [VIGOR, other], 10, 0), { townsfolk: 7, outsider: 0, minion: 2, demon: 1 })
  assert.deepEqual(expectedCounts(script, [other], 10, 0), { townsfolk: 7, outsider: 0, minion: 2, demon: 1 })
})

test('含亡骨魔的随机阵容通过人数校验且不被抽签压成负数', () => {
  const base: Record<number, number> = { 7: 0, 8: 1, 9: 2, 10: 0, 11: 1, 12: 2, 13: 0, 14: 1, 15: 2 }
  let seen = 0
  for (let count = 7; count <= 15; count++) {
    for (let seed = 1; seed <= 40; seed++) {
      const lineup = randomLineup(script, count, seededRandom(seed))
      assert(!lineup.deal.some(id => !script.roles.some(role => role.id === id)))
      if (!lineup.deal.includes(VIGOR)) continue
      seen++
      assert.equal(lineup.counts.outsider, Math.max(0, base[count]! - 1), `count=${count} seed=${seed}`)
      assert.equal(lineup.counts.townsfolk + lineup.counts.outsider + lineup.counts.minion + lineup.counts.demon, count)
      assert.equal(lineup.deal.filter(id => script.roles.find(role => role.id === id)?.source && (script.roles.find(role => role.id === id)!.source as { team?: string }).team === 'outsider').length, lineup.counts.outsider)
    }
  }
  assert(seen > 0, '随机抽签应覆盖到亡骨魔')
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
