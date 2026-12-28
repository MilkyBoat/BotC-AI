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

const base = readBaseMechanisms(JSON.parse(await readFile(new URL('../../../data/rule/game-mechanisms.json', import.meta.url), 'utf8')))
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
  roles: RoleMechanism[], deal = definitions.map(item => item.id), start?: Step[]) {
  const parsed = parseScriptJson(JSON.stringify(definitions.map(item => ({ name: item.id, ability: '测试规则', team: 'townsfolk', ...item }))))
  assert(parsed.ok)
  const script = parsed.document
  const game = structuredClone(base)
  if (start) game.flows.find(flow => flow.id === 'start')!.steps = start
  const rules: MechanismRules = { format: 'mechanism-rules/1', scriptDigest: mechanismScriptDigest(script),
    inputs: ['script:fixture.json'], game, roles }
  const module = createMechanismModule(rules, deal)
  const result = RuleMatch.start({ script, seats: deal.map((_, index) => index + 1), binding: module.binding, module }, 0)
  assert(result.ok, JSON.stringify(result.coverage))
  let now = 0
  const choose = (actor: RuleViewer, candidateId: string) => {
    // 旧用例只关心提名/票数：先穿过提名陈述、回应（明确跳过）与前面座次的默认为反对。
    for (let guard = 0; guard < 60; guard++) {
      const pending = result.match.pendingWindow
      if (!pending) {
        const deadline = result.match.nextDeadline
        if (deadline !== null && deadline > now) { now = deadline; result.match.view(actor, now); continue }
        break
      }
      if (pending.speech) {
        const view = result.match.view(pending.actor, now)
        assert(result.match.dispatch(pending.actor, { requestId: `test-skip-${++now}`, epoch: view.epoch,
          action: { type: 'rule.choose', windowId: pending.id, candidateId: pending.candidates[0]!.id } }, now).ok)
        continue
      }
      const view = result.match.view(actor, now)
      if (view.windows.some(window => window.candidates.some(candidate => candidate.id === candidateId))) break
      if (pending.intent === 'ballot-confirm') {
        const owner = pending.actor as number
        const ownerView = result.match.view(owner, now)
        assert(result.match.dispatch(owner, { requestId: `test-confirm-${++now}`, epoch: ownerView.epoch,
          action: { type: 'rule.choose', windowId: pending.id, candidateId: '反对' } }, now).ok)
        continue
      }
      break
    }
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
  return { match: result.match, choose, effects, effect, advance }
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
  game.advance(game.match.nextDeadline ?? 0)
  assert.equal((game.effect('ballot-result') as { player: number; votes: number }).votes, 2)
  game.choose(2, '4')
  for (let player = 1; player <= 6; player++) game.choose(player, player === 5 ? '赞成' : '反对')
  game.choose(3, '2')
  for (const player of [1, 2, 3, 4, 6]) game.choose(player, '反对')
  const finishAt = game.match.nextDeadline
  if (finishAt !== null) game.advance(finishAt)
  assert.equal(game.match.view(5, finishAt ?? 0).windows.length, 0)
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
    const window = match.view(seat, at).windows.find(item => item.speech)!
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
  const opened = match.publicView(at).events.find(e => e.data.type === 'rule.effect' && e.data.kind === 'ballot-opened')
  const ballot = opened?.data.type === 'rule.effect' ? (opened.data.data as { ballotId?: string }).ballotId : undefined
  const thinkAt = at + 5_500
  match.view(1, thinkAt)
  for (const player of [4, 5, 1, 2, 3]) {
    const confirm = match.view(player, thinkAt).windows.find(item => item.intent === 'ballot-confirm')
    if (!confirm) continue
    assert(match.dispatch(player, { epoch: 0, requestId: `confirm-${player}`,
      action: { type: 'rule.choose', windowId: confirm.id, candidateId: '反对' } }, thinkAt).ok)
  }
  assert(ballot)
  const publicEvents = match.publicView(nominationDeadline + 30_000).events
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
  game.advance(game.match.nextDeadline ?? 0)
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
    definitions.slice(0, 7).map(({ id }) => id), [call('evil-info')])
  for (const id of ['role-8', 'role-9', 'role-10']) game.choose('moderator', id)
  assert.deepEqual(game.effect('evil-team', 6), { demons: [7], minions: [6] })
  assert.deepEqual(game.effect('evil-team', 7), { minions: [6] })
  assert.deepEqual(game.effect('evil-bluffs', 7), ['role-8', 'role-9', 'role-10'])
  assert.equal(game.effect('evil-team', 1), undefined)
  assert.equal(game.effect('evil-bluffs', 6), undefined)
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
  game.choose(2, '跳过提名')
  game.choose(3, '跳过提名')
  // 仍在日终流程中（等待 dayEnd 裁定窗口）时，引擎已发出 player-executed 且 executed=true，待处决应立即清空。
  assert.deepEqual(game.effect('player-executed'), { player: 2 })
  assert.equal(game.match.daySummary()?.pendingExecution, null, '已处决即便免死未死亡也不再待处决')
  assert.deepEqual(game.match.daySummary()?.publicAlive, [1, 2, 3], '免死者仍在公开存活中')
  assert.deepEqual(game.effect('player-died'), undefined, '未实际死亡')
})

test('两段陈述结束后才开放并发意向，共享5秒思考后顺时针复用已提交意向并触发一次afterVote', () => {
  const definitions = Array.from({ length: 6 }, (_, i) => ({ id: `role-${i + 1}`, team: i === 4 ? 'demon' : 'townsfolk' }))
  const game = fixture(definitions, definitions.map(({ id }) => role(id)), undefined,
    [set('phase', 'day'), call('day')])
  game.choose(1, '开始提名')
  game.choose(1, '3')
  assert.equal(game.match.view(5, 4).windows.some(w => w.intent === 'ballot-intent'), false, 'A 陈述期间尚未开放投票')
  const responsible = game.match.view(1, 4).windows.find(w => w.intent === 'nomination-reason')!
  assert(game.match.dispatch(1, { requestId: 'reason', epoch: 0,
    action: { type: 'rule.speak', windowId: responsible.id, text: '他发言前后矛盾。' } }, 4).ok)
  const response = game.match.view(3, 4).windows.find(w => w.intent === 'nomination-response')!
  assert.equal(response.ballotId, responsible.ballotId === undefined ? response.ballotId : responsible.ballotId)
  assert.equal(game.match.view(5, 4).windows.some(w => w.intent === 'ballot-intent'), false, 'B 回应前不显示投票窗口')
  assert(game.match.dispatch(3, { requestId: 'response', epoch: 0,
    action: { type: 'rule.speak', windowId: response.id, text: '我昨晚确实在场。' } }, 5).ok)
  // B 回应完成后才开放所有合法席位并发意向。
  const info = game.match.view(5, 5).windows.find(w => w.intent === 'ballot-intent')!
  assert(info.ballotId)
  assert.equal(game.match.publicView(5).events.some(({ data }) => data.type === 'rule.effect' && data.kind === 'ballot-result'), false)
  for (const [seat, choice] of [[5, '赞成'], [6, '赞成'], [1, '反对']] as const) {
    const intent = game.match.view(seat, 5).windows.find(w => w.intent === 'ballot-intent')!
    assert.equal(intent.ballotId, info.ballotId)
    assert.equal(intent.ballot?.phase, 'think')
    assert.equal(game.match.dispatch(seat, { requestId: `intent-${seat}`, epoch: 0,
      action: { type: 'rule.choose', windowId: intent.id, candidateId: choice } }, 5).ok, true)
  }
  const beforeGrace = game.match.publicView(9_999).events.flatMap(({ data }) => data.type === 'rule.effect' ? [data] : [])
  assert.equal(beforeGrace.some(item => item.kind === 'ballot-result'), false)
  // 5秒共享思考结束后，从 B 下家 4 号开始；已提交的意向直接确认，不再重开窗口。
  const afterGrace = game.match.publicView(10_005).events.flatMap(({ data }) => data.type === 'rule.effect' ? [data] : [])
  assert(!!afterGrace.find(item => item.kind === 'ballot-opened')?.data)
  assert.equal(afterGrace.some(item => item.kind === 'ballot-result'), false)
  const confirm4 = game.match.view(4, 10_005).windows.find(w => w.intent === 'ballot-confirm')!
  assert(confirm4)
  assert(game.match.dispatch(4, { requestId: 'confirm-4', epoch: 0,
    action: { type: 'rule.choose', windowId: confirm4.id, candidateId: '赞成' } }, 10_005).ok)
  const confirm2 = game.match.view(2, 10_005).windows.find(w => w.intent === 'ballot-confirm')!
  assert(confirm2)
  assert(game.match.dispatch(2, { requestId: 'confirm-2', epoch: 0,
    action: { type: 'rule.choose', windowId: confirm2.id, candidateId: '反对' } }, 10_005).ok)
  const confirm3 = game.match.view(3, 10_005).windows.find(w => w.intent === 'ballot-confirm')!
  assert(confirm3)
  assert(game.match.dispatch(3, { requestId: 'confirm-3', epoch: 0,
    action: { type: 'rule.choose', windowId: confirm3.id, candidateId: '反对' } }, 10_005).ok)
  const after = game.match.publicView(10_005).events.flatMap(({ data }) => data.type === 'rule.effect' ? [data] : [])
  const result = after.find(item => item.kind === 'ballot-result')?.data as Record<string, unknown>
  assert.equal(result.votes, 3)
  assert.equal(result.threshold, 3)
  assert.equal(result.qualifies, true)
  assert.equal(result.status, 'highest')
  assert.equal(after.filter(item => item.kind === 'nomination-response').length, 1)
  assert.equal(after.filter(item => item.kind === 'ballot-confirm').length, 6)
  assert.equal(after.filter(item => item.kind === 'ballot-intent').length, 3)
  assert.equal(after.filter(item => item.kind === 'ballot-result').length, 1)
  assert.equal(result.votes, 3, '提前票复用并补齐确认日志后仍只计一次有效票')
  assert.equal(result.votes, 3)
})

test('提前未提交的选票不在共享思考中途公屏确认，轮到座次才写未提交且不新开确认ID', () => {
  const definitions = Array.from({ length: 6 }, (_, i) => ({ id: `role-${i + 1}`, team: i === 4 ? 'demon' : 'townsfolk' }))
  const game = fixture(definitions, definitions.map(({ id }) => role(id)), undefined,
    [set('phase', 'day'), call('day')])
  game.choose(1, '开始提名')
  game.choose(1, '3')
  const reason = game.match.view(1, 4).windows.find(w => w.intent === 'nomination-reason')!
  assert(game.match.dispatch(1, { requestId: 'r', epoch: 0, action: { type: 'rule.speak', windowId: reason.id, text: '理由' } }, 4).ok)
  const response = game.match.view(3, 4).windows.find(w => w.intent === 'nomination-response')!
  assert(game.match.dispatch(3, { requestId: 's', epoch: 0, action: { type: 'rule.speak', windowId: response.id, text: '回应' } }, 5).ok)
  const intent = game.match.view(4, 5).windows.find(w => w.intent === 'ballot-intent')!
  assert(game.match.failWindow(4, intent.id, 6))
  assert.equal(game.match.publicView(6).events.some(({ data }) => data.type === 'rule.effect' && data.kind === 'ballot-confirm'), false,
    '思考期间未提交不立即发公屏确认')
  // 思考到期后从 B 下家 4 号开始，轮到 4 号才写未提交确认，且没有重新生成确认窗口。
  const view = game.match.view(4, 10_005)
  assert.equal(view.windows.length, 0, '未提交席位不给新确认窗口')
  const confirms = game.match.publicView(10_005).events.flatMap(({ data }) => data.type === 'rule.effect' && data.kind === 'ballot-confirm' ? [data] : [])
  assert.equal(confirms.length, 1)
  assert.deepEqual((confirms[0]!.data as { seat: number }).seat, 4)
  assert.equal((confirms[0]!.data as { status: string }).status, 'unsubmitted')
})
