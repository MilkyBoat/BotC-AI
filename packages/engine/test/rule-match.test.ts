import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { RuleAction, RuleActor, RuleAudience, RuleEffectEvent, RuleWindow } from '../../contracts/src/rules.ts'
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
    { cursor: outsider.cursor + 1, data: effect('public', 'effect-replaced').data },
    { cursor: outsider.cursor + 2, data: effect([7], 'private-result', { target: 'C', protected: true }).data },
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
  assert.deepEqual(match.view(1, 7, actorOne.cursor).events, [{ cursor: actorOne.cursor + 1, data: closed }])
  const final = match.view(7, 7)
  assert.deepEqual(final.events.at(-2)?.data, {
    type: 'rule.choice', window: window('cleanup', 7, 7, 'close'), candidateId: null, at: 7,
  })
  assert.deepEqual(final.events.at(-1)?.data, closed)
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
