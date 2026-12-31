import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import type { GrimoireTool, RuleActor, RuleRuling, RuleViewer, RuleWindow } from '../../contracts/src/rules.ts'
import { parseScriptJson } from '../../script-format/src/index.ts'
import { createMechanismModule, mechanismScriptDigest, readBaseMechanisms } from '../src/mechanism-rules.ts'
import type { Expression, Hook, MechanismRules, RoleMechanism, Step } from '../src/mechanism-schema.ts'
import { RuleMatch } from '../src/rule-match.ts'

const source = 'script:adjudication-fixture.json'
const base = readBaseMechanisms(JSON.parse(await readFile(new URL('../../../data/rule/roles.json', import.meta.url), 'utf8')).game)
const fn = (fn: typeof import('../src/mechanism-schema.ts').operations[number], ...args: Expression[]): Expression => ({ fn, args })
const get = (key: string): Expression => fn('get', key)
const set = (key: string, value: Expression): Step => ({ op: 'set', key, value })
const emit = (kind: string, data: Expression): Step => ({ op: 'emit', audience: ['moderator'], kind, data })
const hook = (hook: Hook, players: Expression = fn('players')): Step => ({ op: 'hook', hook, players, track: null })
const wait = (actor: Expression = 'moderator'): Step => ({ op: 'choose', actor, candidates: ['continue'], save: 'continued', timeoutMs: 600_000 })
const damage = (target: number): Step[] => [set('victim', target), set('deathCause', 'ability'), set('deathActor', 1), { op: 'call', flow: 'eliminate' }]
const blank = (): RoleMechanism['steps'] => ({ setup: [], firstNight: [], night: [], day: [], dawn: [], death: [],
  dayEnd: [], beforeDeath: [], afterDeath: [], nomination: [], afterVote: [], checkWin: [] })
const automatic = (id: string, steps: Partial<RoleMechanism['steps']> = {}): RoleMechanism => ({
  id, sources: [source], assumptions: [], gaps: [], steps: { ...blank(), ...steps },
})
const mediated = (id: string, triggers: Hook[], steps: Partial<RoleMechanism['steps']> = {}): RoleMechanism => ({
  ...automatic(id, steps), gaps: ['此能力需要说书人按资料裁定'],
  adjudication: { rules: '在当前触发时由说书人按规则处理，不执行本角色自动步骤。', hooks: triggers, reminders: ['核对来源、目标与期限'] },
})
/** 机制步骤本身声明了特殊胜负的角色，才允许裁定提交 win / holdWin。 */
const mediatedWin = (id: string, triggers: Hook[]): RoleMechanism => ({
  ...mediated(id, triggers, { checkWin: [set('winBlocked', true)] }),
})
const ordinary = () => [automatic('second'), automatic('target'), automatic('spare'), automatic('demon')]
const poison = (id: string, target: number, policy: 'persistent' | 'source-active' = 'persistent'): Extract<GrimoireTool, { op: 'effect' }> => ({
  op: 'effect', id, target, status: 'poisoned', expires: null, policy,
})

function fixture(roles: RoleMechanism[], start: Step[]) {
  const parsed = parseScriptJson(JSON.stringify(roles.map(role => ({ id: role.id, name: role.id,
    ability: '裁定测试', team: role.id === 'demon' ? 'demon' : 'townsfolk', firstNight: 0, otherNight: 0 }))))
  assert(parsed.ok)
  const script = parsed.document
  const game = structuredClone(base)
  game.flows.find(flow => flow.id === 'start')!.steps = [set('phase', 'day'), set('dayNumber', 1), ...start]
  const inputs = [...new Set(roles.flatMap(role => role.sources))]
  const rules: MechanismRules = { format: 'mechanism-rules/1', scriptDigest: mechanismScriptDigest(script), inputs, game, roles }
  const module = createMechanismModule(rules, roles.map(role => role.id))
  const result = RuleMatch.start({ script, seats: roles.map((_, i) => i + 1), binding: module.binding, module }, 0)
  assert(result.ok, JSON.stringify(result.coverage))
  const match = result.match
  let now = 0
  let requests = 0
  const view = (viewer: RuleViewer = 'moderator', after = 0) => match.view(viewer, now, after)
  const dispatch = (actor: RuleActor, action: unknown, requestId = `adjudication-${++requests}`, epoch = actor === 'system' ? 0 : view(actor).epoch) =>
    match.dispatch(actor, { requestId, epoch, action }, ++now)
  const window = () => {
    const window = view().windows[0]
    assert(window?.adjudication, '缺少主持裁定窗口')
    return window
  }
  const adjudicate = (tools: GrimoireTool[], mode: RuleRuling['mode'] = 'normal') => {
    const current = window()
    const receipt = dispatch('moderator', { type: 'rule.adjudicate', windowId: current.id,
      ruling: { mode, reason: '按测试规则结算本次触发', sources: [source], tools } })
    assert(receipt.ok, JSON.stringify(receipt))
    return current
  }
  const choose = (actor: RuleViewer = 'moderator', candidateId = 'continue') => {
    const window = view(actor).windows.find(window => window.candidates.some(candidate => candidate.id === candidateId))
    assert(window, `操作者 ${actor} 缺少选项 ${candidateId}`)
    const receipt = dispatch(actor, { type: 'rule.choose', windowId: window.id, candidateId })
    assert(receipt.ok, JSON.stringify(receipt))
  }
  const events = (viewer: RuleViewer = 'moderator', after = 0) => view(viewer, after).events.flatMap(event => event.data.type === 'rule.effect' ? [event.data] : [])
  const effect = (kind: string) => events().findLast(event => event.kind === kind)?.data
  const advanceTime = (at: number) => { now = at; return view() }
  return { match, view, dispatch, window, adjudicate, choose, events, effect, advanceTime }
}

test('裁定模式跳过自动技能且仅提交一次工具事务', () => {
  const game = fixture([mediated('judge', ['day'], { day: [emit('automatic-must-not-run', true)] }), ...ordinary()],
    [hook('day', [1]), emit('after-ruling', true), wait()])
  assert.equal(game.effect('after-ruling'), undefined)
  const current = game.window()
  const action = { type: 'rule.adjudicate', windowId: current.id, ruling: {
    mode: 'normal', reason: '本次只发私有提示', sources: [source], tools: [{ op: 'message', audience: [3], text: '私有提示' }],
  } }
  const receipt = game.dispatch('moderator', action, 'same-ruling')
  assert(receipt.ok)
  assert.deepEqual(game.dispatch('moderator', action, 'same-ruling'), { ok: true, requestId: 'same-ruling', replayed: true })
  assert.equal(game.effect('automatic-must-not-run'), undefined)
  assert.equal(game.effect('after-ruling'), true)
  assert.equal(game.events().filter(event => event.kind === 'adjudication-applied').length, 1)
  assert.equal(game.events(3).filter(event => event.kind === 'adjudicated-message').length, 1)
  assert.equal(game.events(2).filter(event => event.kind === 'adjudicated-message').length, 0)
})

test('玩家无法读魔典、消费裁定窗口或提交主持事务，来源必须匹配角色', () => {
  const game = fixture([mediated('judge', ['day']), ...ordinary()], [hook('day', [1]), wait()])
  const window = game.window()
  assert(game.view().grimoire)
  assert.deepEqual(window.adjudication?.sources, [source])
  for (const seat of [1, 2, 3, 4, 5]) {
    assert(!Object.hasOwn(game.view(seat), 'grimoire'))
    assert.equal(game.view(seat).windows.length, 0)
    assert(!game.events(seat).some(event => event.kind === 'adjudication-required'))
  }
  const action = { type: 'rule.adjudicate', windowId: window.id,
    ruling: { mode: 'normal', reason: '按资料裁定', sources: [source], tools: [] } }
  assert.equal(game.dispatch(1, action).ok, false)
  assert.equal(game.dispatch('moderator', { type: 'rule.choose', windowId: window.id, candidateId: 'adjudicate' }).ok, false)
  assert.equal(game.dispatch('moderator', { ...action, ruling: { ...action.ruling, sources: ['script:foreign.json'] } }).ok, false)
  assert.equal(game.window().id, window.id)
  assert(!game.events().some(event => event.kind === 'adjudication-applied'))
})

test('多工具中存在无效席位时整笔回滚，不写标记也不关闭窗口', () => {
  const game = fixture([mediated('judge', ['day']), ...ordinary()], [hook('day', [1]), wait()])
  const before = game.view().grimoire
  const window = game.window()
  const receipt = game.dispatch('moderator', { type: 'rule.adjudicate', windowId: window.id, ruling: {
    mode: 'normal', reason: '应该整笔拒绝', sources: [source], tools: [
      { op: 'mark', id: 'would-be-written', target: 3, label: '记忆', value: 1, expires: null },
      { op: 'alignment', target: 99, alignment: 'evil' },
    ],
  } })
  assert.equal(receipt.ok, false)
  assert.deepEqual(game.view().grimoire, before)
  assert.equal(game.window().id, window.id)
})

test('记忆标记不影响能力，实际中毒效果影响 active', () => {
  const game = fixture([mediated('judge', ['day']), ...ordinary()], [hook('day', [1]),
    emit('after-mark', fn('active', 3)), hook('day', [1]), emit('after-effect', fn('active', 3)), wait()])
  game.adjudicate([{ op: 'mark', id: 'poison-note', target: 3, label: '中毒备忘', value: true, expires: null }])
  assert.equal(game.effect('after-mark'), true)
  game.adjudicate([poison('real-poison', 3)])
  assert.equal(game.effect('after-effect'), false)
})

test('不同来源效果叠加，撤销本来源不清除另一来源', () => {
  const game = fixture([mediated('judge', ['day']), mediated('second', ['day']), ...ordinary().slice(1)], [
    hook('day', [1]), hook('day', [2]), hook('day', [1]), emit('still-poisoned', get('poisoned')),
    hook('day', [2]), emit('cleared', get('poisoned')), wait(),
  ])
  game.adjudicate([poison('source-one', 3)])
  game.adjudicate([poison('source-two', 3)])
  game.adjudicate([{ op: 'remove', id: 'source-one' }])
  assert.deepEqual(game.effect('still-poisoned'), [3])
  game.adjudicate([{ op: 'remove', id: 'source-two' }])
  assert.deepEqual(game.effect('cleared'), [])
})

test('来源暂时失能只暂停 source-active 效果，恢复后仍在期限内继续生效', () => {
  const game = fixture([mediated('judge', ['day']), mediated('second', ['day']), ...ordinary().slice(1)], [
    hook('day', [1]), emit('initial-active', fn('active', 3)), hook('day', [2]),
    emit('while-source-poisoned', fn('active', 3)), hook('day', [2]), emit('after-source-recovers', fn('active', 3)), wait(),
  ])
  game.adjudicate([poison('dependent-poison', 3, 'source-active')])
  assert.equal(game.effect('initial-active'), false)
  game.adjudicate([poison('source-disabled', 1)])
  assert.equal(game.effect('while-source-poisoned'), true)
  game.adjudicate([{ op: 'remove', id: 'source-disabled' }])
  assert.equal(game.effect('after-source-recovers'), false)
})

test('持续效果与记忆标记在 night、dawn、dayEnd 边界到期', async t => {
  for (const boundary of ['night', 'dawn', 'dayEnd'] as const) await t.test(boundary, () => {
    const expire: Step = boundary === 'night' ? set('phase', 'night') : hook(boundary, [])
    const game = fixture([mediated('judge', ['day']), ...ordinary()], [hook('day', [1]),
      emit('before-expiry', get('poisoned')), expire, emit('after-expiry', get('poisoned')), wait()])
    game.adjudicate([
      { ...poison('until-boundary', 3), expires: { phase: boundary, day: 1 } },
      { op: 'mark', id: 'expiring-note', target: 3, label: '阶段记忆', value: true, expires: { phase: boundary, day: 1 } },
    ])
    assert.deepEqual(game.effect('before-expiry'), [3])
    assert.deepEqual(game.effect('after-expiry'), [])
    const grimoire = game.view().grimoire as { marks: unknown[]; effects: unknown[] }
    assert.deepEqual(grimoire.marks, [])
    assert.deepEqual(grimoire.effects, [])
  })
})

test('裁定超时 fail-closed 中止本局，不重复重开窗口，也不伪造裁定已执行', () => {
  const game = fixture([mediated('judge', ['day']), ...ordinary()], [hook('day', [1]), emit('continued', true), wait()])
  const old = game.window()
  const view = game.advanceTime(old.expiresAt)
  assert.deepEqual(view.windows, [], '超时关闭当前裁定窗口，不重新打开同钩子窗口')
  assert.equal(game.effect('continued'), undefined, '未提交裁定不能越过技能继续主流程')
  assert.equal(game.effect('adjudication-applied'), undefined)
  const blocked = game.effect('adjudication-blocked') as Record<string, unknown>
  assert.equal(blocked.windowId, old.id)
  assert.equal(blocked.hook, 'day')
  assert.equal(blocked.seat, 1)
  assert.equal(blocked.unsubmitted, false)
  assert.deepEqual(game.effect('game-stopped'), { reason: 'adjudication-blocked' }, '公开事件只给通用原因')
  assert.equal(game.dispatch('moderator', { type: 'rule.adjudicate', windowId: old.id,
    ruling: { mode: 'normal', reason: '迟到裁定', sources: [source], tools: [] } }).ok, false)
  assert.equal(game.match.daySummary()?.dayOpen, false)
})

test('裁定超时公开投影不泄露席位、角色、钩子或窗口，并关闭其它排队窗口', () => {
  const game = fixture([mediated('judge', ['day']), ...ordinary()], [hook('day', [1]), emit('continued', true), wait()])
  const old = game.window()
  game.advanceTime(old.expiresAt)
  const stopped = game.view(1).events.find(event =>
    event.data.type === 'rule.effect' && event.data.kind === 'game-stopped')!.data
  assert.equal(stopped.type, 'rule.effect')
  assert.deepEqual(stopped.data, { reason: 'adjudication-blocked' })
  assert.doesNotMatch(JSON.stringify(stopped), /mechanism-|roleId|"seat":|"hook":|"windowId":/)
  const moderator = game.events().find(event => event.kind === 'adjudication-blocked')!
  assert.equal(moderator.kind, 'adjudication-blocked')
  assert.equal((moderator.data as { seat: number }).seat, 1)
  assert.equal((moderator.data as { roleId: string }).roleId, 'judge')
  assert.equal((moderator.data as { hook: string }).hook, 'day')
  assert.equal(game.match.reanchorDay(old.expiresAt + 1), null)
  assert.equal(game.match.beginDayPhase('nomination', old.expiresAt + 1), false)
})

test('工具死亡沿统一 beforeDeath、death、afterDeath 顺序，再检查胜负', () => {
  const game = fixture([mediated('judge', ['day']), automatic('second', { beforeDeath: [emit('before', get('victim'))],
    afterDeath: [emit('after', get('victim'))] }), automatic('target', { death: [emit('death', fn('actor'))] }),
  automatic('spare'), automatic('demon')], [hook('day', [1]), emit('survivors', get('alive')), wait()])
  game.adjudicate([{ op: 'kill', target: 3, cause: 'ability' }])
  assert.deepEqual(game.events().filter(event => ['before', 'death', 'after'].includes(event.kind)).map(event => [event.kind, event.data]),
    [['before', 3], ['death', 3], ['after', 3]])
  assert.deepEqual(game.effect('survivors'), [1, 2, 4, 5])
  assert.equal(game.effect('game-over'), undefined)
  const win = fixture([mediated('judge', ['day']), ...ordinary()], [hook('day', [1]), emit('continued', true), wait()])
  win.adjudicate([{ op: 'kill', target: 5, cause: 'ability' }])
  assert.deepEqual(win.effect('game-over'), { winner: 'good' })
  assert.equal(win.effect('continued'), undefined)
})

test('主持死亡拦截和重定向保持死亡钩子的目标一致', async t => {
  for (const prevent of [true, false]) await t.test(prevent ? '拦截' : '重定向', () => {
    const game = fixture([mediated('judge', ['beforeDeath']), ...ordinary()], [...damage(3), emit('survivors', get('alive')), wait()])
    game.adjudicate([{ op: 'death', target: prevent ? 3 : 4, prevent }])
    if (!prevent) game.adjudicate([])
    assert.deepEqual(game.effect('survivors'), prevent ? [1, 2, 3, 4, 5] : [1, 2, 3, 5])
    assert.deepEqual(game.events().filter(event => event.kind === 'player-died').map(event => event.data),
      prevent ? [] : [{ player: 4, cause: 'ability' }])
  })
})

test('holdWin 同时暂停普通善恶胜利且不阻止后续 checkWin 裁定', async t => {
  for (const alive of [[1, 2, 3, 4], [1, 5]]) await t.test(alive.includes(5) ? '阻止普通邪胜' : '阻止普通善胜', () => {
    const game = fixture([mediatedWin('judge', ['setup', 'checkWin']), ...ordinary()], [
      set('alive', alive), { op: 'call', flow: 'check-win' }, emit('held', true), wait(),
      set('testTick', 2), { op: 'call', flow: 'check-win' }, wait(),
    ])
    game.adjudicate([{ op: 'holdWin', hold: true }])
    assert.equal(game.window().adjudication!.hook, 'checkWin')
    game.adjudicate([])
    assert.equal(game.effect('held'), true)
    assert.equal(game.effect('game-over'), undefined)
    game.choose()
    game.adjudicate([{ op: 'holdWin', hold: false }])
    assert.deepEqual(game.effect('game-over'), { winner: alive.includes(5) ? 'evil' : 'good' })
  })
})

test('角色阵营与感知身份同事务更新不向本人泄露中间真实身份', () => {
  const game = fixture([mediated('judge', ['day']), ...ordinary()], [hook('day', [1]), wait()])
  const cursor = game.view(3).cursor
  game.adjudicate([
    { op: 'role', target: 3, roleId: 'demon' },
    { op: 'alignment', target: 3, alignment: 'evil' },
    { op: 'perceived', target: 3, roleId: 'spare', alignment: 'good' },
  ])
  const updates = game.events(3, cursor).filter(event => event.kind === 'identity')
  assert(updates.length > 0)
  assert(updates.every(event => (event.data as { roleId: string; alignment: string }).roleId === 'spare' &&
    (event.data as { alignment: string }).alignment === 'good'))
  const actual = game.events().filter(event => event.kind === 'identity' && (event.data as { player: number }).player === 3).at(-1)!
  assert.equal((actual.data as { roleId: string }).roleId, 'demon')
  assert.equal((actual.data as { alignment: string }).alignment, 'evil')
})

test('复活恢复存活和死票并按要求重置本席技能记录与来源效果', () => {
  const game = fixture([mediated('judge', ['day']), automatic('second'), mediated('target', ['setup']), automatic('spare'), automatic('demon')], [
    set('alive', [1, 2, 4, 5]), set('ghostVotes', [1, 2, 4, 5]), set('target:3:used', true),
    hook('day', [1]), emit('revived-state', [get('alive'), get('ghostVotes'), get('target:3:used')]), wait(),
  ])
  game.adjudicate([
    { op: 'mark', id: 'target-ability-used', target: 3, label: '技能已使用', value: true, expires: null },
    poison('target-source-effect', 4),
  ])
  game.adjudicate([{ op: 'revive', target: 3, resetAbility: true }])
  assert.deepEqual(game.effect('revived-state'), [[1, 2, 3, 4, 5], [1, 2, 4, 5, 3], null])
  assert.deepEqual(game.effect('player-revived'), { player: 3 })
  const grimoire = game.view().grimoire as { marks: unknown[]; effects: unknown[] }
  assert.deepEqual(grimoire.marks, [])
  assert.deepEqual(grimoire.effects, [])
})

test('询问工具只给目标玩家窗口，回答返回同能力裁定且重放不重复写答案', () => {
  const game = fixture([mediated('judge', ['day']), ...ordinary()], [hook('day', [1]), emit('question-complete', true), wait()])
  const prior = game.window()
  game.adjudicate([{ op: 'ask', target: 3, candidates: ['2', '4'], question: '选择本次能力目标' }])
  const playerWindow = game.view(3).windows[0]!
  assert(playerWindow)
  assert.deepEqual(playerWindow.candidates.map(item => item.id), ['2', '4'])
  assert.equal(game.view().windows.length, 0)
  for (const seat of [1, 2, 4, 5]) {
    assert.equal(game.view(seat).windows.length, 0)
    assert(!game.events(seat).some(event => ['ability-question', 'ability-answer'].includes(event.kind)))
  }
  const action = { type: 'rule.choose', windowId: playerWindow.id, candidateId: '4' }
  assert.equal(game.dispatch(2, action).ok, false)
  assert(game.dispatch(3, action, 'same-answer').ok)
  assert.deepEqual(game.dispatch(3, action, 'same-answer'), { ok: true, requestId: 'same-answer', replayed: true })
  const next = game.window()
  assert.notEqual(next.id, prior.id)
  assert.deepEqual(next.adjudication, prior.adjudication)
  const answers = (game.view().grimoire as { answers: unknown[] }).answers
  assert.deepEqual(answers, [{ seat: 1, roleId: 'judge', target: 3, question: '选择本次能力目标', answer: '4' }])
  assert.equal(game.events().filter(event => event.kind === 'ability-answer').length, 1)
  assert.equal(game.effect('question-complete'), undefined)
  game.adjudicate([{ op: 'message', audience: [3], text: '选择已结算' }])
  assert.equal(game.effect('question-complete'), true)
})

test('询问超时保存空答案并回到同能力裁定，不自动跳过技能', () => {
  const game = fixture([mediated('judge', ['day']), ...ordinary()], [hook('day', [1]), emit('question-complete', true), wait()])
  game.adjudicate([{ op: 'ask', target: 3, candidates: ['2'], question: '选择本次能力目标' }])
  const old = game.view(3).windows[0]!
  game.advanceTime(old.expiresAt)
  assert.equal(game.window().adjudication!.hook, 'day')
  assert.equal(game.view(3).windows.length, 0)
  assert.deepEqual((game.view().grimoire as { answers: unknown[] }).answers,
    [{ seat: 1, roleId: 'judge', target: 3, question: '选择本次能力目标', answer: null }])
  assert.equal(game.effect('question-complete'), undefined)
  assert.equal(game.dispatch(3, { type: 'rule.choose', windowId: old.id, candidateId: '2' }).ok, false)
  game.adjudicate([])
  assert.equal(game.effect('question-complete'), true)
})

test('询问必须单独提交，混入其它工具整笔拒绝', () => {
  const game = fixture([mediated('judge', ['day']), ...ordinary()], [hook('day', [1]), wait()])
  const current = game.window()
  const before = game.view().grimoire
  const receipt = game.dispatch('moderator', { type: 'rule.adjudicate', windowId: current.id, ruling: {
    mode: 'normal', reason: '不应部分执行', sources: [source], tools: [
      { op: 'ask', target: 3, candidates: ['2'], question: '选择目标' }, poison('must-not-apply', 3),
    ],
  } }, 'invalid-ask')
  assert.deepEqual(receipt, { ok: false, requestId: 'invalid-ask', code: 'NOT_ALLOWED', adjudication: { issue: 'ask_alone' } })
  assert.deepEqual(game.view().grimoire, before)
  assert.equal(game.window().id, current.id)
})

test('哲学家只在复制到确实需要该阶段的能力时才保留裁定窗口，不出现空的 checkWin 分支', () => {
  const philosopher = () => ({ ...mediated('3_63', ['firstNight', 'night', 'day', 'death', 'afterDeath', 'checkWin']), acquiredNightStart: true as const })
  // 没有复制能力：checkWin、day、death 这些自己没有任何步骤的阶段不留空裁定窗口。
  const empty = fixture([philosopher(), automatic('spare'), automatic('demon')], [hook('checkWin')])
  assert.equal(empty.view().windows.length, 0, '没有特殊胜负能力时不留空 checkWin 窗口')
  // 用小型角色夹具（不改变善良角色候选过滤）验证：复制到确实带 checkWin 的能力时窗口仍开。
  const copyWin = mediated('copywin', ['checkWin'], { checkWin: [set('winBlocked', true)] })
  const withCopy = fixture([philosopher(), copyWin, automatic('spare'), automatic('demon')],
    [{ op: 'ability', target: 1, role: 'copywin' }, hook('checkWin')])
  const window = withCopy.window()
  assert.equal(window.adjudication?.roleId, '3_63')
  assert.equal(window.adjudication?.hook, 'checkWin')
  assert.match(window.adjudication!.rules, /获得能力 copywin/)
})

test('获得能力保留真实角色和阵营，后续裁定带被复制能力资料，撤销后恢复', () => {
  const copySource = 'script:copied-ability.json'
  const otherRoles = ordinary().map(role => role.id === 'demon' ? { ...role, sources: [source, copySource] } : role)
  const game = fixture([mediated('judge', ['day']), ...otherRoles], [hook('day', [1]),
    emit('copied-identity', [fn('role', 1), fn('alignment', 1)]), hook('day', [1]),
    emit('removed-identity', [fn('role', 1), fn('alignment', 1)]), hook('day', [1]), wait()])
  const cursor = game.view(1).cursor
  game.adjudicate([{ op: 'ability', target: 1, roleId: 'demon' }])
  assert.deepEqual(game.effect('copied-identity'), ['judge', 'good'])
  const current = game.window()
  assert.equal(current.adjudication!.roleId, 'judge')
  assert.match(current.adjudication!.rules, /获得能力 demon/)
  assert.deepEqual(current.adjudication?.sources, [source, copySource])
  const player = (game.view().grimoire as { players: { seat: number; roleId: string; alignment: string; ability: string | null }[] }).players.find(player => player.seat === 1)!
  assert.deepEqual({ roleId: player.roleId, alignment: player.alignment, ability: player.ability },
    { roleId: 'judge', alignment: 'good', ability: 'demon' })
  assert.equal(game.events(1, cursor).filter(event => event.kind === 'identity').length, 0)
  const ruling = { mode: 'normal', reason: '按当前资料清除获得的能力', sources: [copySource],
    tools: [{ op: 'ability', target: 1, roleId: null }] }
  assert(game.dispatch('moderator', { type: 'rule.adjudicate', windowId: current.id, ruling }).ok)
  assert.deepEqual(game.effect('removed-identity'), ['judge', 'good'])
  const cleared = (game.view().grimoire as { players: { seat: number; ability: string | null }[] }).players.find(player => player.seat === 1)!
  assert.equal(cleared.ability, null)
  const clearedWindow = game.window()
  assert.deepEqual(clearedWindow.adjudication?.sources, [source])
  assert.equal(game.dispatch('moderator', { type: 'rule.adjudicate', windowId: clearedWindow.id, ruling }).ok, false)
})


test('临时介入暂停玩家窗口，裁定后以新 ID 恢复且拒绝旧请求', () => {
  const game = fixture([mediated('judge', ['day']), ...ordinary()], [wait(3), emit('resumed', get('continued')), wait()])
  const old = game.view(3).windows[0]!
  assert.equal(game.dispatch(3, { type: 'rule.intervene', windowId: old.id, sourceSeat: 1, reason: '例外处理' }).ok, false)
  assert(game.dispatch('moderator', { type: 'rule.intervene', windowId: old.id, sourceSeat: 1, reason: '未验证能力介入' }).ok)
  assert.equal(game.view(3).windows.length, 0)
  assert.equal(game.window().adjudication!.hook, 'intervention')
  game.adjudicate([{ op: 'mark', id: 'intervention', target: 3, label: '已裁定', value: true, expires: null }], 'exception')
  const resumed: RuleWindow = game.view(3).windows[0]!
  assert(resumed)
  assert.notEqual(resumed.id, old.id)
  assert.equal(game.dispatch(3, { type: 'rule.choose', windowId: old.id, candidateId: 'continue' }).ok, false)
  game.choose(3)
  assert.equal(game.effect('resumed'), 'continue')
})

test('source-active 多级中毒链按实际生效来源计算，与效果创建顺序无关', async t => {
  for (const order of [[1, 2, 3], [3, 2, 1]]) await t.test(order.join('→'), () => {
    const roles = [mediated('judge', ['day']), mediated('second', ['day']), mediated('target', ['day']),
      automatic('spare'), automatic('demon')]
    const game = fixture(roles, [
      ...order.map(seat => hook('day', [seat])),
      emit('chain-poisoned', get('poisoned')),
      emit('chain-active', [fn('active', 1), fn('active', 2), fn('active', 3)]),
      hook('day', [3]), emit('after-root-removed', get('poisoned')), wait(),
    ])
    for (const seat of order) {
      assert.equal(game.window().adjudication!.seat, seat)
      game.adjudicate([seat === 1 ? poison('a-poisons-b', 2, 'source-active')
        : seat === 2 ? poison('b-poisons-c', 3, 'source-active') : poison('persistent-root', 1)])
    }
    assert.deepEqual([...(game.effect('chain-poisoned') as number[])].sort(), [1, 3])
    assert.deepEqual(game.effect('chain-active'), [false, true, false])
    game.adjudicate([{ op: 'remove', id: 'persistent-root' }])
    assert.deepEqual(game.effect('after-root-removed'), [2])
  })
})

test('暂停胜负的来源变为另一角色后自动释放，无需原角色再次裁定', () => {
  const game = fixture([mediatedWin('judge', ['setup']), mediated('second', ['day']), ...ordinary().slice(1)], [
    set('alive', [1, 2, 3, 4]), hook('day', [2]), emit('must-not-continue', true), wait(),
  ])
  game.adjudicate([{ op: 'holdWin', hold: true }])
  assert.deepEqual((game.view().grimoire as { winHolds: unknown[] }).winHolds, [{ seat: 1, roleId: 'judge' }])
  game.adjudicate([{ op: 'role', target: 1, roleId: 'spare' }])
  assert.deepEqual((game.view().grimoire as { winHolds: unknown[] }).winHolds, [])
  assert.deepEqual(game.effect('game-over'), { winner: 'good' })
  assert.equal(game.effect('must-not-continue'), undefined)
})

test('A 变 B 再变 A 重新获得能力，不沿用旧 used 变量或记忆标记', () => {
  const game = fixture([mediated('judge', ['day']), automatic('second'), mediated('target', ['setup']),
    automatic('spare'), automatic('demon')], [
    set('target:3:used', true), hook('day', [1]), emit('temporary-role', fn('role', 3)),
    hook('day', [1]), emit('reacquired-role', [fn('role', 3), get('target:3:used')]), wait(),
  ])
  game.adjudicate([{ op: 'mark', id: 'old-target-used', target: 3, label: '旧能力已使用', value: true, expires: null }])
  game.adjudicate([{ op: 'role', target: 3, roleId: 'second' }])
  assert.equal(game.effect('temporary-role'), 'second')
  game.adjudicate([{ op: 'role', target: 3, roleId: 'target' }])
  assert.deepEqual(game.effect('reacquired-role'), ['target', null])
  assert.deepEqual((game.view().grimoire as { marks: unknown[] }).marks, [])
})

test('临时介入处决当前行动玩家后不恢复死亡玩家的旧选择', () => {
  const game = fixture([mediated('judge', ['day']), ...ordinary()], [
    set('dayOpen', true), wait(3), emit('after-dead-choice', get('continued')), wait(),
  ])
  const old = game.view(3).windows[0]!
  assert(game.dispatch('moderator', { type: 'rule.intervene', windowId: old.id, sourceSeat: 1, reason: '规则要求立即处决' }).ok)
  game.adjudicate([{ op: 'kill', target: 3, cause: 'execution' }], 'exception')
  assert.equal(game.view(3).windows.length, 0)
  assert.equal(game.dispatch(3, { type: 'rule.choose', windowId: old.id, candidateId: 'continue' }).ok, false)
  assert.equal(game.effect('after-dead-choice'), null)
  assert.deepEqual(game.effect('player-executed'), { player: 3 })
  assert.deepEqual(game.effect('player-died'), { player: 3, cause: 'execution' })
  const context = (game.view().grimoire as { context: { executed: boolean; executedPlayer: number } }).context
  assert.equal(context.executed, true)
  assert.equal(context.executedPlayer, 3)
})

test('夜间受压制的裁定角色仍处理被动效果，但不会默认登记为醒来', () => {
  const game = fixture([mediated('judge', ['night'], { night: [emit('must-not-auto-wake', true)] }), ...ordinary()], [
    set('phase', 'night'), set('suppressed', [1]), hook('night', [1]),
    emit('passive-finished', true), emit('wake-state', get('woke')), wait(),
  ])
  assert.equal(game.window().adjudication!.hook, 'night')
  game.adjudicate([poison('passive-delayed-poison', 3)])
  assert.equal(game.effect('passive-finished'), true)
  assert.equal(game.effect('must-not-auto-wake'), undefined)
  assert.deepEqual(game.effect('wake-state'), [])
  const grimoire = game.view().grimoire as { players: { seat: number; statuses: string[] }[] }
  assert(grimoire.players.find(player => player.seat === 3)!.statuses.includes('poisoned'))
})

test('同一席位换角色后，旧角色创建的效果不能被新角色裁定撤掉', () => {
  const game = fixture([mediated('judge', ['day']), mediated('second', ['day']), automatic('demon')], [
    hook('day', [1]), hook('day', [1]), wait(),
  ])
  // judge 在自己的窗口里创建毒来源，并把同一席位换成 second。
  game.adjudicate([poison('judge-own-poison', 3), { op: 'role', target: 1, roleId: 'second' }])
  const window = game.window()
  assert.equal(window.adjudication?.roleId, 'second')
  const receipt = game.match.dispatch('moderator', { requestId: 'remove-other-role', epoch: 0,
    action: { type: 'rule.adjudicate', windowId: window.id,
      ruling: { mode: 'normal', reason: '新角色尝试撤销旧来源效果', sources: [source],
        tools: [{ op: 'remove', id: 'judge-own-poison' }] } } }, 10)
  assert.equal(receipt.ok, false)
  assert.deepEqual(receipt, { ok: false, requestId: 'remove-other-role', code: 'NOT_ALLOWED',
    adjudication: { issue: 'ownership', operation: 1 } })
  assert.deepEqual((game.view().grimoire as { effects: { id: string }[] }).effects.map(item => item.id), ['judge-own-poison'])
})
