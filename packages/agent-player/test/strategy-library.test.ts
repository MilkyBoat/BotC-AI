import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { bindStrategyLibrary, readStrategyLibrary, selectAdjudicatorStrategy, selectPlayerStrategy, selectPublicHostStrategy } from '../src/strategy-library.ts'

const raw = JSON.parse(await readFile(new URL('../../../data/rule/strategies.json', import.meta.url), 'utf8')) as Record<string, unknown>
const library = readStrategyLibrary(raw)

test('策略库绑定规则版本，版本不一致拒绝', () => {
  assert.equal(library.rulesVersion, 'social-deduction-table/5')
  assert.deepEqual(bindStrategyLibrary(raw, library.rulesVersion), library)
  assert.throws(() => bindStrategyLibrary(raw, 'fixture/1'), /策略库版本.*不一致/)
  assert.throws(() => readStrategyLibrary({ ...raw, format: 'other' }), /策略库需要格式标记/)
})

test('各职责只拿到对应策略段，玩家与公开主持不接触私密裁定策略', () => {
  const player = selectPlayerStrategy(library)
  assert.equal('privateAdjudicator' in player, false)
  assert.equal('instructions' in player, false)
  assert.equal(JSON.stringify(player).includes('醉毒'), false)

  const host = selectPublicHostStrategy(library)
  assert.equal(JSON.stringify(host).includes('醉毒'), false)
  assert.equal(JSON.stringify(host).includes('伪装'), false)
  assert.match(host.instructions.join('\n'), /公开 AI 主持人/)
})

test('私密说书人建议按本桌可用角色池一次选择，不按人数分支', () => {
  const withPitHag = selectAdjudicatorStrategy(library, ['3_52', '3_53'])
  assert.equal(withPitHag.roleAdvice.length, 4)
  assert.match(withPitHag.roleAdvice.join('\n'), /终局例外/)
  assert.match(withPitHag.roleAdvice.join('\n'), /3–4 名存活非旅行者/)
  assert.match(withPitHag.drunkPoison, /有利于邪恶/)
  assert.match(withPitHag.bluffs, /容易冒充/)
  const withoutPitHag = selectAdjudicatorStrategy(library, ['3_53'])
  assert.deepEqual(withoutPitHag.roleAdvice, [])
})

test('真实资产已补齐今轮涉及角色的玩家建议，且不把酒鬼疯子真实身份写进玩家建议', () => {
  const requested = ['3_63', '3_64', '3_50', '3_52', '3_53', '3_72', '3_48', '3_65', '3_62', '3_61', '3_55', '3_51', '2_30', '1_2', '3_71', '1_12']
  for (const id of requested) assert((library.player.roleAdvice?.[id]?.length ?? 0) > 0, `缺少角色建议 ${id}`)
  assert.equal(library.player.roleAdvice?.['1_8'], undefined, '酒鬼不拿会揭示真实身份的建议')
  assert.equal(library.player.roleAdvice?.['2_31'], undefined, '疯子按感知恶魔处理，不拿疯子真实身份建议')

  const philosopher = selectPlayerStrategy(library, '3_63')
  assert.match(philosopher.roleAdvice?.['3_63']?.join('\n') ?? '', /队伍缺什么信息/)
  const pitHag = selectPlayerStrategy(library, '3_52')
  assert.match(pitHag.roleAdvice?.['3_52']?.join('\n') ?? '', /换角不改阵营/)
  assert.equal(JSON.stringify(philosopher.roleAdvice), JSON.stringify({ '3_63': library.player.roleAdvice?.['3_63'] }))
  assert.equal(JSON.stringify(pitHag.roleAdvice).includes('队伍缺什么信息'), false)
})

test('角色建议只随本席感知角色输入，其他角色建议不注入玩家', () => {
  const libraryWithAdvice = readStrategyLibrary({
    ...raw,
    player: { ...(raw.player as object), roleAdvice: { '3_53': ['不应出现'], '3_52': ['潜行建议'] } },
  })
  const chosen = selectPlayerStrategy(libraryWithAdvice, '3_52')
  assert.deepEqual(chosen.roleAdvice, { '3_52': ['潜行建议'] })
  const other = selectPlayerStrategy(libraryWithAdvice, '3_53')
  assert.deepEqual(other.roleAdvice, { '3_53': ['不应出现'] })
  assert.equal(JSON.stringify(chosen).includes('不应出现'), false)
})
