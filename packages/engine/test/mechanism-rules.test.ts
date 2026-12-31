import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import type { RuleViewer } from '../../contracts/src/rules.ts'
import { parseScriptJson } from '../../script-format/src/index.ts'
import { createMechanismModule, mechanismScriptDigest, readBaseMechanisms, readMechanismRules } from '../src/mechanism-rules.ts'
import { hooks } from '../src/mechanism-schema.ts'
import type { Expression, MechanismRules, RoleMechanism, Step, Value } from '../src/mechanism-schema.ts'
import { RuleMatch } from '../src/rule-match.ts'

const parsed = parseScriptJson(JSON.stringify([
  { id: 'signal', name: '信使', team: 'a', ability: '首夜选择一个玩家，给他发送私有信号。' },
  { id: 'receiver', name: '接收者', team: 'b', ability: '等待信号。' },
]))
assert(parsed.ok)
const script = parsed.document
const actor: Expression = { fn: 'actor', args: [] }
const selected: Expression = { fn: 'get', args: ['selected'] }

const rules: MechanismRules = {
  format: 'mechanism-rules/1', scriptDigest: mechanismScriptDigest(script), inputs: ['script:fixture.json'],
  game: { version: 'fixture/1', contract: '先运行首夜角色规则。', flows: [{
    id: 'start', steps: [{ op: 'hook', hook: 'firstNight', players: { fn: 'players', args: [] }, track: null }],
  }] },
  roles: [{
    id: 'signal', sources: ['script:fixture.json'], assumptions: [], gaps: [],
    steps: { setup: [], night: [], day: [], dawn: [], death: [], dayEnd: [],
      beforeDeath: [], afterDeath: [], nomination: [], afterVote: [], checkWin: [], firstNight: [
      { op: 'choose', actor, save: 'selected', candidates: [2], timeoutMs: 10 },
      { op: 'if', test: { fn: 'not', args: [{ fn: 'eq', args: [selected, null] }] }, no: [],
        yes: [{ op: 'emit', kind: 'private-signal', audience: [selected], data: '收到信号' }] },
    ] },
  }, {
    id: 'receiver', sources: ['script:fixture.json'], assumptions: [], gaps: [],
    steps: { setup: [], firstNight: [], night: [], day: [], dawn: [], death: [], dayEnd: [],
      beforeDeath: [], afterDeath: [], nomination: [], afterVote: [], checkWin: [] },
  }],
}
const seats = [1, 2]

test('external JSON opens a private choice and commits its effects through the authority', () => {
  const module = createMechanismModule(JSON.parse(JSON.stringify(rules)), ['signal', 'receiver'])
  const result = RuleMatch.start({ script, seats, binding: module.binding, module }, 0)
  assert(result.ok)
  const window = result.match.view(1, 0).windows[0]!
  const command = { requestId: 'pick-player', epoch: 0,
    action: { type: 'rule.choose', windowId: window.id, candidateId: '2' } }
  assert.equal(result.match.dispatch(2, command, 1).ok, false)
  assert.equal(result.match.dispatch(1, command, 1).ok, true)
  assert.equal(result.match.view(2, 1).events.at(-1)?.data.type, 'rule.effect')
  assert.deepEqual(result.match.view(2, 1).events.at(-1)?.data,
    { type: 'rule.effect', kind: 'private-signal', data: '收到信号' })
  assert(!result.match.view(1, 1).events.some(({ data }) => data.type === 'rule.effect' && data.kind === 'private-signal'))

  const late = RuleMatch.start({ script, seats, binding: module.binding, module }, 0)
  assert(late.ok)
  assert.equal(late.match.dispatch(1, command, 10).ok, false)
  assert(!late.match.view(2, 10).events.some(({ data }) => data.type === 'rule.effect' && data.kind === 'private-signal'))
})

test('invalid operations and unresolved rules do not create an automatic match', () => {
  const invalid = { ...rules, game: { ...rules.game, flows: [{ id: 'start', steps: [{ op: 'execute' }] }] } }
  assert.throws(() => readMechanismRules(invalid), /规则 JSON 无效/)
  const incomplete = structuredClone(rules)
  incomplete.roles[0]!.gaps.push('当前资料无法确定受众')
  const module = createMechanismModule(incomplete, ['signal', 'receiver'])
  const result = RuleMatch.start({ script, seats, binding: module.binding, module }, 0)
  assert(!result.ok)
  assert(result.coverage.issues.some(issue => issue.code === 'ROLE_UNVERIFIED'))
})

const base = readBaseMechanisms(JSON.parse(await readFile(new URL('../../../data/rule/roles.json', import.meta.url), 'utf8')).game)
const expr = (fn: typeof import('../src/mechanism-schema.ts').operations[number],
  ...args: Expression[]): Expression => ({ fn, args })
const get = (key: string): Expression => expr('get', key)
const set = (key: Expression, value: Expression): Step => ({ op: 'set', key, value })
const call = (flow: string): Step => ({ op: 'call', flow })
const emit = (kind: string, data: Expression, audience: Expression = ['moderator']): Step =>
  ({ op: 'emit', kind, data, audience })
const hook = (hook: typeof hooks[number], players: Expression = expr('players')): Step =>
  ({ op: 'hook', hook, players, track: null })
const role = (id: string, steps: Partial<RoleMechanism['steps']> = {}, gaps: string[] = []): RoleMechanism => ({
  id, sources: ['script:fixture.json'], assumptions: [], gaps,
  steps: { setup: [], firstNight: [], night: [], day: [], dawn: [], death: [], dayEnd: [],
    beforeDeath: [], afterDeath: [], nomination: [], afterVote: [], checkWin: [], ...steps },
})

function fixture(definitions: { id: string; team?: string; ability?: string; firstNight?: number; otherNight?: number }[],
  roles: RoleMechanism[], deal = definitions.map(item => item.id), start?: Step[],
  controllers?: Readonly<Record<number, 'human' | 'ai'>>) {
  const parsed = parseScriptJson(JSON.stringify(definitions.map(item => ({ name: item.id, ability: '测试规则', team: 'townsfolk', ...item }))))
  assert(parsed.ok)
  const script = parsed.document
  const game = structuredClone(base)
  if (start) game.flows.find(flow => flow.id === 'start')!.steps = start
  const rules: MechanismRules = { format: 'mechanism-rules/1', scriptDigest: mechanismScriptDigest(script),
    inputs: ['script:fixture.json'], game, roles }
  const module = createMechanismModule(rules, deal)
  const result = RuleMatch.start({ script, seats: deal.map((_, index) => index + 1), binding: module.binding, module, ...(controllers ? { controllers } : {}) }, 0)
  assert(result.ok, JSON.stringify(result.coverage))
  let now = 0
  const choose = (actor: RuleViewer, candidateId: string) => {
    const view = result.match.view(actor, now)
    const window = view.windows.find(window => window.candidates.some(candidate => candidate.id === candidateId))
    assert(window, `操作者${actor}缺少选项${candidateId}`)
    const receipt = result.match.dispatch(actor, { requestId: `test-${++now}`, epoch: view.epoch,
      action: { type: 'rule.choose', windowId: window.id, candidateId } }, now)
    assert(receipt.ok, JSON.stringify(receipt))
  }
  const effects = (viewer: RuleViewer = 'moderator') => result.match.view(viewer, now).events.flatMap(({ data }) =>
    data.type === 'rule.effect' ? [data] : [])
  const effect = (kind: string, viewer: RuleViewer = 'moderator'): Value | undefined => effects(viewer).findLast(item => item.kind === kind)?.data as Value | undefined
  const advance = (at: number) => { now = at; return result.match.view(1, at) }
  const ballotResults = () => result.match.publicView(now).events.filter(({ data }) =>
    data.type === 'rule.effect' && data.kind === 'ballot-result').length
  /** 让服务端假时钟依次走到下一次计票截止，直到本轮投票完成。 */
  const finishBallot = () => {
    const before = ballotResults()
    for (let step = 0; step <= deal.length && ballotResults() === before; step++) {
      assert.equal(result.match.pendingWindow, null, '计票辅助函数不跳过任何玩家或主持行动')
      const deadline = result.match.nextDeadline
      assert(deadline !== null && deadline > now, '缺少计票截止')
      advance(deadline)
    }
    assert.equal(ballotResults(), before + 1, '本轮投票应完成一次')
  }
  return { match: result.match, choose, effects, effect, advance, finishBallot, clock: () => now }
}

const damage = (victim: Expression, cause: Expression = 'demon', source: Expression = actor): Step[] => [
  set('victim', victim), set('deathCause', cause), set('deathActor', source), call('eliminate'),
]

test('rule pools allow undealt gaps but forbid assigning an unresolved role', () => {
  const pool = [role('signal'), role('receiver'), role('unknown', {}, ['没有可执行说明'])]
  const game = fixture([{ id: 'signal' }, { id: 'receiver' }, { id: 'unknown' }], pool, ['signal', 'receiver'], [emit('pool', expr('roleIds'))])
  assert.deepEqual(game.effect('pool'), ['signal', 'receiver', 'unknown'])
  assert.throws(() => fixture([{ id: 'signal' }, { id: 'unknown' }], pool.slice(0, 1).concat(pool[2]!), ['signal'],
    [{ op: 'assign', player: 1, role: 'unknown' }]), /尚有未覆盖/)
})

test('setup runs once before identity, hiding perceived roles and keeping alignment independent', () => {
  const game = fixture([{ id: 'hidden', team: 'outsider' }, { id: 'visible' }, { id: 'demon', team: 'demon' }], [
    role('hidden', { setup: [set('perceived:1', 'visible'), set('disabled', [1]),
      set('setup-count', 1)] }), role('visible'), role('demon'),
  ], ['hidden', 'demon'], [
    emit('status', expr('record', [['role', expr('role', 1)], ['active', expr('active', 1)], ['setup', get('setup-count')]])),
    { op: 'assign', player: 2, role: 'visible' },
    emit('alignment-after-role', expr('alignment', 2)),
    { op: 'setAlignment', player: 2, alignment: 'good' }, emit('alignment-after-change', expr('alignment', 2)),
  ])
  assert.deepEqual(game.effect('status'), { role: 'hidden', active: false, setup: 1 })
  const hiddenIdentity = game.effects(1).filter(item => item.kind === 'identity')
  assert(hiddenIdentity.every(item => (item.data as Record<string, Value>).roleId === 'visible'))
  assert(game.effects().some(item => item.kind === 'identity' && (item.data as Record<string, Value>).roleId === 'hidden'))
  assert.equal(game.effect('alignment-after-role'), 'evil')
  assert.equal(game.effect('alignment-after-change'), 'good')
})

test('普通换角重置该席旧角色与目标角色的本席变量（含已用限次），不影响其他席位', () => {
  const game = fixture([{ id: 'seam' }, { id: 'other' }, { id: 'demon', team: 'demon' }],
    [role('seam'), role('other'), role('demon')], ['other', 'seam', 'demon'], [
      set('seam:1:used', true), set('other:1:used', true), set('seam:2:used', true),
      { op: 'assign', player: 1, role: 'seam' },
      emit('after', expr('record', [['seamUsed', get('seam:1:used')], ['otherUsed', get('other:1:used')],
        ['otherSeatSeamUsed', get('seam:2:used')]])),
    ])
  assert.deepEqual(game.effect('after'), { seamUsed: null, otherUsed: null, otherSeatSeamUsed: true })
})

test('generic expressions support dynamic variables, neighbors, distance and role metadata', () => {
  const definitions = Array.from({ length: 5 }, (_, i) => ({ id: `role-${i + 1}` }))
  const game = fixture(definitions, definitions.map(({ id }) => role(id)), undefined, [
    set(expr('concat', 'value:', 1), 7),
    emit('expressions', expr('record', [
      ['dynamic', get('value:1')], ['neighbors', expr('neighbors', 1, [1, 3, 4])],
      ['distance', expr('distance', 1, 5)], ['field', expr('field', expr('record', [['x', 3]]), 'x')],
      ['calculation', expr('mul', expr('sub', 8, 3), 2)], ['index', expr('indexOf', [2, 4], 4)],
      ['team', expr('roleTeam', 'role-2')], ['name', expr('roleName', 'role-2')],
      ['comparison', expr('and', expr('lt', 2, 3), expr('lte', 3, 3))],
    ])),
  ])
  assert.deepEqual(game.effect('expressions'), { dynamic: 7, neighbors: [4, 3], distance: 1, field: 3,
    calculation: 10, index: 1, team: 'townsfolk', name: 'role-2', comparison: true })
})

test('queued night actors are rechecked for death and suppression before wake tracking', () => {
  const definitions = [{ id: 'killer', team: 'demon', otherNight: 1 }, { id: 'victim', otherNight: 2 },
    { id: 'suppressed', otherNight: 3 }, { id: 'witness', otherNight: 4 }]
  const game = fixture(definitions, [
    role('killer', { night: [...damage(2), set('suppressed', [3])] }),
    role('victim', { night: [emit('dead-acted', true)] }),
    role('suppressed', { night: [emit('suppressed-acted', true)] }),
    role('witness', { night: [emit('woke', get('woke'))] }),
  ], undefined, [{ op: 'hook', hook: 'night', players: expr('players'), track: 'woke' }])
  assert.equal(game.effect('dead-acted'), undefined)
  assert.equal(game.effect('suppressed-acted'), undefined)
  assert.deepEqual(game.effect('woke'), [1, 4])
})

test('before-death protection blocks demon kills but not other ability kills', () => {
  const definitions = [{ id: 'demon', team: 'demon' }, { id: 'guard' }, { id: 'target' }, { id: 'other' }]
  const game = fixture(definitions, [role('demon'), role('guard'), role('target'), role('other')], undefined, [
    set('protected', [3]), ...damage(3), emit('after-demon', get('alive')),
    ...damage(3, 'ability'), emit('after-ability', get('alive')),
  ])
  assert.deepEqual(game.effect('after-demon'), [1, 2, 3, 4])
  assert.deepEqual(game.effect('after-ability'), [1, 2, 4])
})

test('nested deaths restore outer victim and source for the next death observer', () => {
  const definitions = [{ id: 'demon', team: 'demon' }, { id: 'first' }, { id: 'second' }, { id: 'observer' }, { id: 'other' }]
  const game = fixture(definitions, [role('demon'), role('first', { death: [...damage(3, 'ability', 2)] }), role('second'),
    role('observer', { afterDeath: [emit('observed-death', expr('record', [['victim', get('victim')], ['source', get('deathActor')]]))] }), role('other')],
  undefined, [...damage(2, 'demon', 1), emit('alive', get('alive'))])
  assert.deepEqual(game.effect('observed-death'), { victim: 2, source: 1 })
  assert.deepEqual(game.effect('alive'), [1, 4, 5])
})

test('after-death inheritance happens before ordinary victory and does not change alignment', () => {
  const definitions = [{ id: 'demon', team: 'demon' }, { id: 'heir', team: 'minion' }, { id: 'a' }, { id: 'b' }, { id: 'c' }]
  const game = fixture(definitions, [role('demon'), role('heir', { afterDeath: [
    { op: 'if', test: expr('and', expr('active', actor), expr('eq', get('deathRole'), 'demon')),
      yes: [{ op: 'assign', player: actor, role: 'demon' }], no: [] },
  ] }), role('a'), role('b'), role('c')], undefined, [...damage(1), emit('heir', expr('role', 2))])
  assert.equal(game.effect('heir'), 'demon')
  assert.equal(game.effect('game-over'), undefined)
})

test('check-win allows role blocking and evaluates good victory before two-player evil victory', () => {
  const definitions = [{ id: 'demon', team: 'demon' }, { id: 'blocker' }, { id: 'a' }, { id: 'b' }]
  const blocked = fixture(definitions, [role('demon'), role('blocker', { checkWin: [set('winBlocked', true)] }), role('a'), role('b')],
    undefined, [set('alive', [2, 3, 4]), call('check-win'), emit('continued', true)])
  assert.equal(blocked.effect('game-over'), undefined)
  assert.equal(blocked.effect('continued'), true)
  const good = fixture(definitions, definitions.map(({ id }) => role(id)), undefined, [set('alive', [2, 3]), call('check-win')])
  assert.deepEqual(good.effect('game-over'), { winner: 'good' })
})

test('half the living count puts a candidate on the block and dead voters spend exactly one vote', () => {
  const definitions = Array.from({ length: 6 }, (_, i) => ({ id: `role-${i + 1}`, team: i === 3 ? 'demon' : 'townsfolk' }))
  const game = fixture(definitions, definitions.map(({ id }) => role(id)), undefined,
    [set('alive', [1, 2, 3, 4]), set('phase', 'day'), call('day')])
  game.choose(1, '开始提名')
  game.choose(1, '3')
  for (let player = 1; player <= 6; player++) game.choose(player, player <= 2 ? '赞成' : '反对')
  game.choose(1, '跳过陈述')
  game.choose(3, '跳过回应')
  game.finishBallot()
  assert.equal((game.effect('ballot-result') as { player: number; votes: number }).votes, 2)
  game.choose(2, '4')
  for (let player = 1; player <= 6; player++) game.choose(player, player === 5 ? '赞成' : '反对')
  game.choose(2, '跳过陈述')
  game.choose(4, '跳过回应')
  game.finishBallot()
  assert.equal((game.effect('ballot-result') as { votes: number }).votes, 1)
  game.choose(3, '2')
  assert.equal(game.match.view(5, game.clock()).windows.length, 0, '赞成已消耗唯一死票')
  assert(game.match.view(6, game.clock()).windows.some(w => w.intent === 'ballot-intent'), '反对未消耗死票')
  for (const player of [1, 2, 3, 4, 6]) game.choose(player, '反对')
  game.choose(3, '跳过陈述')
  game.choose(2, '跳过回应')
  game.finishBallot()
  assert.equal((game.effect('ballot-result') as { votes: number }).votes, 0)
  game.choose(4, '跳过提名')
  assert.deepEqual(game.effect('player-executed'), { player: 3 })
})

test('白天按公开存活人数设置提名截止，过期禁止新提名并结算已开始的投票', () => {
  const definitions = [{ id: 'a' }, { id: 'b' }, { id: 'c' }, { id: 'dead' }, { id: 'demon', team: 'demon' }]
  const newMatch = () => fixture(definitions, definitions.map(({ id }) => role(id)), undefined, [
    set('alive', [1, 2, 3, 5]), set('apparentDead', [5]), set('phase', 'day'), call('day'),
  ]).match
  const match = newMatch()
  const discussionDeadline = 90_000
  const nominationDeadline = 180_000
  const before = match.view(2, 0)
  assert.deepEqual(before.events.find(({ data }) => data.type === 'rule.effect' && data.kind === 'phase')?.data,
    { type: 'rule.effect', kind: 'phase', data: { day: 0, phase: 'day', dayStartAt: 0, publicStartsAt: discussionDeadline,
      discussionEndsAt: nominationDeadline, nominationsEndAt: nominationDeadline } })
  assert.equal(match.view(1, 0).windows[0]?.expiresAt, discussionDeadline)
  const turn = match.view(1, discussionDeadline).windows[0]!
  assert.equal(turn.expiresAt, nominationDeadline)
  assert(match.dispatch(1, { epoch: 0, requestId: 'last-nomination',
    action: { type: 'rule.choose', windowId: turn.id, candidateId: '3' } }, nominationDeadline - 1).ok)
  const at = nominationDeadline + 1
  const skip = (seat: number) => {
    const window = match.view(seat, at).windows.find(item => item.input === 'speak')!
    assert(match.dispatch(seat, { epoch: 0, requestId: `skip-${seat}`,
      action: { type: 'rule.choose', windowId: window.id, candidateId: window.candidates[0]!.id } }, at).ok)
  }
  skip(1)
  skip(3)
  for (const player of [1, 2, 3, 4, 5]) {
    const intent = match.view(player, at).windows.find(item => item.intent === 'ballot-intent')
    if (!intent) continue
    assert(match.dispatch(player, { epoch: 0, requestId: `intent-${player}`,
      action: { type: 'rule.choose', windowId: intent.id, candidateId: '反对' } }, at).ok)
  }
  const ballot = match.view(1, at).windows.find(window => window.intent === 'ballot-intent')?.ballot
  assert(ballot)
  const finishAt = at + 5_000 + 2_000 * ballot.order.length
  const publicEvents = match.publicView(finishAt).events
  assert(publicEvents.some(({ data }) => data.type === 'rule.effect' && data.kind === 'ballot-result'))
  assert.equal(publicEvents.filter(({ data }) => data.type === 'rule.effect' && data.kind === 'nomination-turn').length, 1)

  const late = newMatch()
  const lateTurn = late.view(1, discussionDeadline).windows[0]!
  assert.deepEqual(late.dispatch(1, { epoch: 0, requestId: 'late',
    action: { type: 'rule.choose', windowId: lateTurn.id, candidateId: '3' } }, nominationDeadline),
  { ok: false, requestId: 'late', code: 'EXPIRED' })
})

test('nomination and after-vote hooks expose nominators and adjust valid votes', () => {
  const definitions = [{ id: 'a' }, { id: 'b' }, { id: 'c' }, { id: 'demon', team: 'demon' }]
  const game = fixture(definitions, [role('a', { nomination: [emit('nomination-data', [get('nominationActor'), get('nominationTarget')])],
    afterVote: [set('yesVotes', expr('remove', get('yesVotes'), 1))] }), role('b'), role('c'), role('demon')],
  undefined, [set('phase', 'day'), call('day')])
  game.choose(1, '开始提名')
  game.choose(1, '3')
  assert.deepEqual(game.effect('nomination-data'), [1, 3])
  for (let player = 1; player <= 4; player++) game.choose(player, player <= 2 ? '赞成' : '反对')
  game.choose(1, '跳过陈述')
  game.choose(3, '跳过回应')
  game.finishBallot()
  assert.equal((game.effect('ballot-result') as { player: number; votes: number }).votes, 1)
  assert.equal(game.match.view(1, 1_000_000).windows.length, 0); game.advance(1_000_000)
  assert(!game.match.view(2, 1_000_000).windows[0]?.candidates.some(candidate => candidate.id === '3'))
})

test('a first-nomination execution ends the day without a ballot or second execution', () => {
  const definitions = [{ id: 'nominator' }, { id: 'virgin' }, { id: 'other' }, { id: 'demon', team: 'demon' }]
  const game = fixture(definitions, [role('nominator'), role('virgin', { nomination: [
    { op: 'if', test: expr('eq', get('nominationTarget'), actor), no: [], yes: [
      set('executed', true), set('executedPlayer', get('nominationActor')),
      set('lastExecutedRole', expr('role', get('nominationActor'))),
      set('dayOpen', false), set('ballotCancelled', true), ...damage(get('nominationActor'), 'execution', actor),
      emit('immediate-execution', get('executedPlayer'), 'public'),
    ] },
  ] }), role('other'), role('demon')], undefined, [set('phase', 'day'), call('day')])
  game.choose(1, '开始提名')
  game.choose(1, '2')
  assert.equal(game.effect('immediate-execution'), 1)
  assert.equal(game.effect('ballot-opened'), undefined)
  assert.equal(game.effects().filter(item => item.kind === 'player-died').length, 1)
})

test('death hooks see execution separately from whether the victim can die', () => {
  const definitions = [{ id: 'immune' }, { id: 'observer' }, { id: 'other' }, { id: 'demon', team: 'demon' }]
  const game = fixture(definitions, [role('immune', { beforeDeath: [
    { op: 'if', test: expr('eq', get('victim'), actor), yes: [set('preventDeath', true)], no: [] },
  ] }), role('observer', { dayEnd: [emit('execution-state', [get('executed'), get('executedPlayer'), get('lastExecutedRole'), get('alive')])] }),
  role('other'), role('demon')], undefined, [set('phase', 'day'), call('day')])
  game.choose(1, '开始提名')
  game.choose(1, '跳过提名')
  game.choose(2, '1')
  for (let player = 1; player <= 4; player++) game.choose(player, '赞成')
  game.choose(2, '跳过陈述')
  game.choose(1, '跳过回应')
  game.finishBallot()
  game.choose(3, '跳过提名')
  game.choose(4, '跳过提名')
  assert.deepEqual(game.effect('execution-state'), [true, 1, 'immune', [1, 2, 3, 4]])
  assert.equal(game.effect('player-died'), undefined)
})

test('星号只限制全局首夜的夜间技能，保留开局设置和后续夜晚', () => {
  const game = fixture([
    { id: 'marked', team: 'demon', ability: '每个夜晚*，你可以选择一名玩家。' },
    { id: 'observer', ability: '首夜，获知一个公开数字。' }, { id: 'a' }, { id: 'b' },
  ], [
    role('marked', {
      setup: [emit('setup-kept', true)], firstNight: [emit('invalid-first-night', true)],
      night: [emit('marked-night', get('dayNumber'))],
    }), role('observer', { firstNight: [emit('observer-night', get('dayNumber'))] }), role('a'), role('b'),
  ], undefined, [call('night'), call('night')])
  assert.equal(game.effect('setup-kept'), true)
  assert.equal(game.effect('invalid-first-night'), undefined)
  assert.equal(game.effect('observer-night'), 1)
  assert.equal(game.effect('marked-night'), 2)
})

test('seven-player evil setup shares teammates and three undealt bluffs only privately', () => {
  const definitions = Array.from({ length: 10 }, (_, i) => ({ id: `role-${i + 1}`,
    team: i === 5 ? 'minion' : i === 6 ? 'demon' : 'townsfolk' }))
  const game = fixture(definitions, definitions.map(({ id }) => role(id)),
    definitions.slice(0, 7).map(({ id }) => id), [call('minion-info'), call('demon-info')])
  assert.deepEqual(game.effect('evil-team', 6), { demons: [7], minions: [6] })
  assert.deepEqual(game.effect('evil-team', 7), { minions: [6] })
  // 伪装改为私密主持逐次选择，候选只含未发牌的善良角色，不含发牌角色和固定角色 ID 表。
  for (const seat of [1, 2, 3, 4, 5, 6, 7]) assert.equal(game.match.view(seat, 0).windows.length, 0)
  const remaining = ['role-8', 'role-9', 'role-10']
  for (let pick = 0; pick < 3; pick++) {
    const window = game.match.pendingWindow!
    assert.equal(window.actor, 'moderator')
    assert.equal(window.adjudication, undefined)
    assert.deepEqual(window.candidates.map(candidate => candidate.id), remaining,
      '候选应只含当前未发牌的善良角色并排除已选角色')
    const chosen = remaining.shift()!
    game.choose('moderator', chosen)
  }
  assert.deepEqual(game.effect('evil-bluffs', 7), ['role-8', 'role-9', 'role-10'])
  assert.equal(game.effect('evil-team', 1), undefined)
  assert.equal(game.effect('evil-bluffs', 6), undefined)
})

test('官方首夜按锚点顺序注入爪牙信息与恶魔信息，且角色缺场时同样执行', () => {
  // 缺场角色也不影响：没有哲学家和疯子，两条信息流仍按官方首夜锚点先于角色技能执行。
  const definitions = [
    { id: 'role-clock', name: '钟表匠', team: 'townsfolk', firstNight: 40 },
    { id: 'role-twin', name: '镜像双子', team: 'minion', firstNight: 23 },
    { id: 'role-demon', name: '涡流', team: 'demon' },
    { id: 'role-a', name: '镇民甲', team: 'townsfolk' },
    { id: 'role-b', name: '镇民乙', team: 'townsfolk' },
    { id: 'role-c', name: '爪牙丙', team: 'minion' },
    { id: 'role-d', name: '镇民丁', team: 'townsfolk' },
    { id: 'role-x', name: '未在场甲', team: 'townsfolk' },
    { id: 'role-y', name: '未在场乙', team: 'townsfolk' },
    { id: 'role-z', name: '未在场丙', team: 'outsider' },
  ]
  const dealt = definitions.slice(0, 7)
  const game = fixture(definitions, definitions.map(({ id }) => ({
    ...role(id, id === 'role-clock' || id === 'role-twin' ? { firstNight: [emit('first-night-acted', id)] } : {}),
  })), dealt.map(({ id }) => id), [set('dayNumber', 1), set('phase', 'night'),
    { op: 'hook', hook: 'firstNight', players: expr('players'), track: 'woke' }])
  // 伪装由私密主持逐次选择三名不在场善良角色；公开主持/玩家看不到候选。
  for (let pick = 0; pick < 3; pick++) {
    const window = game.match.pendingWindow!
    assert.equal(window.actor, 'moderator')
    assert.equal(window.adjudication, undefined)
    assert(window.candidates.every(candidate => ['role-x', 'role-y', 'role-z'].includes(candidate.id)))
    game.choose('moderator', window.candidates[0]!.id)
  }
  const order = game.effects().map(item => item.kind === 'first-night-acted' ? String(item.data) : item.kind)
  const minion = order.indexOf('evil-team')
  const bluff = order.indexOf('evil-bluffs')
  assert(minion >= 0 && bluff > minion, `应发出爪牙信息与恶魔信息：${JSON.stringify(order)}`)
  assert(order.indexOf('role-twin') > bluff && order.indexOf('role-clock') > order.indexOf('role-twin'),
    `锚点信息先于角色首夜技能，且技能按顺位执行：${JSON.stringify(order)}`)
  // 三个未在场善良角色只给恶魔，镇民看不到。
  const issued = game.effect('evil-bluffs')
  assert(Array.isArray(issued) && issued.length === 3, `应给出三个不在场善良角色：${JSON.stringify(issued)}`)
  assert.equal(game.effect('evil-bluffs', 1), undefined, '镇民收不到恶魔伪装')
})


test('redirected deaths recheck new target protection and dead targets consume no defense', () => {
  const definitions = [{ id: 'demon', team: 'demon' }, { id: 'soldier' }, { id: 'mayor' }, { id: 'other' }, { id: 'dead' }]
  const game = fixture(definitions, [role('demon'), role('soldier', { beforeDeath: [
    { op: 'if', test: expr('and', expr('eq', get('victim'), actor), expr('active', actor)),
      yes: [set('preventDeath', true)], no: [] },
  ] }), role('mayor', { beforeDeath: [
    { op: 'if', test: expr('eq', get('victim'), actor), yes: [set('victim', 2)], no: [] },
  ] }), role('other'), role('dead', { beforeDeath: [emit('defense-consumed', true)] })],
  undefined, [set('alive', [1, 2, 3, 4]), ...damage(3), emit('survivors', get('alive')),
    ...damage(5), emit('after-dead-attempt', get('alive'))])
  assert.deepEqual(game.effect('survivors'), [1, 2, 3, 4])
  assert.deepEqual(game.effect('after-dead-attempt'), [1, 2, 3, 4])
  assert.equal(game.effects().filter(item => item.kind === 'defense-consumed').length, 2)
})

test('protected victims bypass death redirects and other passive death effects', () => {
  const definitions = [{ id: 'demon', team: 'demon' }, { id: 'protected' }, { id: 'other' }, { id: 'fourth' }]
  const game = fixture(definitions, [role('demon'), role('protected', { beforeDeath: [
    { op: 'if', test: expr('eq', get('victim'), actor), yes: [set('victim', 3)], no: [] },
  ] }), role('other'), role('fourth')], undefined,
    [set('protected', [2]), ...damage(2), emit('alive', get('alive'))])
  assert.deepEqual(game.effect('alive'), [1, 2, 3, 4])
})

test('模拟感知角色在 if/loop/each/call 子步骤中也不能改真实盘面或公开信息', () => {
  const definitions = [{ id: 'drunk', team: 'townsfolk' }, { id: 'demon', team: 'demon' },
    { id: 'other' }, { id: 'last' }, { id: 'fifth' }]
  const simulatedRole: RoleMechanism = { ...role('drunk', {
    night: [
      { op: 'if', test: true, yes: [
        set('alive', [1]),
        { op: 'each', items: [2, 3], save: 'v', steps: [set('poisoned', [get('v')])] },
        { op: 'loop', test: false, steps: [set('nightDeaths', [4])] },
        call('forged-flow'),
        emit('fake-nested', 'moderator-visible', [2]),
      ], no: [] },
    ],
  }), simulatePerceived: { preservePerceived: true, noOwnEffect: true } }
  const build = (withFlow: boolean) => {
    const parsed = parseScriptJson(JSON.stringify(definitions.map(item => ({ name: item.id, ability: '测试规则', team: 'townsfolk', ...item }))))
    assert(parsed.ok)
    const game = structuredClone(base)
    game.flows = game.flows.filter(flow => flow.id !== 'forged-flow')
    if (withFlow) game.flows.push({ id: 'forged-flow', steps: [set('woke', [1, 2, 3]), emit('forged-public', true, 'public')] })
    game.flows.find(flow => flow.id === 'start')!.steps = [set('perceived:1', 'drunk'), hook('night')]
    const module = createMechanismModule({
      format: 'mechanism-rules/1', scriptDigest: mechanismScriptDigest(parsed.document), inputs: ['script:fixture.json'],
      game, roles: [simulatedRole, role('demon'), role('other'), role('last'), role('fifth')],
    }, definitions.map(item => item.id))
    return RuleMatch.start({ script: parsed.document, seats: [1, 2, 3, 4, 5], binding: module.binding, module }, 0)
  }
  const started = build(true)
  assert(started.ok)
  const events = started.match.view('moderator', 0).events.flatMap(({ data }) => data.type === 'rule.effect' ? [data] : [])
  assert(events.some(event => event.kind === 'fake-nested'), 'if 子步骤仍按模拟记录事件')
  assert(events.some(event => event.kind === 'forged-public'), 'call 子步骤的模拟事件只对主持/本席可见')
  const publicEvents = started.match.publicView(0).events.flatMap(({ data }) => data.type === 'rule.effect' ? [data] : [])
  assert.equal(publicEvents.some(event => event.kind === 'forged-public'), false, 'call 子步骤不会公开泄露')
  const otherSeatEvents = started.match.view(2, 0).events.flatMap(({ data }) => data.type === 'rule.effect' ? [data] : [])
  assert.equal(otherSeatEvents.some(event => event.kind === 'forged-public' || event.kind === 'fake-nested'), false, '其他席位收不到模拟信息')
  const grimoire = started.match.grimoireSnapshot() as { players: { seat: number; alive: boolean; statuses: string[] }[]; context?: unknown }
  assert.deepEqual(grimoire.players.filter(player => player.alive).map(player => player.seat), [1, 2, 3, 4, 5],
    'if/loop 子步骤不能真的改变存活')
  assert.equal(grimoire.players.some(player => player.statuses.includes('poisoned')), false, 'each 子步骤不能真的中毒')
  assert.equal(JSON.stringify(grimoire).includes('forged-public'), false)
})

test('setup 规则定义只能静默准备：禁止玩家选择、向玩家发信及投票钩子', () => {
  const invalid = structuredClone(rules)
  invalid.roles[0]!.steps.setup = [{ op: 'choose', actor, candidates: ['a', 'b'], save: 'pick', timeoutMs: 10 }]
  assert.throws(() => readMechanismRules(invalid), /setup 阶段只能由主持静默准备/)
  invalid.roles[0]!.steps.setup = [emit('leak', '开局信息', [2])]
  assert.throws(() => readMechanismRules(invalid), /setup 阶段只能由主持静默准备/)
  invalid.roles[0]!.steps.setup = [{ op: 'hook', hook: 'setup', players: expr('players'), track: null }]
  assert.throws(() => readMechanismRules(invalid), /setup 阶段只能由主持静默准备/)
  invalid.roles[0]!.steps.setup = [emit('moderator-only', true)]
  assert.doesNotThrow(() => readMechanismRules(invalid))
})

test('setup 裁定窗口只允许静默魔典准备，拒绝 ask、唤醒、处决和发给玩家的消息', () => {
  const definitions = [{ id: 'demon', team: 'demon', ability: '先准备再进入对局。' }, { id: 'target' }, { id: 'other' }]
  const adjudicated: RoleMechanism = {
    ...role('demon'), adjudication: { rules: '开局由说书人在魔典静默准备。', hooks: ['setup'], reminders: [] },
  }
  const game = fixture(definitions, [adjudicated, role('target'), role('other')],
    undefined, [emit('started', true), { op: 'choose', actor: 'moderator', candidates: ['继续'], save: 'continued', timeoutMs: 600_000 }])
  const window = game.match.view('moderator', 0).windows[0]!
  assert.equal(window.adjudication?.hook, 'setup')
  const source = adjudicated.sources[0]!
  const attempt = (tools: unknown[]) => game.match.dispatch('moderator', { requestId: `setup-${tools.length}`, epoch: 0,
    action: { type: 'rule.adjudicate', windowId: window.id,
      ruling: { mode: 'normal', reason: '校验 setup 静默守卫。', sources: [source], tools } } }, 0)
  const ask = attempt([{ op: 'ask', target: 3, candidates: ['2'], question: '请选择目标' }])
  assert.equal(ask.ok, false)
  assert(ask.ok === false && ask.code === 'NOT_ALLOWED')
  for (const tools of [
    [{ op: 'message', audience: [3], text: '你获得信息' }],
    [{ op: 'message', audience: 'public', text: '公开准备' }],
    [{ op: 'wake', target: 3, awake: true }],
    [{ op: 'kill', target: 3, cause: 'ability' }],
    [{ op: 'win', winner: 'evil' }],
    [{ op: 'schedule', target: 3, hook: 'night' }],
    [{ op: 'role', target: 2, roleId: 'other' }],
    [{ op: 'alignment', target: 2, alignment: 'evil' }],
    [{ op: 'revive', target: 3, resetAbility: false }],
  ]) {
    const rejected = attempt(tools)
    assert.equal(rejected.ok, false, JSON.stringify(tools))
    assert(rejected.ok === false && rejected.code === 'NOT_ALLOWED')
  }
  assert(!window.adjudication?.allowedOps?.some(op => op === 'role' || op === 'alignment'), '客户端也不应收到按座改发工具')
  assert.equal(game.match.view('moderator', 0).windows[0]?.id, window.id, '被拒绝的准备不关闭窗口')
  const accepted = attempt([{ op: 'mark', id: 'setup-mark', target: 2, label: '准备标记', value: 1, expires: null }])
  assert(accepted.ok, JSON.stringify(accepted))
  assert(game.effects().some(event => event.kind === 'setup-mark') === false, '标记不冒充公开播报')
  const marks = (game.match.view('moderator', 0).grimoire as { marks: { id: string }[] }).marks
  assert(marks.some(mark => mark.id === 'setup-mark'))
  assert.equal(game.match.view(3, 0).windows.length, 0, 'setup 不向玩家开窗')
})

test('invalid expression arity and variable keys fail at the rule boundary', () => {
  const invalid = structuredClone(rules)
  invalid.game.flows[0]!.steps = [set('wrong', expr('at', [1]))]
  assert.throws(() => readMechanismRules(invalid), /参数数量无效/)
  invalid.game.flows[0]!.steps = [set('', 1)]
  assert.throws(() => readMechanismRules(invalid), /状态变量键/)
})

test('日终已处决后清空待处决；即使免死未死亡也不再保留原最高票', () => {
  // 真实引擎日终：1 号被最高票选中；免疫/免死钩子阻止死亡，但 executed 已记录。
  const definitions = [{ id: 'voter', team: 'townsfolk' }, { id: 'protected', team: 'townsfolk' }, { id: 'demon', team: 'demon' }]
  const game = fixture(definitions, [
    role('voter'), role('protected', { beforeDeath: [{ op: 'set', key: 'preventDeath', value: true }] }), role('demon'),
  ], undefined, [set('alive', [1, 2, 3]), set('phase', 'day'), call('day')])
  game.choose(1, '开始提名')
  game.choose(1, '2')
  for (const player of [1, 2, 3]) game.choose(player, '赞成')
  game.choose(1, '跳过陈述')
  game.choose(2, '跳过回应')
  game.finishBallot()
  game.choose(2, '跳过提名')
  game.choose(3, '跳过提名')
  // 仍在日终流程中（等待 dayEnd 裁定窗口）时，引擎已发出 player-executed 且 executed=true，待处决应立即清空。
  assert.deepEqual(game.effect('player-executed'), { player: 2 })
  assert.equal(game.match.daySummary()?.pendingExecution, null, '已处决即便免死未死亡也不再待处决')
  assert.deepEqual(game.match.daySummary()?.publicAlive, [1, 2, 3], '免死者仍在公开存活中')
  assert.deepEqual(game.effect('player-died'), undefined, '未实际死亡')
  assert.equal(game.match.daySummary()?.dayOpen, false, '实际处决即关闭当天，即使免死未死亡')
  assert.equal(game.match.daySummary()?.executedPlayer, 2, '当天实际处决的席位来自引擎')
})

test('正式提名即开放真人提前票，双方陈述后固定5秒再顺时针每席2秒采样并触发一次afterVote', () => {
  const definitions = Array.from({ length: 6 }, (_, i) => ({ id: `role-${i + 1}`, team: i === 4 ? 'demon' : 'townsfolk' }))
  const game = fixture(definitions, definitions.map(({ id }, index) => index === 0
    ? role(id, { afterVote: [emit('after-vote', get('yesVotes'))] }) : role(id)), undefined,
  [set('phase', 'day'), call('day')], { 3: 'ai', 4: 'ai' })
  game.choose(1, '开始提名')
  game.choose(1, '3')
  const nominationAt = game.clock()
  const humanIntent = game.match.view(5, nominationAt).windows.find(w => w.intent === 'ballot-intent')
  assert(humanIntent, '正式提名起真人立刻拿到投票窗口，等待双方发言期间不消失')
  assert.equal(humanIntent.ballot?.state, 'statements')
  assert.equal(game.match.view(5, nominationAt).windows.some(w => w.intent === 'ballot-confirm'), false)
  const responsible = game.match.view(1, 4).windows.find(w => w.intent === 'nomination-reason')!
  assert(responsible)
  assert.equal(responsible.expiresAt, nominationAt + 120_000)
  assert.equal(humanIntent.expiresAt, responsible.expiresAt)
  assert.equal(game.match.view(4, 4).windows.length, 0, 'AI 未获得提前投票窗')
  assert(game.match.dispatch(1, { requestId: 'reason', epoch: 0,
    action: { type: 'rule.speak', windowId: responsible.id, text: '他发言前后矛盾。' } }, 4).ok)
  const response = game.match.view(3, 4).windows.find(w => w.intent === 'nomination-response')!
  assert.equal(response.ballotId, humanIntent.ballotId)
  assert.equal(response.expiresAt, 4 + 30_000)
  const duringResponse = game.match.view(5, 4).windows.find(w => w.intent === 'ballot-intent')!
  assert.equal(duringResponse.id, humanIntent.id)
  assert.equal(duringResponse.expiresAt, response.expiresAt)
  assert.equal(game.match.view(4, 4).windows.length, 0)
  assert.equal(responsible.ballotId, humanIntent.ballotId)
  assert(game.match.dispatch(3, { requestId: 'response', epoch: 0,
    action: { type: 'rule.speak', windowId: response.id, text: '我昨晚确实在场。' } }, 5).ok)

  const responseEnd = 5
  // 固定 5 秒缓冲，从目标下家 4 号顺时针每席 2 秒。
  const order = [4, 5, 6, 1, 2, 3]
  for (const [seat, choice] of [[4, '赞成'], [5, '赞成'], [6, '赞成'], [1, '反对'], [2, '反对'], [3, '反对']] as const) {
    const intent = game.match.view(seat, 6).windows.find(w => w.intent === 'ballot-intent')!
    assert(intent, `${seat} 号应有可改票意向窗`)
    assert.equal(intent.ballotId, humanIntent.ballotId)
    assert.equal(intent.ballot?.order.join(','), order.join(','), '顺序从被提名人下席开始、目标最后')
    const receipt = game.match.dispatch(seat, { requestId: `intent-${seat}`, epoch: 0,
      action: { type: 'rule.choose', windowId: intent.id, candidateId: choice } }, 6)
    assert(receipt.ok, JSON.stringify(receipt))
  }
  const beforeGrace = game.match.publicView(responseEnd + 4_999).events.flatMap(({ data }) => data.type === 'rule.effect' ? [data] : [])
  assert.equal(beforeGrace.some(item => item.kind === 'ballot-result'), false)
  assert.equal(beforeGrace.some(item => item.kind === 'ballot-confirm'), false)

  const bufferView = game.match.view(5, responseEnd + 5_000)
  const sampling = bufferView.windows.find(w => w.intent === 'ballot-intent')!
  assert(sampling, '缓冲结束、首席采样前仍可改票')
  assert.equal(sampling.ballot?.state, 'sampling')
  assert.equal(sampling.ballot?.currentSeat, 4)
  assert.equal(sampling.ballot?.currentDeadline, responseEnd + 7_000)
  const afterGrace = game.match.publicView(responseEnd + 5_000).events.flatMap(({ data }) => data.type === 'rule.effect' ? [data] : [])
  assert.equal(afterGrace.some(item => item.kind === 'ballot-confirm'), false, '进入采样区不等于立即锁票')
  assert.equal(afterGrace.some(item => item.kind === 'ballot-result'), false)

  // 此前提交的提前票在各自到点时直接锁定，不重开 ballot-confirm 窗口。
  const firstIntent = game.match.view(4, responseEnd + 6_999).windows.find(w => w.intent === 'ballot-intent')!
  const sampled4 = game.match.publicView(responseEnd + 7_000).events.flatMap(({ data }) => data.type === 'rule.effect' ? [data] : [])
  const confirm4 = sampled4.filter(item => item.kind === 'ballot-confirm')
  assert.equal(confirm4.length, 1)
  assert.deepEqual(confirm4[0]!.data, { ballotId: humanIntent.ballotId, seat: 4, target: 3, choice: '赞成', status: 'chosen', sampledAt: responseEnd + 7_000 })
  assert.equal(game.match.view(4, responseEnd + 7_001).windows.some(w => w.intent === 'ballot-intent' || w.intent === 'ballot-confirm'), false)
  const locked = game.match.dispatch(4, { requestId: 'late-change-4', epoch: 0,
    action: { type: 'rule.choose', windowId: firstIntent.id, candidateId: '反对' } }, responseEnd + 7_001)
  assert.equal(locked.ok, false, '已采样席位不能改票')
  assert.equal(game.match.publicView(responseEnd + 13_000).events.flatMap(({ data }) => data.type === 'rule.effect' ? [data] : []).filter(item => item.kind === 'ballot-confirm').length, 4)

  const finalView = game.match.publicView(responseEnd + 17_000)
  const after = finalView.events.flatMap(({ data }) => data.type === 'rule.effect' ? [data] : [])
  const result = after.find(item => item.kind === 'ballot-result')?.data as Record<string, unknown>
  assert.equal(result.votes, 3)
  assert.equal(result.threshold, 3)
  assert.equal(result.qualifies, true)
  assert.equal(result.status, 'highest')
  assert.equal(after.filter(item => item.kind === 'nomination-response').length, 1)
  assert.equal(after.filter(item => item.kind === 'ballot-confirm').length, 6)
  assert.equal(after.filter(item => item.kind === 'ballot-intent').length, 6)
  assert.equal(after.filter(item => item.kind === 'ballot-result').length, 1)
  assert.deepEqual(after.filter(item => item.kind === 'ballot-confirm').map(item => (item.data as { seat: number }).seat), order)
  assert(!after.some(item => item.kind === 'after-vote'), '私密钩子记录不进入公开流')
  const afterVote = game.match.view('moderator', responseEnd + 17_000).events.flatMap(({ data }) =>
    data.type === 'rule.effect' && data.kind === 'after-vote' ? [data] : [])
  assert.equal(afterVote.length, 1, '完整采样结束后 afterVote 只触发一次')
  assert.deepEqual(afterVote[0]!.data, [4, 5, 6])
})

test('未提交的提前票不在缓冲与采样前确认，轮到座次才写未提交且不新开确认窗口', () => {
  const definitions = Array.from({ length: 6 }, (_, i) => ({ id: `role-${i + 1}`, team: i === 4 ? 'demon' : 'townsfolk' }))
  const game = fixture(definitions, definitions.map(({ id }) => role(id)), undefined,
    [set('phase', 'day'), call('day')])
  game.choose(1, '开始提名')
  game.choose(1, '3')
  const reason = game.match.view(1, 4).windows.find(w => w.intent === 'nomination-reason')!
  assert(game.match.dispatch(1, { requestId: 'r', epoch: 0, action: { type: 'rule.speak', windowId: reason.id, text: '理由' } }, 4).ok)
  const response = game.match.view(3, 4).windows.find(w => w.intent === 'nomination-response')!
  assert(game.match.dispatch(3, { requestId: 's', epoch: 0, action: { type: 'rule.speak', windowId: response.id, text: '回应' } }, 5).ok)
  const responseEnd = 5
  const intent = game.match.view(4, responseEnd).windows.find(w => w.intent === 'ballot-intent')!
  assert(game.match.failWindow(4, intent.id, 6))
  assert.equal(game.match.publicView(6).events.some(({ data }) => data.type === 'rule.effect' && data.kind === 'ballot-confirm'), false,
    '未提交不立即发公屏确认')
  assert.equal(game.match.publicView(responseEnd + 4_999).events.some(({ data }) => data.type === 'rule.effect' && data.kind === 'ballot-confirm'), false,
    '缓冲期结束前仍不确认')
  // 5 秒缓冲结束进入采样但尚未到 4 号座次：仍无确认、没有重开确认窗口。
  const beforeSlot = game.match.view(4, responseEnd + 5_000)
  assert.equal(beforeSlot.windows.some(w => w.intent === 'ballot-confirm'), false)
  assert.equal(beforeSlot.windows.some(w => w.intent === 'ballot-intent'), true)
  assert.equal(game.match.publicView(responseEnd + 5_000).events.some(({ data }) => data.type === 'rule.effect' && data.kind === 'ballot-confirm'), false)
  // 到 4 号座次截止（10 秒 + 2 秒）才写未提交，且没有生成新的确认窗口。
  const view = game.match.view(4, responseEnd + 7_000)
  assert.equal(view.windows.some(w => w.intent === 'ballot-intent' || w.intent === 'ballot-confirm'), false)
  const confirms = game.match.publicView(responseEnd + 7_000).events.flatMap(({ data }) =>
    data.type === 'rule.effect' && data.kind === 'ballot-confirm' ? [data] : [])
  assert.equal(confirms.length, 1)
  assert.deepEqual(confirms[0]!.data, { ballotId: intent.ballotId, seat: 4, target: 3, choice: null, status: 'unsubmitted', sampledAt: responseEnd + 7_000 })
})

test('10席假时钟：回应后5秒开始，7/9/…/25秒顺时针采样、目标最后且已采样不能改票', () => {
  const definitions = Array.from({ length: 10 }, (_, i) => ({ id: `role-${i + 1}`, team: i === 9 ? 'demon' : 'townsfolk' }))
  const game = fixture(definitions, definitions.map(({ id }) => role(id)), undefined,
    [set('alive', [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]), set('phase', 'day'), call('day')])
  game.choose(1, '开始提名')
  game.choose(1, '3')
  game.choose(1, '跳过陈述')
  game.choose(3, '跳过回应')
  const responseEnd = game.clock()
  const first = game.match.view(1, responseEnd).windows.find(w => w.intent === 'ballot-intent')!
  const order = [4, 5, 6, 7, 8, 9, 10, 1, 2, 3]
  assert.deepEqual(first.ballot?.order, order, '从被提名人下一席顺时针，被提名人最后')
  assert.equal(first.ballot?.state, 'buffer')
  assert.equal(first.ballot?.samplingStartsAt, responseEnd + 5_000)

  const intentIds = new Map<number, string>()
  let seq = 0
  for (const seat of [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]) {
    const view = game.match.view(seat, responseEnd)
    const intent = view.windows.find(w => w.intent === 'ballot-intent')!
    assert(intent)
    intentIds.set(seat, intent.id)
    const receipt = game.match.dispatch(seat, { requestId: `ten-intent-${++seq}`, epoch: view.epoch,
      action: { type: 'rule.choose', windowId: intent.id, candidateId: '赞成' } }, responseEnd)
    assert(receipt.ok, JSON.stringify(receipt))
  }
  const confirmsAt = (at: number) => game.match.publicView(at).events.flatMap(({ data }) =>
    data.type === 'rule.effect' && data.kind === 'ballot-confirm' ? [data] : [])
  assert.equal(confirmsAt(responseEnd + 4_999).length, 0, '5 秒缓冲内不采样')
  const samplingAt5 = game.match.view(4, responseEnd + 5_000)
  const sampling = samplingAt5.windows.find(w => w.intent === 'ballot-intent')!
  assert.equal(sampling.ballot?.state, 'sampling')
  assert.equal(sampling.ballot?.currentSeat, 4)
  assert.equal(sampling.ballot?.currentDeadline, responseEnd + 7_000)
  assert.equal(confirmsAt(responseEnd + 5_000).length, 0, '5 秒只切换为采样，尚未锁定首票')

  // 4 号在自身采样截止前仍可改票。
  const beforeSample = game.match.view(4, responseEnd + 6_999)
  const change = beforeSample.windows.find(w => w.intent === 'ballot-intent')!
  assert(game.match.dispatch(4, { requestId: 'ten-change-4', epoch: beforeSample.epoch,
    action: { type: 'rule.choose', windowId: change.id, candidateId: '反对' } }, responseEnd + 6_999).ok)

  const slots = [[7_000, 4], [9_000, 5], [11_000, 6], [13_000, 7], [15_000, 8],
    [17_000, 9], [19_000, 10], [21_000, 1], [23_000, 2], [25_000, 3]] as const
  for (const [index, [offset, seat]] of slots.entries()) {
    const at = responseEnd + offset
    assert.equal(confirmsAt(at - 1).length, index, '截止前 1 毫秒不能提前采样')
    if (index === 0) {
      const late = game.match.dispatch(4, { requestId: 'ten-late-4', epoch: beforeSample.epoch,
        action: { type: 'rule.choose', windowId: intentIds.get(4)!, candidateId: '赞成' } }, at)
      assert.equal(late.ok, false, '与计时器同时到达的改票也不能写入')
      assert.equal(game.match.view(4, at).windows.some(w => w.intent === 'ballot-intent'), false)
    }
    const confirms = confirmsAt(at)
    assert.equal(confirms.length, index + 1, `${offset / 1000} 秒只应锁定第 ${index + 1} 席`)
    const latest = confirms.at(-1)!
    assert.equal((latest.data as { seat: number }).seat, seat)
    assert.equal((latest.data as { sampledAt: number }).sampledAt, at)
    if (index === 0) assert.equal((latest.data as { choice: string | null }).choice, '反对', '采用该席采样前最后一次有效票')
    if (index === slots.length - 1) assert.equal((latest.data as { target: number }).target, 3, '被提名人最后采样')
  }

  const finalEvents = game.match.publicView(responseEnd + 25_000).events.flatMap(({ data }) =>
    data.type === 'rule.effect' ? [data] : [])
  const result = finalEvents.find(item => item.kind === 'ballot-result')?.data as Record<string, unknown>
  assert.equal(result.votes, 9)
  assert.equal(result.threshold, 5)
  assert.equal(result.qualifies, true)
  assert.equal(result.status, 'highest')
  assert.equal(finalEvents.filter(item => item.kind === 'ballot-confirm').length, 10)
  assert.equal(finalEvents.filter(item => item.kind === 'ballot-result').length, 1)
})

test('回应超时后延迟追赶：计划到点锁票，事件如实记录写入时刻，过期的迟到动作不改票', () => {
  const definitions = [{ id: 'a' }, { id: 'b' }, { id: 'c' }, { id: 'demon', team: 'demon' }]
  const game = fixture(definitions, definitions.map(({ id }) => role(id)), undefined,
    [set('phase', 'day'), call('day')], { 2: 'ai', 3: 'ai' })
  game.choose(1, '开始提名')
  game.choose(1, '2')
  game.choose(4, '赞成')
  game.choose(1, '跳过陈述')
  const response = game.match.view(2, game.clock()).windows.find(w => w.intent === 'nomination-response')!
  const prior = game.match.view(4, response.expiresAt - 1)
  const intent = prior.windows.find(w => w.intent === 'ballot-intent')!
  assert.equal(intent.expiresAt, response.expiresAt)
  assert.equal(game.match.view(3, response.expiresAt - 1).windows.length, 0)

  const observedAt = response.expiresAt + 10_000
  assert.equal(game.match.failWindow(4, intent.id, observedAt), false)
  const late = game.match.dispatch(4, { requestId: 'overdue-vote', epoch: prior.epoch,
    action: { type: 'rule.choose', windowId: intent.id, candidateId: '反对' } }, observedAt)
  assert.equal(late.ok, false, '先追赶已到期的计票，再拒绝迟到的改票')
  const events = game.match.publicView(observedAt).events
  const confirms = events.filter(e => e.data.type === 'rule.effect' && e.data.kind === 'ballot-confirm')
  assert.deepEqual(confirms.map(e => [e.at, 'kind' in e.data && e.data.data]), [
    [observedAt, { ballotId: intent.ballotId, target: 2, seat: 3, choice: null, status: 'timeout', sampledAt: response.expiresAt + 7_000 }],
    [observedAt, { ballotId: intent.ballotId, target: 2, seat: 4, choice: '赞成', status: 'chosen', sampledAt: response.expiresAt + 9_000 }],
  ])
  assert(events.filter(e => e.data.type === 'rule.effect' && e.data.kind === 'ballot-sampling').every(e => e.at === observedAt))
  assert.equal(game.match.view(3, observedAt).windows.length, 0, '不给已到截止的 AI 补发过期窗口')
  const queued = game.match.view(2, observedAt).windows.find(w => w.intent === 'ballot-intent')!
  assert.equal(queued.expiresAt, response.expiresAt + 13_000, '剩余席位仍按原计划截止')
  assert.equal(game.match.nextDeadline, response.expiresAt + 11_000, '处理延期未拉长计票')
})

test('白天主动技能脱离开日钩子：按权威阶段开窗，换阶段撤销未提交技能且不污染主流程', () => {
  const baseSteps: Step[] = [set('dayNumber', 1), set('phase', 'day'), set('discussionEndsAt', 100_000), set('nominationsEndAt', 200_000),
    { op: 'choose', actor: 'moderator', candidates: ['继续日间主流程'], save: 'main', timeoutMs: 600_000 }]
  const savant = role('savant', { day: [{ op: 'choose', actor, candidates: ['拜访', '放弃'], save: 'visit', timeoutMs: 120_000 }, { op: 'if', test: expr('eq', get('visit'), '拜访'), yes: [set('savant-used', true)], no: [] }] })
  savant.dayPhase = 'private'
  const juggler = role('juggler', { day: [{ op: 'choose', actor, candidates: ['公开猜测', '跳过'], save: 'juggles', timeoutMs: 120_000 }] })
  juggler.dayPhase = 'public'
  const parsed = parseScriptJson(JSON.stringify([
    { id: 'savant', name: 'savant', team: 'townsfolk', ability: '测试' },
    { id: 'juggler', name: 'juggler', team: 'townsfolk', ability: '测试' },
    { id: 'demon', name: 'demon', team: 'demon', ability: '测试' }, { id: 'a', name: 'a', team: 'townsfolk', ability: '测试' }, { id: 'b', name: 'b', team: 'townsfolk', ability: '测试' },
  ]))
  assert(parsed.ok)
  const game = structuredClone(base)
  game.flows.find(flow => flow.id === 'start')!.steps = baseSteps
  const module = createMechanismModule({ format: 'mechanism-rules/1', scriptDigest: mechanismScriptDigest(parsed.document),
    inputs: ['script:fixture.json'], game, roles: [savant, juggler, role('demon'), role('a'), role('b')] }, ['savant', 'juggler', 'demon', 'a', 'b'])
  const started = RuleMatch.start({ script: parsed.document, seats: [1, 2, 3, 4, 5], binding: module.binding, module }, 0)
  assert(started.ok)
  const match = started.match
  assert.equal(match.view('moderator', 0).windows.some(w => w.dayPhase), false, '未进入白天阶段前不开放主动技能')
  const mainWindow = match.view('moderator', 0).windows[0]!
  assert.equal(match.beginDayPhase('private', 1_000), true)
  const open = match.view(1, 1_000).windows.find(w => w.dayPhase === 'private')
  assert(open, '私聊阶段向博学者开窗')
  assert.equal(open.expiresAt, 100_000, '窗口期限夹到当前阶段结束')
  assert(match.dispatch(1, { requestId: 'private-open', epoch: 0, action: { type: 'rule.choose', windowId: open.id, candidateId: '拜访' } }, 2_000).ok)
  const restored = match.view('moderator', 2_000).windows.find(w => w.candidates.some(c => c.id === '继续日间主流程'))
  assert(restored, '主日流程窗口在技能结束后恢复')
  assert.notEqual(restored.id, mainWindow.id, '恢复的主日窗口改用新 ID')
  assert.equal(match.beginDayPhase('public', 3_000), true)
  assert.equal(match.view(1, 3_000).windows.some(w => w.dayPhase === 'private'), false, '换阶段后旧私聊窗口撤销')
  const publicWindow = match.view(2, 3_000).windows.find(w => w.dayPhase === 'public')
  assert(publicWindow, '公聊阶段向杂耍艺人开窗')
  assert.equal(match.dispatch(2, { requestId: 'public-open', epoch: 0, action: { type: 'rule.choose', windowId: publicWindow.id, candidateId: '跳过' } }, 3_100).ok, true)
  assert.equal(match.beginDayPhase('nomination', 4_000), false)
  assert.equal(match.view(2, 4_000).windows.some(w => w.dayPhase), false, '提名阶段不保留白天主动技能')
  assert(match.view('moderator', 4_000).windows.some(w => w.candidates.some(c => c.id === '继续日间主流程')))
})

test('白天主动技能跨阶段截止：提交返回失败且不写入答案或消耗技能', () => {
  const savant = role('savant', { day: [
    { op: 'choose', actor, candidates: ['私下拜访', '放弃'], save: 'visit', timeoutMs: 120_000 },
    { op: 'if', test: expr('eq', get('visit'), '私下拜访'), yes: [set('savant-used', true)], no: [] },
  ] })
  savant.dayPhase = 'private'
  const parsed = parseScriptJson(JSON.stringify([
    { id: 'savant', name: 'savant', team: 'townsfolk', ability: '测试' },
    { id: 'demon', name: 'demon', team: 'demon', ability: '测试' }, { id: 'a', name: 'a', team: 'townsfolk', ability: '测试' }, { id: 'b', name: 'b', team: 'townsfolk', ability: '测试' },
  ]))
  assert(parsed.ok)
  const game = structuredClone(base)
  game.flows.find(flow => flow.id === 'start')!.steps = [set('dayNumber', 1), set('phase', 'day'), set('discussionEndsAt', 10_000), set('nominationsEndAt', 20_000),
    { op: 'choose', actor: 'moderator', candidates: ['继续日间主流程'], save: 'main', timeoutMs: 600_000 }]
  const module = createMechanismModule({ format: 'mechanism-rules/1', scriptDigest: mechanismScriptDigest(parsed.document),
    inputs: ['script:fixture.json'], game, roles: [savant, role('demon'), role('a'), role('b')] }, ['savant', 'demon', 'a', 'b'])
  const started = RuleMatch.start({ script: parsed.document, seats: [1, 2, 3, 4], binding: module.binding, module }, 0)
  assert(started.ok)
  const match = started.match
  assert.equal(match.beginDayPhase('private', 0), true)
  const window = match.view(1, 0).windows.find(w => w.dayPhase === 'private')!
  assert.equal(match.dispatch(1, { requestId: 'late-day-skill', epoch: 0, action: { type: 'rule.choose', windowId: window.id, candidateId: '私下拜访' } }, 10_000).ok, false, '阶段截止后提交失败')
  assert.equal(match.beginDayPhase('public', 10_000), false)
  assert.equal(match.view(1, 10_000).windows.some(w => w.dayPhase === 'private'), false)
})


test('哲学家复制顺序按原槽重排：顺位 5→8→10，场上有 8 时复制先于原 8', () => {
  const definitions = [
    { id: '3_63', team: 'townsfolk', ability: '测试', otherNight: 2 },
    { id: 'r5', team: 'townsfolk', ability: '测试', otherNight: 5 },
    { id: 'r8', team: 'townsfolk', ability: '测试', otherNight: 8 },
    { id: 'r10', team: 'townsfolk', ability: '测试', otherNight: 10 },
    { id: 'demon', team: 'demon', ability: '测试', otherNight: 1 },
  ]
  const parsed = parseScriptJson(JSON.stringify(definitions.map(d => ({ ...d, name: d.id }))))
  assert(parsed.ok)
  const philosopher: RoleMechanism = { ...role('3_63', {
    night: [
      { op: 'choose', actor, candidates: ['r8'], save: '3_63:1:selected', timeoutMs: 10_000 },
      { op: 'ability', target: actor, role: get('3_63:1:selected') },
      { op: 'schedule', target: actor, hook: 'night' },
    ],
  }), acquiredNightStart: true }
  const acted = (roleId: string): RoleMechanism => role(roleId, { night: [emit('acted-' + roleId, actor)] })
  const rules = structuredClone(base)
  rules.flows.find(flow => flow.id === 'start')!.steps = [
    set('dayNumber', 2), set('phase', 'night'),
    { op: 'hook', hook: 'night', players: expr('players'), track: 'woke' },
    { op: 'choose', actor: 'moderator', candidates: ['继续'], save: 'continued', timeoutMs: 600_000 },
  ]
  const module = createMechanismModule({ format: 'mechanism-rules/1', scriptDigest: mechanismScriptDigest(parsed.document),
    inputs: ['script:fixture.json'], game: rules,
    roles: [philosopher, acted('r5'), acted('r8'), acted('r10'), role('demon')] }, definitions.map(item => item.id))
  const started = RuleMatch.start({ script: parsed.document, seats: [1, 2, 3, 4, 5], binding: module.binding, module }, 0)
  assert(started.ok)
  const match = started.match
  let now = 0
  const pick = match.view(1, now).windows.find(w => w.candidates.some(c => c.id === 'r8'))!
  assert(match.dispatch(1, { requestId: 'phil-pick', epoch: 0,
    action: { type: 'rule.choose', windowId: pick.id, candidateId: 'r8' } }, ++now).ok)
  const actedOrder = match.view('moderator', now).events.flatMap(event => {
    if (event.data.type !== 'rule.effect') return []
    const kind = event.data.kind
    return kind.startsWith('acted-') ? [{ kind, actor: event.data.data }] : []
  })
  assert.deepEqual(actedOrder.map(item => [item.kind, item.actor]), [
    ['acted-r5', 2], ['acted-r8', 1], ['acted-r8', 3], ['acted-r10', 4],
  ], '按 5→复制8→原8→10 执行')
})

test('哲学家复制未在场角色仍在原顺位槽执行：5→8→10 不缺 8', () => {
  const definitions = [
    { id: '3_63', team: 'townsfolk', ability: '测试', otherNight: 2 },
    { id: 'r5', team: 'townsfolk', ability: '测试', otherNight: 5 },
    { id: 'r10', team: 'townsfolk', ability: '测试', otherNight: 10 },
    { id: 'r8', team: 'townsfolk', ability: '测试', otherNight: 8 },
    { id: 'demon', team: 'demon', ability: '测试', otherNight: 1 },
  ]
  const parsed = parseScriptJson(JSON.stringify(definitions.map(d => ({ ...d, name: d.id }))))
  assert(parsed.ok)
  const philosopher: RoleMechanism = { ...role('3_63', {
    night: [
      { op: 'choose', actor, candidates: ['r8'], save: '3_63:1:selected', timeoutMs: 10_000 },
      { op: 'ability', target: actor, role: get('3_63:1:selected') },
      { op: 'schedule', target: actor, hook: 'night' },
    ],
  }), acquiredNightStart: true }
  const acted = (roleId: string): RoleMechanism => role(roleId, { night: [emit('acted-' + roleId, actor)] })
  const rules = structuredClone(base)
  rules.flows.find(flow => flow.id === 'start')!.steps = [
    set('dayNumber', 2), set('phase', 'night'),
    { op: 'hook', hook: 'night', players: expr('players'), track: 'woke' },
    { op: 'choose', actor: 'moderator', candidates: ['继续'], save: 'continued', timeoutMs: 600_000 },
  ]
  // r8 在规则池但不在发牌阵容中（由角色能力选择后克隆使用）。
  const module = createMechanismModule({ format: 'mechanism-rules/1', scriptDigest: mechanismScriptDigest(parsed.document),
    inputs: ['script:fixture.json'], game: rules,
    roles: [philosopher, acted('r5'), acted('r10'), acted('r8'), role('demon')] }, ['3_63', 'r5', 'r10', 'demon'])
  const started = RuleMatch.start({ script: parsed.document, seats: [1, 2, 3, 4], binding: module.binding, module }, 0)
  assert(started.ok)
  const match = started.match
  let now = 0
  const pick = match.view(1, now).windows.find(w => w.candidates.some(c => c.id === 'r8'))!
  assert(match.dispatch(1, { requestId: 'phil-copy', epoch: 0,
    action: { type: 'rule.choose', windowId: pick.id, candidateId: 'r8' } }, ++now).ok)
  const actedOrder = match.view('moderator', now).events.flatMap(event => {
    if (event.data.type !== 'rule.effect') return []
    const kind = event.data.kind
    return kind.startsWith('acted-') ? [{ kind, actor: event.data.data }] : []
  })
  assert.deepEqual(actedOrder.map(item => [item.kind, item.actor]), [
    ['acted-r5', 2], ['acted-r8', 1], ['acted-r10', 3],
  ], '未在场角色复制能力仍按原顺位 8 执行')
})

test('白天两个角色都可提交：A 完成后 B 仍在，切阶段后 A 的已用状态不回滚', () => {
  const definitions = [
    { id: 'savant', team: 'townsfolk', ability: '测试' },
    { id: 'observer', team: 'townsfolk', ability: '测试' },
    { id: 'reporter', team: 'townsfolk', ability: '测试' },
    { id: 'demon', team: 'demon', ability: '测试' },
  ]
  const parsed = parseScriptJson(JSON.stringify(definitions.map(d => ({ ...d, name: d.id }))))
  assert(parsed.ok)
  const savant = role('savant', { day: [
    { op: 'choose', actor, candidates: ['拜访', '放弃'], save: 'visit', timeoutMs: 10_000 },
    { op: 'if', test: expr('eq', get('visit'), '拜访'), yes: [set('savant-used', true)], no: [] },
  ] })
  savant.dayPhase = 'private'
  const observer = role('observer', { day: [{ op: 'choose', actor, candidates: ['继续', '放弃'], save: 'obs', timeoutMs: 10_000 }] })
  observer.dayPhase = 'private'
  const reporter = role('reporter', { day: [emit('savant-check', get('savant-used'))] })
  reporter.dayPhase = 'public'
  const rules = structuredClone(base)
  rules.flows.find(flow => flow.id === 'start')!.steps = [
    set('dayNumber', 1), set('phase', 'day'), set('discussionEndsAt', 100_000), set('nominationsEndAt', 200_000),
    { op: 'choose', actor: 'moderator', candidates: ['继续日间主流程'], save: 'main', timeoutMs: 600_000 },
  ]
  const module = createMechanismModule({ format: 'mechanism-rules/1', scriptDigest: mechanismScriptDigest(parsed.document),
    inputs: ['script:fixture.json'], game: rules, roles: [savant, observer, reporter, role('demon')] }, definitions.map(d => d.id))
  const started = RuleMatch.start({ script: parsed.document, seats: [1, 2, 3, 4], binding: module.binding, module }, 0)
  assert(started.ok)
  const match = started.match
  assert.equal(match.beginDayPhase('private', 1_000), true)
  const aWindow = match.view(1, 1_000).windows.find(w => w.dayPhase === 'private')!
  assert(match.dispatch(1, { requestId: 'a-submit', epoch: 0,
    action: { type: 'rule.choose', windowId: aWindow.id, candidateId: '拜访' } }, 1_100).ok)
  const bWindow = match.view(2, 1_100).windows.find(w => w.dayPhase === 'private')
  assert(bWindow, 'A 完成后 B 仍拿到技能入口')
  assert.equal(match.beginDayPhase('public', 2_000), true)
  assert.equal(match.view(2, 2_000).windows.some(w => w.dayPhase === 'private'), false, '切阶段后 B 的未完成窗口撤销')
  const checks = match.view('moderator', 2_000).events.flatMap(event =>
    event.data.type === 'rule.effect' && event.data.kind === 'savant-check' ? [event.data.data] : [])
  assert(checks.includes(true), `A 已完成的状态不应因阶段切换回滚：${JSON.stringify(checks)}`)
})

test('白天同阶段 B 可先提交，不覆盖 A 的在途窗口；A 之后仍可完成', () => {
  const definitions = [
    { id: 'first', team: 'townsfolk', ability: '测试' },
    { id: 'second', team: 'townsfolk', ability: '测试' },
    { id: 'demon', team: 'demon', ability: '测试' },
  ]
  const parsed = parseScriptJson(JSON.stringify(definitions.map(d => ({ ...d, name: d.id }))))
  assert(parsed.ok)
  const first = role('first', { day: [{ op: 'choose', actor, candidates: ['提交', '放弃'], save: 'first', timeoutMs: 10_000 }, emit('first-done', actor)] })
  first.dayPhase = 'private'
  const second = role('second', { day: [{ op: 'choose', actor, candidates: ['提交', '放弃'], save: 'second', timeoutMs: 10_000 }, emit('second-done', actor)] })
  second.dayPhase = 'private'
  const rules = structuredClone(base)
  rules.flows.find(flow => flow.id === 'start')!.steps = [
    set('dayNumber', 1), set('phase', 'day'), set('discussionEndsAt', 100_000), set('nominationsEndAt', 200_000),
    { op: 'choose', actor: 'moderator', candidates: ['继续日间主流程'], save: 'main', timeoutMs: 600_000 },
  ]
  const module = createMechanismModule({ format: 'mechanism-rules/1', scriptDigest: mechanismScriptDigest(parsed.document),
    inputs: ['script:fixture.json'], game: rules, roles: [first, second, role('demon')] }, definitions.map(d => d.id))
  const started = RuleMatch.start({ script: parsed.document, seats: [1, 2, 3], binding: module.binding, module }, 0)
  assert(started.ok)
  const match = started.match
  assert.equal(match.beginDayPhase('private', 1_000), true)
  const a = match.view(1, 1_000).windows.find(w => w.dayPhase === 'private')!
  const b = match.view(2, 1_000).windows.find(w => w.dayPhase === 'private')!
  assert(a && b, '两个角色同时获得各自独立入口')
  assert(match.dispatch(2, { requestId: 'b-first', epoch: 0,
    action: { type: 'rule.choose', windowId: b.id, candidateId: '提交' } }, 1_100).ok)
  assert(match.view(1, 1_100).windows.some(w => w.id === a.id), 'A 的原窗口未被 B 提交覆盖')
  assert(match.dispatch(1, { requestId: 'a-next', epoch: 0,
    action: { type: 'rule.choose', windowId: a.id, candidateId: '提交' } }, 1_200).ok)
})


test('informationFalsifier 声明驱动 get(vortox)：角色存活且清醒有效时取反，失能或换角立即失效', () => {
  const definitions = [
    { id: 'falsifier', team: 'demon', ability: '测试取反者' },
    { id: 'other', team: 'townsfolk', ability: '测试普通角色' },
  ]
  const falsifier = role('falsifier')
  falsifier.informationFalsifier = true
  const plain = fixture(definitions, [falsifier, role('other')], ['falsifier', 'other'], [
    emit('vortox-before', get('vortox')),
    { op: 'effect', id: 'falsifier-drunken', target: 1, status: 'drunken', expires: null, policy: 'persistent' },
    emit('vortox-drunken', get('vortox')),
    { op: 'effect', id: 'falsifier-drunken', target: 1, status: 'drunken', expires: null, policy: 'persistent' },
  ])
  assert.equal(plain.effect('vortox-before'), true, '声明角色存活且清醒时取反')
  assert.equal(plain.effect('vortox-drunken'), false, '失能后取消失效')
  const noFalsifier = fixture([{ id: 'ordinary', team: 'townsfolk', ability: '测试' }, { id: 'other', team: 'townsfolk', ability: '测试' }],
    [role('ordinary'), role('other')], ['ordinary', 'other'], [emit('vortox', get('vortox'))])
  assert.equal(noFalsifier.effect('vortox'), false, '没有声明角色的规则不取反')
})

test('提名确认只公开通用进度，只有规则明确不适用才跳过；有效裁定可放行、取消或处决', () => {
  const definitions = [{ id: 'a' }, { id: 'b' }, { id: 'c' }, { id: 'demon', team: 'demon' }]
  const gate: RoleMechanism = {
    ...role('c'), adjudication: { rules: '由合法条件决定是否需要裁定。', hooks: ['nomination'], reminders: [],
      hookWhen: { nomination: expr('eq', get('nominationTarget'), 2) },
      allowedOps: { nomination: ['nomination', 'kill'] } },
  }
  const start = () => fixture(definitions, [role('a'), role('b'), gate, role('demon')], undefined,
    [set('phase', 'day'), call('day')])
  const skipped = start()
  skipped.choose(1, '开始提名')
  skipped.choose(1, '4')
  const at = skipped.clock()
  assert.equal(skipped.effect('adjudication-required'), undefined)
  assert.equal(skipped.effect('adjudication-applied'), undefined, '不适用时不伪造提交')
  assert(skipped.match.view(1, at).windows.some(w => w.intent === 'nomination-reason'))
  const opened = skipped.match.publicView(at).events.filter(e => e.data.type === 'rule.effect' && ['nomination', 'ballot-opened'].includes(e.data.kind))
  assert.deepEqual(opened.map(e => e.at), [at, at], '无必需裁定时不等待其它提示或额外推进')

  for (const type of ['allow', 'cancel', 'execute'] as const) {
    const game = start()
    game.choose(1, '开始提名')
    game.choose(1, '2')
    const before = game.clock()
    const moderator = game.match.view('moderator', before)
    const window = moderator.windows[0]!
    assert.equal(window.adjudication?.hook, 'nomination')
    const during = game.match.publicView(before).events.flatMap(e => e.data.type === 'rule.effect' ? [e.data] : [])
    assert.deepEqual(during.filter(e => /nomination|ballot|adjudication/.test(e.kind)).map(e => e.kind), ['nomination-turn', 'nomination'])
    for (const seat of [1, 2, 3, 4]) assert.equal(game.match.view(seat, before).windows.length, 0, '确认中不开放操作')
    const now = before + 500
    const tools = type === 'allow' ? [] : type === 'cancel' ? [{ op: 'nomination', cancel: true }]
      : [{ op: 'kill', target: 2, cause: 'execution' }]
    const receipt = game.match.dispatch('moderator', { requestId: 'ruling', epoch: moderator.epoch,
      action: { type: 'rule.adjudicate', windowId: window.id,
        ruling: { mode: 'normal', reason: '私密裁定原因', sources: gate.sources, tools } } }, now)
    assert(receipt.ok, JSON.stringify(receipt))
    const after = game.match.publicView(now).events.flatMap(e => e.data.type === 'rule.effect' ? [e.data] : [])
    assert.doesNotMatch(JSON.stringify(after), /私密裁定原因|adjudication|required/)
    if (type === 'allow') {
      assert(after.some(e => e.kind === 'ballot-opened'))
      assert.equal(game.match.view(1, now).windows.find(w => w.intent === 'nomination-reason')?.expiresAt, now + 120_000)
    } else {
      assert(!after.some(e => e.kind === 'ballot-opened'))
      assert(!game.match.view(1, now).windows.some(w => w.intent === 'nomination-reason' || w.intent === 'ballot-intent'))
      assert.deepEqual(after.find(e => e.kind === 'nomination-status')?.data, { actor: 1, target: 2, status: 'cancelled' })
      if (type === 'execute') assert(after.some(e => e.kind === 'player-executed'))
    }
  }
})
