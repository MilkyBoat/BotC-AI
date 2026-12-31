import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { parseScriptJson } from '../../script-format/src/index.ts'
import type { RuleViewer } from '../../contracts/src/rules.ts'
import { createMechanismModule, mechanismScriptDigest } from '../src/mechanism-rules.ts'
import { readRoleLibrary, rulesForScript } from '../src/role-library.ts'
import type { Expression, Step } from '../src/mechanism-schema.ts'
import { RuleMatch } from '../src/rule-match.ts'

const library = readRoleLibrary(JSON.parse(await readFile(new URL('../../../data/rule/roles.json', import.meta.url), 'utf8')))
const parsed = parseScriptJson(await readFile(new URL('../../../data/script/%23暗流涌动.json', import.meta.url), 'utf8'))
assert(parsed.ok)
const script = parsed.document
const fn = (fn: typeof import('../src/mechanism-schema.ts').operations[number],
  ...args: Expression[]): Expression => ({ fn, args })
const get = (key: string): Expression => fn('get', key)
const set = (key: string, value: Expression): Step => ({ op: 'set', key, value })
const call = (flow: string): Step => ({ op: 'call', flow })
const damage = (target: number, cause = 'demon', source = 1): Step[] => [
  set('victim', target), set('deathCause', cause), set('deathActor', source), call('eliminate'),
]

function scenario(deal: string[], steps: Step[]) {
  const rules = structuredClone(rulesForScript(library, script))
  rules.game.flows.find(flow => flow.id === 'start')!.steps = steps
  const module = createMechanismModule(rules, deal)
  const result = RuleMatch.start({ script, seats: deal.map((_, index) => index + 1), binding: module.binding, module }, 0)
  assert(result.ok, JSON.stringify(result.coverage))
  let now = 0
  const choose = (owner: RuleViewer, id: string) => {
    const view = result.match.view(owner, now)
    const window = view.windows.find(window => window.candidates.some(candidate => candidate.id === id))
    assert(window, `操作者 ${owner} 缺少选项 ${id}`)
    assert(result.match.dispatch(owner, { requestId: `interaction-${++now}`, epoch: view.epoch,
      action: { type: 'rule.choose', windowId: window.id, candidateId: id } }, now).ok)
  }
  const effects = (owner: RuleViewer = 'moderator') => result.match.view(owner, now).events.flatMap(event =>
    event.data.type === 'rule.effect' ? [event.data] : [])
  return { match: result.match, choose, effects }
}

const emit = (kind: string, data: Expression): Step => ({ op: 'emit', audience: ['moderator'], kind, data })
const idle = ['1_19', '1_22', '1_21']

test('official library preserves all three source scripts and declares every role mechanism', async () => {
  assert.equal(library.roles.length, 87)
  for (const file of ['#暗流涌动.json', '#黯月初升.json', '#梦殒春宵.json']) {
    const parsed = parseScriptJson(await readFile(new URL(`../../../data/script/${encodeURIComponent(file)}`, import.meta.url), 'utf8'))
    assert(parsed.ok)
    const rules = rulesForScript(library, parsed.document)
    assert.equal(rules.roles.length, parsed.document.roles.length)
    for (const role of rules.roles) {
      assert(role.sources.some(source => source.startsWith('text:')), `角色 ${role.id} 缺少 Wiki 来源`)
      assert(role.gaps.length || Object.values(role.steps).some(steps => steps.length) ||
        ['男爵'].includes(String(library.roles.find(item => item.mechanism.id === role.id)!.definition.name)), `角色 ${role.id} 未实现且无缺项`)
    }
  }
})

test('official soldier survives demon damage but poison removes the immunity', () => {
  const game = scenario(['1_1', '1_11', ...idle], [
    ...damage(2), emit('healthy-alive', get('alive')), set('poisoned', [2]),
    ...damage(2), emit('poisoned-alive', get('alive')),
  ])
  assert.deepEqual(game.effects().find(event => event.kind === 'healthy-alive')?.data, [1, 2, 3, 4, 5])
  assert.deepEqual(game.effects().find(event => event.kind === 'poisoned-alive')?.data, [1, 3, 4, 5])
})

test('official monk protects another seat, excludes self and prevents the demon kill', () => {
  const game = scenario(['1_1', '1_15', ...idle], [set('phase', 'night'),
    { op: 'hook', hook: 'night', players: [2], track: null }, ...damage(3), emit('protected-alive', get('alive'))])
  const window = game.match.view(2, 0).windows[0]!
  assert(!window.candidates.some(candidate => candidate.id === '2'))
  game.choose(2, '3')
  assert.deepEqual(game.effects().find(event => event.kind === 'protected-alive')?.data, [1, 2, 3, 4, 5])
})

test('official saint loses only on execution death, including poisoned exception', () => {
  const healthy = scenario(['1_1', '1_6', ...idle], [...damage(2, 'execution')])
  assert.deepEqual(healthy.effects().find(event => event.kind === 'game-over')?.data, { winner: 'evil' })
  const poisoned = scenario(['1_1', '1_6', ...idle], [set('poisoned', [2]), ...damage(2, 'execution'), emit('continued', true)])
  assert(!poisoned.effects().some(event => event.kind === 'game-over'))
  assert(poisoned.effects().some(event => event.kind === 'continued'))
  const night = scenario(['1_1', '1_6', ...idle], [...damage(2), emit('continued', true)])
  assert(!night.effects().some(event => event.kind === 'game-over'))
})

test('official slayer consumes its shot and kills only a demon', () => {
  const game = scenario(['1_1', '1_12', ...idle], [set('phase', 'day'),
    { op: 'hook', hook: 'day', players: [2], track: null },
    { op: 'hook', hook: 'day', players: [2], track: null }, emit('still-alive', get('alive'))])
  const window = game.match.view(2, 0).windows[0]!
  assert(window.candidates.some(candidate => candidate.id === '3'))
  game.choose(2, '3')
  assert.deepEqual(game.effects().find(event => event.kind === 'still-alive')?.data, [1, 2, 3, 4, 5])
  const demon = scenario(['1_1', '1_12', ...idle], [set('phase', 'day'),
    { op: 'hook', hook: 'day', players: [2], track: null }])
  demon.choose(2, '1')
  assert.deepEqual(demon.effects().find(event => event.kind === 'game-over')?.data, { winner: 'good' })
})

test('official opening information stays bounded at fifteen players and private', () => {
  const deal = ['1_22', '1_21', '1_20', '1_19', '1_18', '1_16', '1_15', '1_13', '1_12', '1_11',
    '1_7', '1_6', '1_3', '1_2', '1_1']
  const game = scenario(deal, [{ op: 'hook', hook: 'firstNight', players: [1, 2, 3], track: null },
    emit('opening-complete', true)])
  for (const target of ['4', '11', '13']) {
    game.choose('moderator', target)
    game.choose('moderator', '5')
  }
  assert(game.effects().some(event => event.kind === 'opening-complete'))
  assert.equal(game.effects(1).filter(event => event.kind === 'opening-information').length, 1)
  assert.equal(game.effects(2).filter(event => event.kind === 'opening-information').length, 1)
  assert.equal(game.effects(4).filter(event => event.kind === 'opening-information').length, 0)
})

test('official slayer acts in public phase and shoots a demon', () => {
  const game = scenario(['1_1', '1_12', ...idle], [set('dayNumber', 1), set('phase', 'day'),
    set('discussionEndsAt', 100000), set('nominationsEndAt', 200000)])
  game.match.beginDayPhase('public', 1_000)
  const window = game.match.view(2, 1_000).windows.find(w => w.dayPhase === 'public')
  assert(window, '猎手在公聊阶段获得公开选择窗口')
  assert(game.match.dispatch(2, { requestId: 'shoot', epoch: 0,
    action: { type: 'rule.choose', windowId: window.id, candidateId: '1' } }, 1_100).ok)
  const publicEvents = game.match.publicView(1_100).events.flatMap(event => event.data.type === 'rule.effect' ? [event.data] : [])
  assert.deepEqual(publicEvents.find(event => event.kind === 'game-over')?.data, { winner: 'good' })
})

test('official virgin executes the nominator and cancels the ballot', () => {
  const game = scenario(['1_1', '1_13', ...idle], [set('phase', 'day'), call('day')])
  game.choose(1, '开始提名')
  game.choose(1, '跳过提名')
  game.choose(2, '跳过提名')
  game.choose(3, '2')
  assert(!game.effects().some(event => event.kind === 'ballot-opened'))
  assert(game.effects().some(event => event.kind === 'player-died' &&
    (event.data as { player: number }).player === 3))
})

test('official fang gu converts without killing the outsider or triggering their death ability', () => {
  const parsed = parseScriptJson(JSON.stringify(library.roles.filter(role => role.mechanism.id.startsWith('3_')).map(role => role.definition)))
  assert(parsed.ok)
  const rules = structuredClone(rulesForScript(library, parsed.document))
  const fangGu = rules.roles.find(role => role.id === '3_51')!
  assert.equal(fangGu.gaps.length, 0)
  const target = rules.roles.find(role => role.id === '3_58')!
  const fillers = rules.roles.filter(role => ['3_68', '3_66', '3_71'].includes(role.id))
  const selected = [fangGu, target, ...fillers]
  const isolated = parseScriptJson(JSON.stringify(selected.map(role => library.roles.find(saved => saved.mechanism.id === role.id)!.definition)))
  assert(isolated.ok)
  const testRules = { ...rules, scriptDigest: mechanismScriptDigest(isolated.document), roles: selected.map(role =>
    role.id === '3_58' ? { ...role, gaps: [], steps: { ...role.steps, death: [emit('target-died', true)] } } : role) }
  testRules.game.flows.find(flow => flow.id === 'start')!.steps = [set('phase', 'night'), set('dayNumber', 2),
    { op: 'hook', hook: 'night', players: [1], track: null }, emit('after-jump', fn('record',
      [['alive', get('alive')], ['role', fn('role', 2)], ['alignment', fn('alignment', 2)]]))]
  const module = createMechanismModule(testRules, selected.map(role => role.id))
  const result = RuleMatch.start({ script: isolated.document, seats: [1, 2, 3, 4, 5], module, binding: module.binding }, 0)
  assert(result.ok)
  const window = result.match.view(1, 0).windows[0]!
  assert(result.match.dispatch(1, { requestId: 'fang-gu-jump', epoch: 0,
    action: { type: 'rule.choose', windowId: window.id, candidateId: '2' } }, 1).ok)
  const events = result.match.view('moderator', 1).events.flatMap(event => event.data.type === 'rule.effect' ? [event.data] : [])
  assert.deepEqual(events.find(event => event.kind === 'after-jump')?.data,
    { alive: [2, 3, 4, 5], role: '3_51', alignment: 'evil' })
  assert(!events.some(event => event.kind === 'target-died' || event.kind === 'game-over'))
})

test('official poisoned mayor does not win when the poisoner clears poison earlier at day end', () => {
  for (const reverse of [false, true]) {
    const deal = reverse ? ['1_10', '1_5', '1_1', '1_19', '1_22'] : ['1_5', '1_10', '1_1', '1_19', '1_22']
    const poisoner = reverse ? 2 : 1, mayor = reverse ? 1 : 2
    const game = scenario(deal, [set('alive', [1, 2, 3]), set('poisoned', [mayor]),
      set(`1_5:${poisoner}:target`, mayor), set('phase', 'day'), call('day'), emit('continued', true)])
    game.choose(1, '开始提名')
    for (const player of [1, 2, 3]) game.choose(player, '跳过提名')
    assert(!game.effects().some(event => event.kind === 'game-over'))
    assert(game.effects().some(event => event.kind === 'continued'))
  }
})

test('official scarlet woman inherits with five living players but not four', () => {
  const five = scenario(['1_1', '1_3', ...idle], [...damage(1, 'execution'), emit('heir-role', fn('role', 2))])
  assert.equal(five.effects().find(event => event.kind === 'heir-role')?.data, '1_1')
  assert(!five.effects().some(event => event.kind === 'game-over'))
  const four = scenario(['1_1', '1_3', ...idle.slice(0, 2)], [...damage(1, 'execution')])
  assert.deepEqual(four.effects().find(event => event.kind === 'game-over')?.data, { winner: 'good' })
})


test('官方日终处决：目标因角色免死未死亡时仍已消耗当天待处决', () => {
  // 真实《暗流涌动》规则库：2 号圣徒被处决会输；先构造 1 号圣徒被处决但被保护，验证 daySummary 不沿用旧最高票。
  const protectedGame = scenario(['1_6', '1_1', ...idle], [
    set('alive', [1, 2, 3, 4, 5]), set('phase', 'day'),
    set('executed', true), set('executedPlayer', 3), set('lastExecutedRole', '1_11'),
    set('dayOpen', false), set('topTarget', 3), set('topCount', 3), set('tied', false),
    { op: 'set', key: 'victim', value: 3 }, set('deathCause', 'execution'), set('preventDeath', true),
    emit('executed-without-death', 3),
  ])
  assert.equal(protectedGame.match.daySummary()?.pendingExecution, null, '已实际处决后不保留旧待处决')
  assert(protectedGame.match.daySummary()?.publicAlive.includes(3), '免死目标仍在公开存活中')

  // 对照：未发生处决时，最高票仍是待处决人选。
  const pendingGame = scenario(['1_6', '1_1', ...idle], [
    set('alive', [1, 2, 3, 4, 5]), set('phase', 'day'),
    set('dayOpen', true), set('executed', false), set('executedPlayer', null),
    set('topTarget', 3), set('topCount', 3), set('tied', false),
    emit('before-execution', 3),
  ])
  assert.equal(pendingGame.match.daySummary()?.pendingExecution, 3, '尚未处决时仍显示待处决人选')
})


test('official gunslinger 首个完整计票（不足半数）后可放弃，第二轮不再触发', () => {
  const script = parseScriptJson(JSON.stringify([
    library.roles.find(role => role.mechanism.id === '1_89')!.definition,
    library.roles.find(role => role.mechanism.id === '1_1')!.definition,
    library.roles.find(role => role.mechanism.id === '1_19')!.definition,
    library.roles.find(role => role.mechanism.id === '1_22')!.definition,
    library.roles.find(role => role.mechanism.id === '1_21')!.definition,
  ]))
  assert(script.ok)
  const rules = structuredClone(rulesForScript(library, script.document))
  assert.equal(rules.game.flows.find(flow => flow.id === 'nominate')!.steps.length > 0, true)
  rules.roles.find(role => role.id === '1_89')!.gaps = []
  rules.game.flows.find(flow => flow.id === 'start')!.steps = [set('phase', 'day'), call('day')]
  const module = createMechanismModule(rules, rules.roles.map(role => role.id))
  const started = RuleMatch.start({ script: script.document, seats: [1, 2, 3, 4, 5], binding: module.binding, module }, 0)
  assert(started.ok, JSON.stringify(started.coverage))
  const match = started.match
  let clock = 1_000
  let seq = 0
  const dispatch = (actor: RuleViewer, action: Record<string, unknown>) => {
    const receipt = match.dispatch(actor, { requestId: `gun-${++seq}`, epoch: 0, action } as never, clock++)
    assert(receipt.ok, JSON.stringify(receipt))
  }
  const windowFor = (actor: number, intent?: string) => {
    const window = match.view(actor, clock).windows.find(item => intent ? item.intent === intent
      : !item.intent && !item.speech)
    assert(window, `缺少 ${actor} 的 ${intent ?? '普通'} 窗口`)
    return window
  }
  const skipSpeech = (actor: number, intent: string) => {
    const window = windowFor(actor, intent)
    dispatch(actor, { type: 'rule.choose', windowId: window.id, candidateId: window.candidates[0]!.id })
  }
  const nominate = (actor: number, target: string) => {
    dispatch(actor, { type: 'rule.choose', windowId: windowFor(actor, 'nomination-turn').id, candidateId: target })
    skipSpeech(actor, 'nomination-reason')
    skipSpeech(Number(target), 'nomination-response')
  }
  const confirmAll = (yesSeats: number[]) => {
    const ballot = match.view(1, clock).windows.find(window => window.intent === 'ballot-intent')?.ballot
    assert(ballot, '回应结束后应有公开投票窗口')
    assert.equal(ballot.state, 'buffer')
    // 每个合格席位都在公开缓冲窗口内先提交意向；采样按 order 逐席 2 秒推进。
    for (const seat of ballot.order) {
      const window = windowFor(seat, 'ballot-intent')
      dispatch(seat, { type: 'rule.choose', windowId: window.id, candidateId: yesSeats.includes(seat) ? '赞成' : '反对' })
    }
    clock = ballot.samplingStartsAt! + ballot.order.length * 2_000
    match.view(1, clock)
  }
  dispatch(1, { type: 'rule.choose', windowId: windowFor(1, 'open-nominations').id, candidateId: '开始提名' })
  nominate(1, '3')
  confirmAll([4])
  const gunWindow = windowFor(1)
  assert(gunWindow.candidates.some(candidate => candidate.id === '4'), '枪手候选是首个完整计票的原始赞成者')
  dispatch(1, { type: 'rule.choose', windowId: gunWindow.id, candidateId: '放弃' })
  const firstResult = match.publicView(clock).events.findLast(event =>
    event.data.type === 'rule.effect' && event.data.kind === 'ballot-result')?.data
  const firstData = firstResult && firstResult.type === 'rule.effect' && typeof firstResult.data === 'object' && firstResult.data !== null
    ? firstResult.data as Record<string, unknown> : undefined
  assert.equal(firstData?.qualifies, false, '1 票不足 5 人的半数门槛')
  assert.equal(firstData?.votes, 1)
  nominate(2, '4')
  confirmAll([])
  assert.equal(match.publicView(clock).events.filter(event =>
    event.data.type === 'rule.effect' && event.data.kind === 'ballot-result').length, 2)
  assert(!match.view(1, clock).windows.some(window => !window.intent && !window.speech &&
    window.candidates.some(candidate => candidate.id === '放弃')), '同一天第二轮投票后枪手不能再次触发')
})
