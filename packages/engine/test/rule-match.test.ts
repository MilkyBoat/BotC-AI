import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { RuleAction, RuleActor, RuleAudience, RuleEffectEvent, RuleRuling, RuleWindow } from '../../contracts/src/rules.ts'
import { parseScriptJson } from '../../script-format/src/index.ts'
import { RuleMatch } from '../src/rule-match.ts'
import { assessRuleCoverage } from '../src/rule-module.ts'
import type { RuleMatchConfig, RuleModule } from '../src/rule-module.ts'

const parsed = parseScriptJson(JSON.stringify([
  { id: '_meta', firstNight: ['quoted-id', 'custom-id'] },
  'quoted-id',
  { id: 'custom-id', name: 'Custom', team: 'townsfolk', ability: 'Display text', firstNight: 4, extension: [1, 2] },
]))
assert.ok(parsed.ok)
const script = parsed.document
const binding = { moduleId: 'stub', version: '2.1.0' }
const seats = [1, 2, 7]

const window = (id: string, actor: RuleWindow['actor'], expiresAt: number, ...ids: string[]): RuleWindow => ({
  id, actor, expiresAt, candidates: ids.map(id => ({ id, label: id })),
})
const effect = (audience: RuleAudience, kind: string, data: RuleEffectEvent['data'] = null) =>
  ({ audience, data: { type: 'rule.effect' as const, kind, data } })
type State = { select: RuleWindow; guard: RuleWindow; protected: boolean; target: string | null }

function stub(): RuleModule<State> {
  return {
    binding,
    roleIds: ['quoted-id', 'custom-id'],
    assess({ script, seats }) {
      return script.roles.map(role => role.id).join(',') === 'quoted-id,custom-id' &&
        seats.join(',') === '1,2,7'
        ? { outcome: 'covered' }
        : { outcome: 'incomplete', issues: [{ code: 'SCRIPT_UNSUPPORTED', roleIds: [], message: '组合或席位不适用' }] }
    },
    initialize(_setup, now) {
      const select = window('select', 1, now + 10, 'A', 'B')
      const guard = window('guard', 2, now + 8, 'protect')
      return {
        state: { select, guard, protected: false, target: null },
        windows: [select, guard],
        events: [effect([1], 'private-setup'), effect('public', 'open')],
      }
    },
    resolve(state, resolution, now) {
      switch (resolution.window.id) {
        case 'guard': {
          state.protected = resolution.type === 'choice'
          if (state.protected) state.select = { ...state.select, candidates: state.select.candidates.filter(c => c.id !== 'A') }
          return { state, windows: state.target ? [] : [state.select], events: [effect([2], 'guard-resolved')] }
        }
        case 'select': {
          if (resolution.type === 'timeout') return { state, windows: [], events: [effect([1], 'selection-skipped')] }
          if (resolution.type !== 'choice') throw new Error('Expected choice')
          state.target = resolution.candidateId
          return {
            state, windows: [window('review', 'moderator', now + 5, 'confirm', 'replace')],
            events: [effect([1], 'proposed', state.target), effect(['moderator'], 'review-required', state.target)],
          }
        }
        case 'review': {
          const replace = resolution.type === 'choice' && resolution.candidateId === 'replace'
          return {
            state, windows: [window('cleanup', 7, now + 4, 'close')],
            events: [
              effect('public', replace ? 'effect-replaced' : 'effect-confirmed'),
              effect([7], 'private-result', { target: replace ? 'C' : state.target, protected: state.protected }),
            ],
          }
        }
        case 'cleanup': {
          state.protected = false
          return {
            state, windows: [],
            events: [effect('public', 'closed', { protected: state.protected, timedOut: resolution.type === 'timeout' })],
          }
        }
        default: throw new Error('Unexpected window')
      }
    },
  }
}

function config(module: RuleModule<State> | null = stub()): RuleMatchConfig<State> {
  return { script, seats, binding, module }
}

function start(module = stub()) {
  const result = RuleMatch.start(config(module), 0)
  assert.ok(result.ok)
  let sequence = 0
  const send = (actor: RuleActor, action: RuleAction, now: number, epoch = 0, requestId = `r-${++sequence}`) =>
    result.match.dispatch(actor, { requestId, epoch, action }, now)
  return { match: result.match, send }
}

const choose = (windowId: string, candidateId: string): RuleAction => ({ type: 'rule.choose', windowId, candidateId })
const tick = { type: 'tick' } as const

test('absence and exact version mismatch report every unbound role and block initialization', () => {
  const module = stub()
  module.initialize = () => { throw new Error('must not initialize') }
  const missing = RuleMatch.start({ ...config(null), binding: null }, 0)
  const mismatched = RuleMatch.start({ ...config(module), binding: { ...binding, version: '2.1.1' } }, 0)
  for (const result of [missing, mismatched]) {
    assert.equal(result.ok, false)
    assert.equal(result.coverage.automatic, false)
    assert.deepEqual(result.coverage.issues.filter(i => i.code === 'ROLE_UNBOUND').map(i => i.roleIds), [
      ['quoted-id'], ['custom-id'],
    ])
    assert.ok(result.coverage.issues.some(i => i.code === 'INTERACTION_UNVERIFIED'))
  }
  assert.equal(missing.coverage.issues[0]?.code, 'MODULE_REQUIRED')
  assert.equal(mismatched.coverage.issues[0]?.code, 'MODULE_UNAVAILABLE')
})

test('whole-script assessment combines explicit interaction gaps with unbound roles and fails closed', () => {
  const module = stub()
  module.roleIds = ['quoted-id']
  module.assess = () => ({
    outcome: 'incomplete',
    issues: [{ code: 'INTERACTION_UNVERIFIED', roleIds: ['quoted-id', 'custom-id'], message: '组合替换效果未验证' }],
  })
  const report = assessRuleCoverage(config(module))
  assert.equal(report.automatic, false)
  assert.deepEqual(report.issues.map(issue => issue.code), ['ROLE_UNBOUND', 'INTERACTION_UNVERIFIED'])
  assert.equal(report.issues[1]?.message, '组合替换效果未验证')

  module.roleIds = ['quoted-id', 'custom-id']
  module.assess = () => ({ outcome: 'incomplete', issues: [] })
  assert.equal(RuleMatch.start(config(module), 0).ok, false)
  assert.equal(assessRuleCoverage({ ...config(module), seats: [1, 1] }).issues[0]?.code, 'SEATS_UNSUPPORTED')
  module.assess = () => { throw new Error('Unavailable') }
  assert.equal(assessRuleCoverage(config(module)).issues[0]?.code, 'MODULE_ASSESSMENT_FAILED')
  assert.deepEqual(assessRuleCoverage(config()), { binding, automatic: true, issues: [] })
})

test('commits guarded targets, a second-stage replacement, and timed state cleanup with isolated replay', () => {
  const { match, send } = start()
  assert.equal(match.nextDeadline, 8)
  const outsider = match.view(7, 0)
  assert.equal(match.view(1, 0).windows[0]?.id, 'select')
  assert.deepEqual(match.view('moderator', 0), { ...outsider, viewer: 'moderator' })
  assert.equal(send(7, choose('select', 'A'), 0).ok, false)

  assert.equal(send(2, choose('guard', 'protect'), 1).ok, true)
  assert.deepEqual(match.view(7, 1), outsider)
  assert.deepEqual(match.view(1, 1).windows[0]?.candidates.map(c => c.id), ['B'])
  assert.equal(send(1, choose('select', 'A'), 1).ok, false)
  assert.equal(send(1, choose('select', 'B'), 2, 0, 'select-B').ok, true)
  assert.deepEqual(match.view(7, 2), outsider)
  assert.deepEqual(match.view(1, 2).windows, [])
  assert.deepEqual(match.view('moderator', 2).windows.map(w => w.id), ['review'])
  assert.equal(send(1, choose('review', 'replace'), 2).ok, false)
  assert.equal(send('moderator', choose('review', 'replace'), 3).ok, true)
  assert.equal(match.nextDeadline, 7)

  const exact = send(1, choose('select', 'B'), 3, 0, 'select-B')
  assert.deepEqual(exact, { ok: true, requestId: 'select-B', replayed: true })
  assert.deepEqual(send(1, choose('select', 'A'), 3, 0, 'select-B'),
    { ok: false, requestId: 'select-B', code: 'REQUEST_CONFLICT' })
  assert.deepEqual(match.view(7, 3, outsider.cursor).events, [
    { cursor: outsider.cursor + 1, data: effect('public', 'effect-replaced').data, at: 3 },
    { cursor: outsider.cursor + 2, data: effect([7], 'private-result', { target: 'C', protected: true }).data, at: 3 },
  ])
  const actorOne = match.view(1, 3)
  assert.deepEqual(actorOne.events.map(event => event.data.type === 'rule.effect' ? event.data.kind : event.data.candidateId),
    ['private-setup', 'open', 'B', 'proposed', 'effect-replaced'])
  assert.deepEqual(match.view('moderator', 3).events.map(event =>
    event.data.type === 'rule.effect' ? event.data.kind : event.data.candidateId),
  ['open', 'review-required', 'replace', 'effect-replaced'])

  assert.deepEqual(send(1, choose('select', 'B'), 7, 0, 'select-B'), exact)
  assert.equal(match.nextDeadline, 7)
  assert.deepEqual(send(7, choose('cleanup', 'close'), 7, 0, 'at-deadline'),
    { ok: false, requestId: 'at-deadline', code: 'EXPIRED' })
  assert.equal(send('system', tick, 7, 0, 'tick-cleanup').ok, true)
  assert.deepEqual(send('system', tick, 7, 0, 'tick-cleanup'),
    { ok: true, requestId: 'tick-cleanup', replayed: true })
  assert.equal(match.nextDeadline, null)
  const closed = effect('public', 'closed', { protected: false, timedOut: true }).data
  assert.deepEqual(match.view(1, 7, actorOne.cursor).events, [{ cursor: actorOne.cursor + 1, data: closed, at: 7 }])
  const final = match.view(7, 7)
  assert.deepEqual(final.events.at(-2)?.data, {
    type: 'rule.choice', window: window('cleanup', 7, 7, 'close'), candidateId: null, at: 7,
  })
  assert.deepEqual(final.events.at(-1)?.data, closed)
})

test('failWindow 只把本人的当前窗口按未提交结算，不代选、不推进其它窗口或全局时钟', () => {
  const module = stub()
  const resolve = module.resolve
  const resolved: string[] = []
  module.resolve = (state, resolution, now) => {
    resolved.push(`${resolution.window.id}:${resolution.type}`)
    if (resolution.type === 'timeout' && resolution.window.id === 'select') {
      return { state, windows: [state.guard], events: [effect([1], 'selection-skipped', { timedOut: true })] }
    }
    return resolve(state, resolution, now)
  }
  const { match } = start(module)
  assert.equal(match.failWindow(7, 'select', 1), false, '不能替控制其他席位的窗口失败')
  assert.equal(match.failWindow(1, 'unknown', 1), false)
  assert.equal(match.failWindow(1, 'select', 10), false, '已到期的窗口不走失败接口重复结算')
  assert(match.view(1, 1).windows.some(window => window.id === 'select'))
  assert.equal(match.failWindow(1, 'select', 7), true)
  assert.equal(match.failWindow(1, 'select', 7), false, '已完成窗口不可再次失败结算')
  assert.deepEqual(resolved, ['select:timeout'], '失败接口只结算目标窗口')
  assert.deepEqual(match.view(1, 7).events.filter(event => event.data.type === 'rule.effect').map(event =>
    event.data.type === 'rule.effect' ? event.data.kind : ''), ['private-setup', 'open', 'selection-skipped'])
  assert.deepEqual(match.view(2, 7).windows.map(window => window.id), ['guard'], '其它本人窗口保持不变')
  const own = match.view(1, 7).events.findLast(event => event.data.type === 'rule.choice')
  assert(own && own.data.type === 'rule.choice' && own.data.candidateId === null, '未提交记录没有代选候选')

  // 若目标本人窗口已过期，仅拒绝；不替其它同时过期的席位窗口推进全局时钟。
  const late = start(stub()).match
  assert.equal(late.failWindow(1, 'select', 10), false)
  assert.equal(late.failWindow(2, 'guard', 10), false)
})

test('new controllers get the remaining window and authorized replay under a fresh epoch', () => {
  const { match, send } = start()
  assert.equal(send('system', tick, 7).ok, false)
  assert.equal(send(1, tick, 8).ok, false)
  assert.equal(send('system', tick, 8).ok, true)
  assert.equal(match.replaceControl(1), 1)
  assert.deepEqual(send(1, choose('select', 'B'), 9, 0, 'stale'),
    { ok: false, requestId: 'stale', code: 'STALE_CONTROL' })
  const view = match.view(1, 9)
  assert.equal(view.epoch, 1)
  assert.equal(view.events[0]?.data.type, 'rule.effect')
  assert.deepEqual(view.windows.map(w => w.id), ['select'])
  assert.equal(send(1, choose('select', 'A'), 9, 1, 'after-takeover').ok, true)
  assert.equal(match.dispatch(1, { requestId: 'forged', epoch: 1, action: choose('review', 'replace'), actor: 'moderator' }, 9).ok, false)
})

test('an overdue private window invalidates another target before a later choice or view', () => {
  const module = stub()
  const resolve = module.resolve
  module.resolve = (state, resolution, now) => {
    if (resolution.type !== 'timeout' || resolution.window.id !== 'guard') return resolve(state, resolution, now)
    state.select = { ...state.select, candidates: state.select.candidates.filter(candidate => candidate.id !== 'A') }
    return { state, windows: [state.select], events: [effect([2], 'guard-expired')] }
  }

  const { match, send } = start(module)
  const viewerSeven = match.view(7, 0)
  assert.equal(send(1, choose('select', 'A'), 9).ok, false)
  assert.deepEqual(match.view(7, 9), viewerSeven)
  assert.deepEqual(match.view(1, 9).windows[0]?.candidates.map(candidate => candidate.id), ['B'])
  assert.equal(send(1, choose('select', 'B'), 9).ok, true)
  assert.equal(send('system', tick, 9).ok, false)
  assert.ok(match.view(2, 9).events.some(event => event.data.type === 'rule.choice' && event.data.candidateId === null))

  const viewFirst = start(module)
  assert.deepEqual(viewFirst.match.view(1, 8).windows[0]?.candidates.map(candidate => candidate.id), ['B'])
  assert.equal(viewFirst.send(1, choose('select', 'A'), 8).ok, false)
})

test('a malformed module transition does not mutate state, windows, history or the retry ledger', () => {
  const module = stub()
  const resolve = module.resolve
  let failOnce = true
  module.resolve = (state, resolution, now) => {
    if (!failOnce) {
      assert.equal(state.protected, false)
      return resolve(state, resolution, now)
    }
    failOnce = false
    state.protected = true
    return { state, windows: [], events: [effect([99], 'not-visible-to-anyone')] }
  }
  const { match, send } = start(module)
  const before = match.view(1, 0)
  assert.throws(() => send(1, choose('select', 'B'), 2, 0, 'retry'), /受众/)
  assert.deepEqual(match.view(1, 2), before)
  assert.deepEqual(send(1, choose('select', 'B'), 2, 0, 'retry'),
    { ok: true, requestId: 'retry', replayed: false })
})

type AdjudicatedState = { value: number; window: RuleWindow }
const ruling: RuleRuling = { mode: 'normal', reason: '依据角色资料结算', sources: ['test:rules'], tools: [] }
const adjudicate = (windowId: string, value: RuleRuling = ruling): RuleAction => ({ type: 'rule.adjudicate', windowId, ruling: value })
const intervene = (windowId: string, sourceSeat = 1): RuleAction => ({ type: 'rule.intervene', windowId, sourceSeat, reason: '处理未验证交互' })

function adjudicatedStub(initialAdjudication = true): RuleModule<AdjudicatedState> {
  const adjudication = { seat: 1, roleId: 'custom-id', hook: 'night', rules: '角色能力资料', reminders: ['仅主持可读'] }
  return {
    binding, roleIds: script.roles.map(role => role.id), assess: () => ({ outcome: 'covered' }),
    initialize(_setup, now) {
      const initial = initialAdjudication
        ? { ...window('ruling', 'moderator', now + 10, '不能代替裁定'), adjudication }
        : window('player-choice', 1, now + 10, 'A')
      return { state: { value: 0, window: initial }, windows: [initial], events: [] }
    },
    resolve(state) { throw new Error(`不应以普通选择消费 ${state.window.id}`) },
    adjudicate(state, current, input) {
      if (input.reason === '拒绝') { state.value = 99; return null }
      state.value++
      return { state, windows: [], events: [effect(['moderator'], 'ruling-audit', { windowId: current.id, reason: input.reason })] }
    },
    intervene(state, current, sourceSeat, reason, now) {
      if (sourceSeat !== 1) { state.value = 99; return null }
      state.window = { ...window(`ruling-${current.id}`, 'moderator', now + 10), adjudication }
      return { state, windows: [state.window], events: [effect(['moderator'], 'intervention', reason)] }
    },
    grimoire(state) { return { value: state.value, secretRole: 'custom-id' } },
  }
}

function adjudicatedMatch(module = adjudicatedStub()) {
  const result = RuleMatch.start({ script, seats, binding, module }, 0)
  assert(result.ok)
  let sequence = 0
  const send = (actor: RuleActor, action: RuleAction, now = 1, epoch = 0, requestId = `adjudicated-${++sequence}`) =>
    result.match.dispatch(actor, { requestId, epoch, action }, now)
  return { match: result.match, send }
}

test('only the moderator may adjudicate, with control, deadline and request deduplication checks', () => {
  const { match, send } = adjudicatedMatch()
  assert.equal(send(1, adjudicate('ruling')).ok, false)
  assert.equal(send('system', adjudicate('ruling')).ok, false)
  assert.equal(send('moderator', adjudicate('unknown')).ok, false)
  assert.equal(send('moderator', choose('ruling', '不能代替裁定')).ok, false)
  assert.equal(match.replaceControl('moderator'), 1)
  assert.deepEqual(send('moderator', adjudicate('ruling'), 1, 0, 'stale-ruling'),
    { ok: false, requestId: 'stale-ruling', code: 'STALE_CONTROL' })
  assert.equal(send('moderator', adjudicate('ruling'), 1, 1, 'ruling-once').ok, true)
  const after = match.view('moderator', 1)
  assert.deepEqual(after.grimoire, { value: 1, secretRole: 'custom-id' })
  assert.deepEqual(after.windows, [])
  assert.deepEqual(send('moderator', adjudicate('ruling'), 2, 1, 'ruling-once'),
    { ok: true, requestId: 'ruling-once', replayed: true })
  assert.deepEqual(match.view('moderator', 2), after)
  assert.equal(send('moderator', adjudicate('ruling'), 2, 1).ok, false)
  assert.equal(send('moderator', adjudicate('ruling', { ...ruling, reason: '改变裁定' }), 2, 1, 'ruling-once').ok, false)

  const expiring = adjudicatedMatch()
  assert.deepEqual(expiring.send('moderator', adjudicate('ruling'), 10, 0, 'late-ruling'),
    { ok: false, requestId: 'late-ruling', code: 'EXPIRED' })
})

test('moderator interventions replace a player window and cannot be requested by players', () => {
  const { match, send } = adjudicatedMatch(adjudicatedStub(false))
  assert.equal(send(1, intervene('player-choice')).ok, false)
  assert.equal(send('moderator', adjudicate('player-choice')).ok, false)
  assert.equal(send('moderator', intervene('player-choice', 7)).ok, false)
  assert.equal(send('moderator', intervene('player-choice'), 1, 0, 'intervene-once').ok, true)
  assert.deepEqual(match.view(1, 1).windows, [])
  assert.equal(match.view('moderator', 1).windows[0]?.id, 'ruling-player-choice')
  assert.equal(send(1, choose('player-choice', 'A'), 2).ok, false)
  assert.deepEqual(send('moderator', intervene('player-choice'), 2, 0, 'intervene-once'),
    { ok: true, requestId: 'intervene-once', replayed: true })
  assert.equal(send('moderator', adjudicate('ruling-player-choice'), 2).ok, true)
  assert.deepEqual(match.view('moderator', 2).grimoire, { value: 1, secretRole: 'custom-id' })
  assert.deepEqual(match.view(7, 2).events, [])
})

test('rejected adjudication leaves state and retry ledger unchanged, and grimoire is isolated', () => {
  const module = adjudicatedStub()
  const { match, send } = adjudicatedMatch(module)
  const before = match.view('moderator', 0)
  assert.equal(send('moderator', adjudicate('ruling', { ...ruling, reason: '拒绝' }), 1, 0, 'retry-ruling').ok, false)
  assert.deepEqual(match.view('moderator', 1), before)
  assert.equal(send('moderator', adjudicate('ruling'), 1, 0, 'retry-ruling').ok, true)
  for (const seat of seats) assert.equal(Object.hasOwn(match.view(seat, 1), 'grimoire'), false)
  const view = match.view('moderator', 1)
  ;(view.grimoire as { value: number }).value = 99
  assert.deepEqual(match.view('moderator', 1).grimoire, { value: 1, secretRole: 'custom-id' })
  module.grimoire = () => null
  assert.deepEqual(match.view('moderator', 1).grimoire, { value: 1, secretRole: 'custom-id' })
})

test('grimoire projection cannot modify the authority state', () => {
  const module = adjudicatedStub()
  module.grimoire = state => {
    const original = state.value
    state.value = 99
    return { value: original }
  }
  const { match, send } = adjudicatedMatch(module)
  assert.deepEqual(match.view('moderator', 0).grimoire, { value: 0 })
  assert.deepEqual(match.view('moderator', 0).grimoire, { value: 0 })
  assert.equal(send('moderator', adjudicate('ruling')).ok, true)
  assert.deepEqual(match.view('moderator', 1).grimoire, { value: 1 })
})

test('adjudication and interventions are unavailable on modules without those entrypoints', () => {
  const { send } = start()
  assert.equal(send('moderator', intervene('select'), 1).ok, false)
  const module = adjudicatedStub()
  delete module.adjudicate
  delete module.intervene
  delete module.grimoire
  const unsupported = adjudicatedMatch(module)
  assert.equal(unsupported.send('moderator', adjudicate('ruling')).ok, false)
  assert.equal(unsupported.send('moderator', intervene('ruling')).ok, false)
  assert.equal(Object.hasOwn(unsupported.match.view('moderator', 1), 'grimoire'), false)
})

test('invalid adjudication transitions cannot retain the consumed window or publish to an invalid audience', () => {
  for (const retainWindow of [true, false]) {
    const module = adjudicatedStub()
    module.adjudicate = state => {
      state.value = 99
      return { state, windows: retainWindow ? [state.window] : [],
        events: retainWindow ? [] : [effect([99], 'invalid-audience')] }
    }
    const { match, send } = adjudicatedMatch(module)
    const before = match.view('moderator', 0)
    assert.throws(() => send('moderator', adjudicate('ruling'), 1, 0, 'invalid-transition'), retainWindow ? /窗口/ : /受众/)
    assert.deepEqual(match.view('moderator', 1), before)
  }
})


test('裁定窗口声明 allowedOps 时，rule-match 拒绝越权操作且保留旧窗口无白名单行为', () => {
  const module = adjudicatedStub(true)
  const initialize = module.initialize
  module.initialize = (setup, now) => {
    const initial = initialize(setup, now)
    const window = initial.windows[0]!
    window.adjudication = { ...window.adjudication!, allowedOps: ['mark'], constraints: ['只能写标记'] }
    return { ...initial, windows: [window] }
  }
  const { match, send } = adjudicatedMatch(module)
  const window = match.view('moderator', 0).windows[0]!
  assert.deepEqual(window.adjudication?.allowedOps, ['mark'])
  assert.deepEqual(window.adjudication?.constraints, ['只能写标记'])
  const denied = send('moderator', adjudicate('ruling', { ...ruling, tools: [{ op: 'wake', target: 1, awake: true }] }))
  assert.deepEqual(denied, { ok: false, requestId: denied.requestId, code: 'NOT_ALLOWED' })
  assert.equal(match.view('moderator', 1).windows[0]?.id, window.id, '越权拒绝不关闭原窗口')
  const allowed = send('moderator', adjudicate('ruling', {
    ...ruling, tools: [{ op: 'mark', id: 'm1', target: 1, label: '标记', value: true, expires: null }],
  }))
  assert.equal(allowed.ok, true)
})

test('未声明 allowedOps 的 night 裁定窗口拒绝 suppressDeaths，显式声明后才接受', () => {
  const { match, send } = adjudicatedMatch()
  const window = match.view('moderator', 0).windows[0]!
  assert.equal(window.adjudication?.hook, 'night')
  assert.equal(window.adjudication?.allowedOps, undefined)
  const denied = send('moderator', adjudicate('ruling', { ...ruling,
    tools: [{ op: 'suppressDeaths', suppressDemon: true }] }))
  assert.deepEqual(denied, { ok: false, requestId: denied.requestId, code: 'NOT_ALLOWED' })
  assert.equal(match.view('moderator', 1).windows[0]?.id, window.id, '拒绝 suppressDeaths 不关闭原窗口')
  assert.equal(send('moderator', adjudicate('ruling', { ...ruling,
    tools: [{ op: 'mark', id: 'm1', target: 1, label: '标记', value: true, expires: null }] })).ok, true,
  '未声明窗口继续接受旧操作')

  const module = adjudicatedStub(true)
  const initialize = module.initialize
  module.initialize = (setup, now) => {
    const initial = initialize(setup, now)
    const declared = initial.windows[0]!
    declared.adjudication = { ...declared.adjudication!, allowedOps: ['suppressDeaths'] }
    return { ...initial, windows: [declared] }
  }
  const declared = adjudicatedMatch(module)
  assert.equal(declared.send('moderator', adjudicate('ruling', { ...ruling,
    tools: [{ op: 'suppressDeaths', suppressDemon: true }] })).ok, true, '显式声明 allowedOps 后接受')
})

test('猜测窗口拒绝混合表中的非跳过选择，座位和角色候选分别校验', () => {
  const module = stub()
  module.initialize = (_setup, now) => {
    const guess: RuleWindow = {
      ...window('guess', 2, now + 10, '2', '7', 'role', '提交猜测', '跳过'),
      input: 'guess', visibility: 'private', maxGuesses: 6, guessSeats: ['2'], guessRoles: ['7', 'role'],
    }
    return { state: { select: guess, guard: guess, protected: false, target: null }, windows: [guess], events: [] }
  }
  module.resolve = (state, resolution) => {
    assert(resolution.type === 'guesses' || resolution.type === 'choice' && resolution.candidateId === '跳过')
    return { state, windows: [], events: [] }
  }
  const { match, send } = start(module)
  for (const candidate of ['2', '7', 'role', '提交猜测']) {
    assert.equal(send(2, choose('guess', candidate), 1).ok, false)
  }
  assert.equal(send(2, { type: 'rule.speak', windowId: 'guess', text: '猜测' }, 1).ok, false)
  for (const guess of [{ seat: 7, roleId: 'role' }, { seat: 2, roleId: '2' }, { seat: 2, roleId: '提交猜测' }]) {
    assert.equal(send(2, { type: 'rule.guess', windowId: 'guess', guesses: [guess] }, 1).ok, false)
  }
  const guesses = Array.from({ length: 6 }, () => ({ seat: 2, roleId: '7' }))
  assert.equal(send(2, { type: 'rule.guess', windowId: 'guess', guesses: [...guesses, guesses[0]!] }, 1).ok, false)
  assert.equal(match.view(2, 1).windows[0]?.id, 'guess')
  assert.deepEqual(match.view(2, 1).events, [])
  assert.equal(send(2, { type: 'rule.guess', windowId: 'guess', guesses }, 2).ok, true)
  assert.deepEqual(match.publicView(2).events, [])
  assert.equal(start(module).send(2, choose('guess', '跳过'), 1).ok, true)
})

test('猜测窗口不能缺少上限或任一候选组', () => {
  for (const field of ['maxGuesses', 'guessSeats', 'guessRoles'] as const) {
    const module = stub()
    module.initialize = (_setup, now) => {
      const guess: RuleWindow = {
        ...window('guess', 2, now + 10, '2', 'role'),
        input: 'guess', maxGuesses: 1, guessSeats: ['2'], guessRoles: ['role'],
      }
      delete guess[field]
      return { state: { select: guess, guard: guess, protected: false, target: null }, windows: [guess], events: [] }
    }
    assert.throws(() => start(module), /无效或重复的行动窗口/)
  }
})


test('其他窗口先超时推进时，用更新后的猜测候选组校验提交', () => {
  const module = stub()
  const initialize = module.initialize
  module.initialize = (setup, now) => {
    const initial = initialize(setup, now)
    const guess: RuleWindow = { ...initial.state.select, input: 'guess', maxGuesses: 1,
      candidates: [{ id: '2', label: '二号位' }, { id: 'role', label: '候选角色' }],
      guessSeats: ['2'], guessRoles: ['role'] }
    return { ...initial, state: { ...initial.state, select: guess }, windows: [guess, initial.state.guard] }
  }
  module.resolve = (state, resolution) => {
    assert.equal(resolution.type, 'timeout', '已失效的猜测不能进入规则结算')
    return { state, windows: [{ ...state.select, guessRoles: [] }], events: [] }
  }
  const { match, send } = start(module)
  const receipt = send(1, { type: 'rule.guess', windowId: 'select', guesses: [{ seat: 2, roleId: 'role' }] }, 8)
  assert(!receipt.ok)
  assert.equal(receipt.code, 'INVALID_COMMAND')
  assert.equal(match.view(1, 8).windows[0]?.id, 'select')
})
