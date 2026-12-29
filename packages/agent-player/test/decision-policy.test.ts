import assert from 'node:assert/strict'
import { test } from 'node:test'

import { readFile } from 'node:fs/promises'
import type { SeatMaterials } from '../../contracts/src/materials.ts'
import { playerDecisionGuidance, playerPollGuidance } from '../src/decision-policy.ts'
import { bindStrategyLibrary, readStrategyLibrary, selectPlayerStrategy, selectAdjudicatorStrategy } from '../src/strategy-library.ts'

const book: SeatMaterials['book'] = {
  format: 'table-book/1',
  scriptName: '合成剧本',
  rulesVersion: 'fixture/1',
  publicRules: ['公开规则'],
  winConditions: ['公开胜负'],
  roleCards: [
    { id: 'demon', name: '恶魔甲', team: '恶魔', ability: '夜晚选择一名玩家。' },
    { id: 'minion', name: '爪牙甲', team: '爪牙', ability: '夜晚选择一名玩家。' },
    { id: 'townsfolk', name: '镇民甲', team: '镇民', ability: '首夜得到一条信息。' },
  ],
}

const library = readStrategyLibrary(JSON.parse(await readFile(new URL('../../../data/rule/strategies.json', import.meta.url), 'utf8')))
const strategy = selectPlayerStrategy(library)

function materials(identity: string, openingKnowledge?: SeatMaterials['openingKnowledge']): SeatMaterials {
  const card = book.roleCards.find(role => role.id === identity)!
  return {
    book,
    identity: { roleId: card.id, name: card.name, ability: card.ability },
    strategy,
    ...(openingKnowledge ? { openingKnowledge } : {}),
  }
}

test('本席感知角色对应的玩家建议只在该角色建议段出现，其他角色建议不进入本席提示', () => {
  const philosopher = playerDecisionGuidance(1, {
    book: { ...book, roleCards: [...book.roleCards, { id: '3_63', name: '哲学家', team: '镇民', ability: '获得善良角色能力。' }] },
    identity: { roleId: '3_63', name: '哲学家', ability: '获得善良角色能力。' },
    strategy: selectPlayerStrategy(library, '3_63'),
  })
  assert.match(philosopher, /队伍缺什么信息/)
  assert.doesNotMatch(philosopher, /换角不改阵营/)
})

test('席位策略用相同权限约束保留不同协商偏好', () => {
  const instructions = [1, 2, 3].map(seat => playerDecisionGuidance(seat, { book, strategy }))
  assert.equal(new Set(instructions).size, 3)
  for (const instruction of instructions) {
    assert.match(instruction, /当前合法行动/)
    assert.match(instruction, /仍是普通发言/)
    assert.match(instruction, /先核对原话和成立条件/)
  }
  assert.equal(playerDecisionGuidance(4, { book, strategy }), instructions[0])
})

test('未传材料时仍把阵营条件策略放进现有提示，供模型按自身身份判断', () => {
  const instruction = playerDecisionGuidance(1, { book, strategy })
  assert.match(instruction, /只在首夜提供信息/)
  assert.match(instruction, /可核实/)
  assert.match(instruction, /不必先亮/)
  assert.match(instruction, /强技能/)
  assert.match(instruction, /锁定恶魔/)
  assert.match(instruction, /提线木偶/)
  assert.match(instruction, /已知队友/)
  assert.match(instruction, /不在场/)
  assert.match(instruction, /先试探/)
  assert.match(instruction, /不硬编码具体盘面/)
  assert.match(instruction, /不是强制任务/)
})

test('恶魔按感知身份和合法开局材料主动找已知队友私聊，不把名单塞进提示', () => {
  const instruction = playerDecisionGuidance(1, materials('demon', [
    { ref: 'r:1', kind: 'evil-team', data: { minions: [3] }, note: '开局得知' },
    { ref: 'r:2', kind: 'evil-bluffs', data: ['townsfolk'], note: '开局得知' },
  ]))
  assert.match(instruction, /恶魔一侧/)
  assert.match(instruction, /已知队友/)
  assert.match(instruction, /直接私聊每位已知队友/)
  assert.match(instruction, /说明自己的恶魔类型/)
  assert.match(instruction, /指定一个伪装/)
  assert.match(instruction, /统一安排伪装|统一安排/)
  assert.match(instruction, /统一/)
  assert.match(instruction, /提线木偶/)
  assert.match(instruction, /即使该角色实际不在场/)
  assert.match(instruction, /先试探/)
  assert.match(instruction, /被误导的座位/)
  assert.doesNotMatch(instruction, /townsfolk|3号|\b3\b/)
  assert.doesNotMatch(instruction, /目前只有首夜得到的信息|仅有首夜信息/)
})

test('爪牙按合法开局材料主动找恶魔核对不在场身份，不注入名单', () => {
  const instruction = playerDecisionGuidance(2, materials('minion', [
    { ref: 'r:1', kind: 'evil-team', data: { demons: [1], minions: [2] }, note: '开局得知' },
  ]))
  assert.match(instruction, /爪牙一侧/)
  assert.match(instruction, /直接私聊已知恶魔/)
  assert.match(instruction, /只报自己的角色/)
  assert.match(instruction, /接受指派/)
  assert.match(instruction, /统一策略/)
  assert.match(instruction, /提线木偶/)
  assert.doesNotMatch(instruction, /1号|2号|\b[12]\b/)
  assert.doesNotMatch(instruction, /目前只有首夜得到的信息|仅有首夜信息/)
})

test('没有当前感知身份或感知阵营时保持中性，旧开局资料只作当时记录', () => {
  const instruction = playerDecisionGuidance(2, {
    book, strategy,
    openingKnowledge: [{ ref: 'r:1', kind: 'evil-team', data: { demons: [1] }, note: '开局得知' }],
  })
  assert.doesNotMatch(instruction, /你处在恶魔一侧|你处在爪牙一侧|你处在邪恶一侧/)
  assert.match(instruction, /不知道|判断自己属于哪一侧|若属于邪恶一侧/)
  assert.match(instruction, /开局时的记录/)
  assert.match(instruction, /只作当时资料/)
  assert.doesNotMatch(instruction, /1号/)
})

test('被误导的感知恶魔没有拿到名单时只按已知信息提示，不暴露真实身份', () => {
  const instruction = playerDecisionGuidance(1, materials('demon'))
  assert.match(instruction, /恶魔一侧/)
  assert.match(instruction, /没有给出可核对的队友或伪装名单/)
  assert.match(instruction, /不要把猜测当名单/)
  assert.match(instruction, /先通过合法对话试探/)
  assert.doesNotMatch(instruction, /疯子|善良一侧|实际是|首夜得到的信息，到了首个白天/)
})

test('善良按首夜信息、强技能保护与较准锁定恶魔例外提示，不强行公开', () => {
  const instruction = playerDecisionGuidance(3, materials('townsfolk'))
  assert.match(instruction, /善良一侧/)
  assert.match(instruction, /只在首夜提供信息/)
  assert.match(instruction, /首个白天/)
  assert.match(instruction, /可核实/)
  assert.match(instruction, /私下说明/)
  assert.match(instruction, /不必先亮明身份/)
  assert.match(instruction, /强/)
  assert.match(instruction, /保护身份和关键细节/)
  assert.match(instruction, /较准确地锁定恶魔/)
  assert.match(instruction, /不预设本局有哪些角色/)
  assert.match(instruction, /被规则误导的座位/)
  assert.doesNotMatch(instruction, /提线木偶|已知恶魔|不在场/)
})

test('evil-team 只有非空有效席位才称已知队友或恶魔，空名单不冒充', () => {
  const demon = playerDecisionGuidance(1, materials('demon', [
    { ref: 'r:1', kind: 'evil-team', data: { minions: [] }, note: '开局得知' },
  ]))
  assert.doesNotMatch(demon, /直接私聊每位已知队友/)
  assert.match(demon, /没有给出可核对的队友或伪装名单/)

  const minion = playerDecisionGuidance(2, materials('minion', [
    { ref: 'r:1', kind: 'evil-team', data: { demons: [], minions: [2] }, note: '开局得知' },
  ]))
  assert.doesNotMatch(minion, /已知恶魔/)
  assert.match(minion, /没有给出可核对的恶魔或不在场名单/)

  const knownDemon = playerDecisionGuidance(2, materials('minion', [
    { ref: 'r:1', kind: 'evil-team', data: { demons: [1], minions: [2] }, note: '开局得知' },
  ]))
  assert.match(knownDemon, /已知恶魔/)
})

test('开局知识不覆盖当前感知角色或感知阵营，缺少感知阵营时才按感知角色判断', () => {
  const goodWithStaleOpening = playerDecisionGuidance(1, materials('townsfolk', [
    { ref: 'r:1', kind: 'evil-team', data: { demons: [1] }, note: '开局得知' },
    { ref: 'r:2', kind: 'evil-bluffs', data: ['townsfolk'], note: '开局得知' },
  ]))
  assert.match(goodWithStaleOpening, /善良一侧/)
  assert.doesNotMatch(goodWithStaleOpening, /恶魔一侧|已知恶魔|已知队友|提线木偶/)

  const evilAlignmentWithGoodRole = playerDecisionGuidance(1, {
    ...materials('townsfolk'),
    perceivedAlignment: 'evil',
  })
  assert.match(evilAlignmentWithGoodRole, /邪恶一侧/)
  assert.match(evilAlignmentWithGoodRole, /没有给出可核对的队友或伪装名单/)

  const goodAlignmentOverrides = playerDecisionGuidance(1, {
    ...materials('demon'),
    perceivedAlignment: 'good',
  })
  assert.match(goodAlignmentOverrides, /善良一侧/)
  assert.doesNotMatch(goodAlignmentOverrides, /恶魔一侧|已知队友/)
})
