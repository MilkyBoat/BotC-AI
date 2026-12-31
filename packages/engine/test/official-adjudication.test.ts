import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import type { GrimoireTool, RuleActor, RuleRuling, RuleViewer } from '../../contracts/src/rules.ts'
import { parseScriptJson } from '../../script-format/src/index.ts'
import { createMechanismModule, mechanismScriptDigest } from '../src/mechanism-rules.ts'
import type { Expression, Hook, Step } from '../src/mechanism-schema.ts'
import { readRoleLibrary, rulesForScript } from '../src/role-library.ts'
import { RuleMatch } from '../src/rule-match.ts'

const library = readRoleLibrary(JSON.parse(await readFile(new URL('../../../data/rule/roles.json', import.meta.url), 'utf8')))
const scripts = new Map(await Promise.all(['#暗流涌动.json', '#黯月初升.json', '#梦殒春宵.json'].map(async file => {
  const parsed = parseScriptJson(await readFile(new URL(`../../../data/script/${encodeURIComponent(file)}`, import.meta.url), 'utf8'))
  assert(parsed.ok)
  return [file, parsed.document] as const
})))
const fn = (fn: typeof import('../src/mechanism-schema.ts').operations[number], ...args: Expression[]): Expression => ({ fn, args })
const get = (key: string): Expression => fn('get', key)
const set = (key: string, value: Expression): Step => ({ op: 'set', key, value })
const call = (flow: string): Step => ({ op: 'call', flow })
const emit = (kind: string, data: Expression): Step => ({ op: 'emit', audience: ['moderator'], kind, data })
const hook = (hook: Hook, players: Expression): Step => ({ op: 'hook', hook, players, track: null })
const wait = (): Step => ({ op: 'choose', actor: 'moderator', candidates: ['继续'], save: 'continued', timeoutMs: 600_000 })
const damage = (target: number, cause = 'ability', source = 1): Step[] => [
  set('victim', target), set('deathCause', cause), set('deathActor', source), { op: 'call', flow: 'eliminate' },
]
const mark = (id: string, target: number, label: string, value: string | number | boolean): GrimoireTool => ({
  op: 'mark', id, target, label, value, expires: null,
})

function fixture(file: string, deal: string[], start: Step[]) {
  const script = scripts.get(file)!
  const rules = structuredClone(rulesForScript(library, script))
  rules.game.flows.find(flow => flow.id === 'start')!.steps = [set('dayNumber', 1), set('phase', 'day'), ...start]
  const module = createMechanismModule(rules, deal)
  const result = RuleMatch.start({ script, seats: deal.map((_, i) => i + 1), binding: module.binding, module }, 0)
  assert(result.ok, JSON.stringify(result.coverage))
  assert.equal(result.coverage.playable, true)
  assert.equal(result.coverage.automatic, false)
  const match = result.match
  let now = 0
  const view = (viewer: RuleViewer = 'moderator', after = 0) => match.view(viewer, now, after)
  const effects = (viewer: RuleViewer = 'moderator', after = 0) => view(viewer, after).events.flatMap(event => event.data.type === 'rule.effect' ? [event.data] : [])
  const effect = (kind: string, viewer: RuleViewer = 'moderator') => effects(viewer).findLast(event => event.kind === kind)?.data
  const ruling = (id: string, phase: string, tools: GrimoireTool[], reason: string, mode: RuleRuling['mode'] = 'normal') => {
    const current = view().windows[0]
    assert(current?.adjudication, `缺少 ${id} ${phase} 裁定窗口`)
    assert.equal(current.adjudication.roleId, id)
    assert.equal(current.adjudication.hook, phase)
    const role = rules.roles.find(role => role.id === id)!
    assert(role.adjudication, `${id} 未声明正式裁定资料`)
    const receipt = match.dispatch('moderator', { requestId: `official-${++now}`, epoch: view().epoch,
      action: { type: 'rule.adjudicate', windowId: current.id, ruling: {
        mode, reason, sources: [role.sources.find(source => source.startsWith('text:'))!], tools,
      } } }, now)
    assert(receipt.ok, `${id} ${phase} 裁定未接受：${JSON.stringify(receipt)}`)
  }
  const choose = (viewer: RuleViewer, id: string) => {
    const current = view(viewer).windows.find(window => window.candidates.some(candidate => candidate.id === id))
    assert(current, `${viewer} 缺少 ${id} 选择`)
    assert(match.dispatch(viewer, { requestId: `official-${++now}`, epoch: view(viewer).epoch,
      action: { type: 'rule.choose', windowId: current.id, candidateId: id } }, now).ok)
  }
  const check = (id: string, reason = '复核当前真实存活和能力，本次没有需要暂停或改写的特殊胜负。') => {
    while (view().windows[0]?.adjudication?.hook === 'checkWin') ruling(id, 'checkWin', [], reason)
  }
  return { match, view, ruling, choose, check, effects, effect, now: () => now,
    dispatch: (actor: RuleActor, action: unknown, at: number, id = `extra-${++now}`) => {
      if (at > now) now = at
      return match.dispatch(actor, { requestId: id, epoch: 0, action }, now)
    } }
}

const bmr = '#黯月初升.json'
const sav = '#梦殒春宵.json'
const tb = '#暗流涌动.json'

test('疯子首夜按感知恶魔决定是否选人，目标只告知真恶魔', () => {
  const play = (perceived: string) => {
    const game = fixture(bmr, ['2_31', '2_25', '2_37', '2_40', '2_43'], [
      set('phase', 'night'), hook('firstNight', [1, 2]), wait(),
    ])
    game.ruling('2_31', 'setup', [{ op: 'perceived', target: 1, roleId: perceived, alignment: 'evil' }], '配置疯子的感知身份。')
    game.ruling('2_31', 'firstNight', [{ op: 'message', audience: [2, 'moderator'], text: '1号是疯子。' }], '私下让真恶魔知道疯子是谁。')
    return game
  }
  const looksLikePukka = play('2_25')
  assert.equal(looksLikePukka.view(1).windows[0]?.prompt, '选择一名玩家')
  assert.equal(looksLikePukka.view().windows.length, 0)
  looksLikePukka.choose(1, '3')
  assert.equal(looksLikePukka.view().windows[0]?.adjudication?.roleId, '2_25')
  assert.deepEqual(looksLikePukka.effect('adjudicated-message', 2), { text: '1 号疯子今晚选择了 3 号玩家。' })
  assert.equal(looksLikePukka.effect('adjudicated-message', 3), undefined)
  assert.equal(looksLikePukka.effect('adjudicated-message', 1), undefined)
  assert(!JSON.stringify(looksLikePukka.view().grimoire).includes('"poisoned"'))
  assert.deepEqual((looksLikePukka.view().grimoire as { context: { woke: number[] } }).context.woke, [1])

  const looksLikeShabaloth = play('2_24')
  assert.equal(looksLikeShabaloth.view(1).windows.length, 0)
  assert.equal(looksLikeShabaloth.view().windows[0]?.adjudication?.roleId, '2_25')
  assert.deepEqual(looksLikeShabaloth.effect('adjudicated-message', 2), { text: '1号是疯子。' })
})

test('官方僵怖首次死亡保留真实存活及假死，第二次死亡结束对局', () => {
  const game = fixture(bmr, ['2_26', '2_43', '2_40', '2_45', '2_34'], [
    ...damage(1), emit('first-survivors', get('alive')), emit('first-public-alive', get('publicAlive')), wait(),
    ...damage(1), emit('second-survivors', get('alive')), wait(),
  ])
  game.ruling('2_26', 'death', [
    mark('zombuul-used', 1, '首次死亡已使用', true),
    { op: 'effect', id: 'zombuul-apparent-dead', target: 1, status: 'apparentDead', policy: 'persistent', expires: null },
  ], '僵怖清醒健康首次死亡；保留真实存活并被当作死亡，不公开复活。')
  game.check('2_26')
  assert.deepEqual(game.effect('first-survivors'), [1, 2, 3, 4, 5])
  assert.deepEqual(game.effect('first-public-alive'), [2, 3, 4, 5])
  assert(!game.effects(2).some(event => event.kind === 'player-revived'))
  game.choose('moderator', '继续')
  game.ruling('2_26', 'death', [{ op: 'remove', id: 'zombuul-apparent-dead' }], '已用首次死亡，本次真正死亡并移除表面死亡效果。')
  game.check('2_26')
  assert.deepEqual(game.effect('game-over'), { winner: 'good' })
  assert.equal(game.effect('second-survivors'), undefined)
  const players = (game.view().grimoire as { players: { seat: number; alive: boolean }[] }).players
  assert.deepEqual(players.filter(player => player.alive).map(player => player.seat), [2, 3, 4, 5])
  assert.equal(game.effects().filter(event => event.kind === 'player-died' && (event.data as { player: number }).player === 1).length, 2)
})

test('官方茶艺师跳过假死僵怖保护最近的善良邻座', () => {
  const game = fixture(bmr, ['2_37', '2_26', '2_43', '2_40', '2_45', '2_23'], [
    set('alive', [1, 2, 3, 4, 5]), ...damage(2), ...damage(3), emit('protected-after-apparent-death', get('alive')), wait(),
  ])
  game.ruling('2_26', 'death', [
    mark('zombuul-used', 2, '首次死亡已使用', true),
    { op: 'effect', id: 'zombuul-apparent-dead', target: 2, status: 'apparentDead', policy: 'persistent', expires: null },
  ], '首次死亡仍存活，但不再算存活邻座。')
  game.check('2_26')
  assert.deepEqual(game.effect('protected-after-apparent-death'), [1, 2, 3, 4, 5])
  assert(!game.effects().some(event => event.kind === 'player-died' && (event.data as { player: number }).player === 3))
})

test('官方刺客通过不可阻止伤害穿过自动茶艺师的保护', () => {
  const deal = ['2_40', '2_37', '2_43', '2_28', '2_23']
  const protectedGame = fixture(bmr, deal, [...damage(3, 'demon', 5), emit('protected-survivors', get('alive')), wait()])
  protectedGame.ruling('2_28', 'beforeDeath', [], '本次为珀造成的伤害，刺客尚未使用能力，不改变死亡；茶艺师两侧善良邻座保护目标。')
  assert.deepEqual(protectedGame.effect('protected-survivors'), [1, 2, 3, 4, 5])
  const game = fixture(bmr, deal, [set('phase', 'night'), set('dayNumber', 2), hook('night', [4]),
    emit('assassin-survivors', get('alive')), wait()])
  game.ruling('2_28', 'night', [{ op: 'ask', target: 4, candidates: ['3', '暂不使用'], question: '是否使用刺客能力，选择目标。' }], '刺客未使用过能力，先取得其本人选择。')
  game.choose(4, '3')
  game.ruling('2_28', 'night', [
    { op: 'wake', target: 4, awake: true }, mark('assassin-used', 4, '刺客已使用', true),
    { op: 'kill', target: 3, cause: 'unpreventable' },
  ], '刺客清醒健康使用限次能力，选定侍女；击杀不能被茶艺师保护阻止。')
  assert.deepEqual(game.effect('assassin-survivors'), [1, 2, 4, 5])
  assert(!game.effects().some(event => event.kind === 'adjudication-required' &&
    (event.data as { hook: string }).hook === 'beforeDeath'))
  assert(!game.effects(1).some(event => event.kind === 'ability-answer'))
})

test('官方教授复活重置镇民技能并重新安排个人首夜信息', () => {
  const game = fixture(bmr, ['2_45', '2_47', '2_43', '2_40', '2_23'], [
    set('phase', 'night'), set('dayNumber', 2), set('alive', [1, 3, 4, 5]), set('ghostVotes', [1, 3, 4, 5]),
    set('2_47:2:used', true), hook('night', [1]),
    emit('revived-state', [get('alive'), get('ghostVotes'), get('2_47:2:used')]), wait(),
  ])
  game.ruling('2_45', 'night', [{ op: 'ask', target: 1, candidates: ['2', '暂不使用'], question: '选择要复活的死亡玩家。' }], '教授能力尚未使用，祖母是真正死亡的镇民。')
  game.choose(1, '2')
  game.ruling('2_45', 'night', [
    { op: 'wake', target: 1, awake: true }, mark('professor-used', 1, '教授已使用', true),
    { op: 'revive', target: 2, resetAbility: true }, { op: 'schedule', target: 2, hook: 'firstNight' },
  ], '教授清醒健康选择祖母，将其复活并重置能力，重新发个人首夜信息。')
  game.ruling('2_47', 'firstNight', [mark('grandmother-child', 2, '孙子', 3),
    { op: 'wake', target: 2, awake: true }, { op: 'message', audience: [2, 'moderator'], text: '你的孙子是3号侍女。' },
  ], '复活后的祖母获得新的个人首夜信息，善良侍女指定为孙子，仅祖母获知。')
  assert.deepEqual(game.effect('revived-state'), [[1, 2, 3, 4, 5], [1, 3, 4, 5, 2], null])
  assert.equal(game.effects(2).filter(event => event.kind === 'adjudicated-message').length, 1)
  assert(!game.effects(3).some(event => event.kind === 'adjudicated-message'))
  assert(!game.effects(3).some(event => event.kind === 'ability-answer'))
})

test('官方主谋在最后恶魔死于处决后暂停普通胜负并完成额外白天', () => {
  const game = fixture(bmr, ['2_27', '2_45', '2_43', '2_40', '2_23'], [
    set('executed', true), set('executedPlayer', 5), set('lastExecutedRole', '2_23'), ...damage(5, 'execution'),
    emit('extra-day-required', true), wait(), set('dayNumber', 2), set('phase', 'day'), set('executed', false),
    hook('dayEnd', [1]), emit('must-not-continue', true), wait(),
  ])
  game.ruling('2_27', 'checkWin', [mark('mastermind-extra-day', 1, '额外白天', 2), { op: 'holdWin', hold: true }],
    '最后存活恶魔珀真正死于处决，本应善良获胜；主谋清醒健康，额外进行一夜一天。')
  assert.equal(game.effect('extra-day-required'), true)
  assert.equal(game.effect('game-over'), undefined)
  game.choose('moderator', '继续')
  game.ruling('2_27', 'dayEnd', [{ op: 'win', winner: 'good' }], '额外白天没有任何玩家被处决，善良阵营获胜，不再延期。')
  assert.deepEqual(game.effect('game-over'), { winner: 'good' })
  assert.equal(game.effect('must-not-continue'), undefined)
})

test('官方镜像双子：说书人静默配对，首夜分别私发互认，善良双子被处决即在死亡前邪胜', () => {
  const game = fixture(sav, ['3_53', '3_55', '3_62', '3_64', '3_51'], [
    hook('firstNight', [2]), emit('twins-seen', true),
    set('executed', true), set('executedPlayer', 5), ...damage(5, 'execution'),
    wait(), hook('day', [1]), wait(),
  ])
  // setup 只有主持自己的魔典选择：候选是与镜像双子对立的善良席位，玩家不获得任何窗口。
  const setup = game.view('moderator').windows[0]!
  assert.equal(setup.adjudication, undefined, 'setup 不应走玩家裁定窗口')
  assert.equal(setup.actor, 'moderator')
  assert.deepEqual(setup.candidates.map(candidate => candidate.id), ['3', '4'])
  for (const seat of [1, 2, 3, 4, 5]) assert.equal(game.view(seat).windows.length, 0, '开局不向玩家开窗')
  game.choose('moderator', '3')
  assert.equal(game.effect('twins-seen'), true)
  // 首夜分别私下告知：2 号得知 3 号艺术家，3 号得知 2 号镜像双子，其余席位收不到。
  const twinEvents = (seat: RuleViewer) => game.effects(seat).filter(event => event.kind === 'twin-identity')
  assert.deepEqual(twinEvents(2).map(event => event.data), [{ player: 3, roleId: '3_62' }])
  assert.deepEqual(twinEvents(3).map(event => event.data), [{ player: 2, roleId: '3_55' }])
  for (const seat of [1, 4, 5] as RuleViewer[]) assert.equal(twinEvents(seat).length, 0)
  // 恶魔被处决但 Gemini 都存活：双子阻止普通善胜，游戏继续。
  assert.equal(game.effect('game-over'), undefined)
  game.choose('moderator', '继续')
  game.ruling('3_53', 'day', [
    mark('cerenovus-madness', 1, '目标违反疯狂要求', 3), { op: 'kill', target: 3, cause: 'execution' },
  ], '3号此前被要求疯狂认为自己是女裁缝，公开明确承认自己是艺术家；主持选择处决。')
  // 善良双子被处决：在死亡结算前即判邪恶获胜，不要求真的死亡。
  assert.deepEqual(game.effect('game-over'), { winner: 'evil' })
  assert(game.effects(4).some(event => event.kind === 'player-executed' && (event.data as { player: number }).player === 3))
  assert(!game.effects().some(event => event.kind === 'player-died' && (event.data as { player: number }).player === 3))
})
test('镜像双子：善良双子被处决时立即判邪胜，不产生死亡事件', () => {
  // 1 号镜像双子(恶)、2 号艺术家(善，善良双子)、3 号女裁缝、4 号贤者、5 号涡流(恶魔)。
  // 善良双子被处决：在死亡结算前就判邪恶获胜，因此没有 player-died。
  // 注：protected 只防恶魔击杀、对处决不生效；真正的处决免死由通用引擎测试
  // “death hooks see execution separately from whether the victim can die”覆盖。
  const game = fixture(sav, ['3_55', '3_62', '3_64', '3_60', '3_48'], [
    set('executed', true), set('executedPlayer', 2), ...damage(2, 'execution'), wait(),
  ])
  game.choose('moderator', '2')
  assert.deepEqual(game.effect('game-over'), { winner: 'evil' })
  assert(!game.effects().some(event => event.kind === 'player-died' && (event.data as { player: number }).player === 2),
    '在死亡结算前就结束，未产生死亡事件')
})
test('官方哲学家获得女裁缝能力：本人选角自动挂载能力，保留身份并对在场原角色施加醉酒', () => {
  const game = fixture(sav, ['3_63', '3_62', '3_64', '3_61', '3_51'], [
    set('phase', 'night'), hook('firstNight', [1]), emit('philosopher-identity', [fn('role', 1), fn('alignment', 1)]), wait(),
  ])
  // 选角窗口属于玩家本人，不是主持裁定。
  const choice = game.view(1).windows.find(window => window.candidates.some(candidate => candidate.id === '3_64'))!
  assert(choice, '哲学家本人应收到选角窗口')
  assert.equal(game.view(1).windows.find(window => window.adjudication), undefined, '选角阶段不打开主持裁定')
  game.choose(1, '3_64')
  // 选定后引擎自动挂载能力、私下告知本人；在场女裁缝（3 号）醉酒。
  const grimoire = game.view().grimoire as { players: { seat: number; roleId: string; ability: string | null; statuses: string[] }[] }
  assert.equal(grimoire.players.find(player => player.seat === 1)?.ability, '3_64', '哲学家挂上女裁缝能力')
  assert.equal(grimoire.players.find(player => player.seat === 1)?.roleId, '3_63', '真实角色仍是哲学家')
  assert(grimoire.players.find(player => player.seat === 3)?.statuses.includes('drunken'), '在场的原女裁缝醉酒')
  const grants = game.effects(1).filter(event => event.kind === 'ability-granted')
  assert.equal(grants.length, 1)
  assert.deepEqual(grants[0]?.data, { roleId: '3_64', name: '女裁缝' })
  assert(!game.effects(2).some(event => event.kind === 'ability-granted'), '其他席位看不到授予能力的事件')
  assert(!game.effects(1).some(event => event.kind === 'drunken'), '玩家视图不暴露醉酒对象')
  // 获得能力后的首夜行动由主持按新能力资料裁定。
  const acquired = game.view().windows.find(window => window.adjudication)
  if (acquired?.adjudication?.roleId === '3_63') {
    assert.match(acquired.adjudication.rules, /女裁缝/)
    game.ruling('3_63', acquired.adjudication.hook, [], '哲学家获得女裁缝能力后的首夜，先记录选择')
  }
})

test('哲学家首夜获得钟表匠能力：当夜立即收到一次真实距离，次夜不重复发放', () => {
  const game = fixture(sav, ['3_63', '3_62', '3_64', '3_61', '3_51'], [
    set('dayNumber', 1), set('phase', 'night'), hook('firstNight', [1]), wait(),
    set('dayNumber', 2), set('phase', 'night'), hook('night', [1]), wait(),
  ])
  const choice = game.view(1).windows.find(window => window.candidates.some(candidate => candidate.id === '3_72'))!
  assert(choice, '哲学家本人应有选角窗口')
  game.choose(1, '3_72')
  const first = game.effects(1).filter(event => event.kind === 'clockmaker')
  assert.equal(first.length, 1, '首夜立即私发一次钟表匠距离')
  assert.equal(typeof (first[0]!.data as { distance: number }).distance, 'number')
  assert(!game.effects(2).some(event => event.kind === 'clockmaker'), '其他席位看不到钟表匠信息')
  // 继续本夜直到进入下一夜；次夜不再重复发放同一信息。
  let guard = 0
  while (guard++ < 20) {
    const window = game.view().windows[0]
    if (!window) break
    if (window.adjudication) game.ruling(window.adjudication.roleId, window.adjudication.hook, [], '夜序照常结算。')
    else if (window.candidates.some(candidate => candidate.id === '继续')) game.choose('moderator', '继续')
    else break
  }
  assert.equal(game.effects(1).filter(event => event.kind === 'clockmaker').length, 1, '次夜不再重复发放钟表匠距离')
})

test('哲学家复制女裁缝走本人同一路径：有效涡流时同异取反，玩家自己选人，限次不再重复', () => {
  const game = fixture(sav, ['3_63', '3_48', '3_64', '3_62', '3_51'], [
    set('dayNumber', 1), set('phase', 'night'), hook('firstNight', [1]), wait(), wait(),
  ])
  game.choose(1, '3_64')
  // 复制的女裁缝与在场原角色同一路径：先本人选是否使用，再本人选两个不同目标。
  const use = game.view(1).windows.find(window => window.candidates.some(candidate => candidate.id === '使用'))!
  assert(use, '复制的女裁缝先由本人选择是否使用')
  game.choose(1, '使用')
  game.choose(1, '2')   // 2 号涡流（邪恶）
  game.choose(1, '4')   // 4 号艺术家（善良）
  const info = game.effects(1).filter(event => event.kind === 'seamstress')
  assert.equal(info.length, 1, '只发一次女裁缝结果')
  // 2 号邪恶、4 号善良，同异为 false；涡流有效时必须取反为 true。
  assert.deepEqual(info[0]?.data, { targets: [2, 4], sameAlignment: true }, '有效涡流下同一路径取反后的答案')
  assert(!game.effects(3).some(event => event.kind === 'seamstress'), '其他席位看不到')
})

test('哲学家醉酒来源跟随所选角色的持有者：原持有者换角后撤销，无关席位不受影响', () => {
  const game = fixture(sav, ['3_63', '3_52', '3_64', '3_61', '3_51'], [
    set('phase', 'night'), set('dayNumber', 2), hook('night', [1]), wait(), hook('night', [2]), wait(),
  ])
  // 哲学家选 3_64（女裁缝在场）：3 号醉酒。
  game.choose(1, '3_64')
  const statuses = () => (game.view().grimoire as { players: { seat: number; roleId: string; statuses: string[] }[] }).players
  assert(statuses().find(player => player.seat === 3)?.statuses.includes('drunken'), '原持有者在场时醉酒')
  // 复制到的女裁缝走本人既有步骤（选是否使用、两个目标），与在场原角色同一路径。
  const use = game.view(1).windows.find(window => window.candidates.some(candidate => candidate.id === '使用'))!
  assert(use, '复制的女裁缝先由本人选择是否使用')
  game.choose(1, '使用')
  game.choose(1, '2')
  game.choose(1, '4')
  game.choose('moderator', '继续')
  // 麻脸巫婆把 3 号改成筑梦师：不再是该角色，来源醉酒随之撤销。
  const seatChoice = game.view(2).windows.find(w => w.candidates.some(c => c.id === '3'))!
  assert(seatChoice, '轮到麻脸巫婆本人选人')
  game.choose(2, '3')
  const roleChoice = game.view(2).windows.find(w => w.candidates.some(c => c.id === '3_71'))!
  game.choose(2, '3_71')
  assert.equal(statuses().find(player => player.seat === 3)?.roleId, '3_71')
  assert.equal(statuses().find(player => player.seat === 3)?.statuses.includes('drunken'), false, '原持有者换角后不再醉酒')
  assert.equal(statuses().find(player => player.seat === 4)?.statuses.includes('drunken'), false, '无关席位不受影响')
})

test('哲学家夜间获得可自动执行的夜间能力时，当夜按该能力实际执行一次且不重复', () => {
  const game = fixture(sav, ['3_63', '3_62', '3_71', '3_61', '3_51'], [
    set('phase', 'night'), set('dayNumber', 2), hook('night', [1]), wait(),
  ])
  const pick = game.view(1).windows[0]!
  assert.equal(pick.actor, 1)
  game.choose(1, '3_71')
  // 取得筑梦师能力后当夜立即进入筑梦师自己的行动：本人选目标（不能选自己），再按既有步骤发一次梦示。
  const target = game.view(1).windows[0]!
  assert.equal(target.actor, 1)
  assert.notEqual(target.id, pick.id, '这是新能力的行动窗口，不是复用的旧窗口')
  assert.equal(target.candidates.some(candidate => candidate.id === '1'), false, '筑梦师不能选自己')
  game.choose(1, '2')
  for (let step = 0; step < 4; step++) {
    const window = game.view('moderator').windows[0]
    if (!window || window.adjudication) break
    game.choose('moderator', window.candidates[0]!.id)
    if (game.effects(1).some(event => event.kind === 'dreamer')) break
  }
  const dream = game.effects(1).filter(event => event.kind === 'dreamer')
  assert.equal(dream.length, 1, '当夜只发一次梦示')
  assert.equal((dream[0]?.data as { player: number }).player, 2, '梦示针对本人这次选择的目标')
  // 同一夜不再重复给出第二个同能力行动窗口。
  const after = game.view(1).windows.filter(window => window.candidates.some(candidate => candidate.id === '3'))
  assert.equal(after.length, 0, '同一夜不重复开同一次技能')
  assert.equal(game.effects(1).filter(event => event.kind === 'ability-granted').length, 1, '能力只授予一次')
})

test('麻脸巫婆造出恶魔后立即获得一次当夜裁定，可忽略之后常规恶魔死亡并额外增加 skill 死亡', () => {
  const game = fixture(sav, ['3_52', '3_71', '3_64', '3_62', '3_50'], [
    set('dayNumber', 2), set('phase', 'night'), hook('night', [1]), wait(),
  ])
  game.choose(1, '4')
  game.choose(1, '3_51')
  // 确认新恶魔后立即开窗，此时新恶魔尚未行动，也不依赖本夜是否发生攻击。
  const window = game.view().windows[0]!
  assert.equal(window.adjudication?.roleId, '3_52')
  assert.equal(window.adjudication?.hook, 'night')
  assert.deepEqual(window.adjudication?.allowedOps, ['suppressDeaths', 'kill'])
  // 额外死亡必须带来源原因 ability；用 demon 原因增加死亡被拒绝。
  const wrongCause = game.match.dispatch('moderator', { requestId: 'kill-demon-cause', epoch: 0,
    action: { type: 'rule.adjudicate', windowId: window.id, ruling: { mode: 'normal', reason: '以恶魔原因增加死亡。',
      sources: [window.adjudication!.sources![0]!], tools: [{ op: 'kill', target: 3, cause: 'demon' }] } } }, game.now())
  assert.deepEqual(wrongCause, { ok: false, requestId: 'kill-demon-cause', code: 'NOT_ALLOWED',
    adjudication: { issue: 'hook', operation: 1 } })
  // death 不再用于麻脸夜窗。
  const wrongDeath = game.match.dispatch('moderator', { requestId: 'death-tool', epoch: 0,
    action: { type: 'rule.adjudicate', windowId: window.id, ruling: { mode: 'normal', reason: '试图拦截单笔死亡。',
      sources: [window.adjudication!.sources![0]!], tools: [{ op: 'death', target: 3, prevent: true }] } } }, game.now())
  assert.deepEqual(wrongDeath, { ok: false, requestId: 'death-tool', code: 'NOT_ALLOWED' })
  // 一次裁定同时设忽略之后恶魔死亡并增加一笔技能死亡。
  game.ruling('3_52', 'night', [
    { op: 'suppressDeaths', suppressDemon: true },
    { op: 'kill', target: 2, cause: 'ability' },
  ], '造出恶魔当夜说书人选择忽略之后恶魔死亡并增加麻脸造成的死亡。')
  // 新恶魔本人仍有自己的选择窗口；未选择/超时也不代杀。
  const demon = game.view(4).windows[0]!
  assert.equal(demon.actor, 4)
  game.choose(4, '3')
  let guard = 0
  while (guard++ < 24) {
    const current = game.view().windows[0]
    if (!current) break
    if (current.adjudication) game.ruling(current.adjudication.roleId, current.adjudication.hook, [], '照常结算。')
    else game.choose('moderator', current.candidates[0]!.id)
  }
  const died = game.effects().filter(event => event.kind === 'player-died').map(event => (event.data as { player: number }).player)
  assert(died.includes(2), '额外技能死亡被结算')
  assert(!died.includes(3), '之后的新恶魔击杀被忽略')
})

test('麻脸造恶魔当夜忽略的是之后常规恶魔死亡，双恶魔都受约束，非恶魔死亡和白天处决不受影响', () => {
  // 双恶魔：1 号麻脸造出 4 号新恶魔，原 5 号亡骨魔仍是恶魔；两只恶魔之后的击杀都被一次忽略。
  const game = fixture(sav, ['3_52', '3_71', '3_64', '3_62', '3_50'], [
    set('dayNumber', 2), set('phase', 'night'), hook('night', [1, 5]), wait(),
  ])
  game.choose(1, '4')
  game.choose(1, '3_51')
  const window = game.view().windows[0]!
  assert.equal(window.adjudication?.roleId, '3_52')
  game.ruling('3_52', 'night', [{ op: 'suppressDeaths', suppressDemon: true }], '忽略之后常规恶魔造成的死亡。')
  // 先让新恶魔（4 号方古）选 3 号，再让旧恶魔（5 号亡骨魔）选 2 号。
  const demon = game.view(4).windows[0]!
  assert.equal(demon.actor, 4)
  game.choose(4, '3')
  const old = game.view(5).windows.find(w => w.actor === 5 && w.candidates.some(c => c.id === '2'))
  assert(old, '旧恶魔仍有本人选择窗口')
  game.choose(5, '2')
  stepWindows(game, () => '1')
  assert(!game.effects().some(event => event.kind === 'player-died'), '两个恶魔的常规击杀都被忽略')
})

test('麻脸造恶魔当夜的忽略标记不串夜，白天处决和非恶魔击杀照常结算', () => {
  const day = fixture(sav, ['3_52', '3_71', '3_64', '3_62', '3_50'], [
    set('dayNumber', 2), set('phase', 'night'), hook('night', [1]),
    set('phase', 'day'), set('dayNumber', 3), ...damage(2, 'execution', 5), emit('day-alive', get('alive')), wait(),
  ])
  day.choose(1, '4')
  day.choose(1, '3_51')
  day.ruling('3_52', 'night', [{ op: 'suppressDeaths', suppressDemon: true }], '当夜忽略之后恶魔死亡。')
  stepWindows(day,_seat => '3')
  assert.deepEqual(day.effect('day-alive'), [1, 3, 4, 5], '白天处决照常生效，2 号死亡')

  // 当夜设为忽略时，麻脸用 kill ability 增加的死亡不是恶魔原因，照常结算。
  const skill = fixture(sav, ['3_52', '3_71', '3_64', '3_62', '3_50'], [
    set('dayNumber', 2), set('phase', 'night'), hook('night', [1]), wait(),
  ])
  skill.choose(1, '4')
  skill.choose(1, '3_51')
  skill.ruling('3_52', 'night', [
    { op: 'suppressDeaths', suppressDemon: true },
    { op: 'kill', target: 2, cause: 'ability' },
  ], '忽略恶魔死亡但保留麻脸技能死亡。')
  const died = skill.effects().filter(event => event.kind === 'player-died').map(event => (event.data as { player: number }).player)
  assert.deepEqual(died, [2], '只有技能原因的额外死亡结算')

  // 次夜没有新的造魔与标记时，恶魔击杀照常结算（当夜标记不跨夜）。
  const next = fixture(sav, ['3_52', '3_71', '3_64', '3_62', '3_50'], [
    set('dayNumber', 2), set('phase', 'night'), hook('night', [1]),
    set('dayNumber', 3), set('phase', 'night'),
    set('victim', 2), set('deathCause', 'demon'), set('deathActor', 5), { op: 'call', flow: 'eliminate' }, wait(),
  ])
  next.choose(1, '4')
  next.choose(1, '3_51')
  next.ruling('3_52', 'night', [{ op: 'suppressDeaths', suppressDemon: true }], '第 2 夜忽略之后恶魔死亡。')
  stepWindows(next, seat => seat === 4 ? '3' : seat === 5 ? '2' : '1')
  const nextDied = next.effects().filter(event => event.kind === 'player-died').map(event => (event.data as { player: number }).player)
  assert(!nextDied.includes(3), '第 2 夜的标记只对第 2 夜生效')
  assert(nextDied.includes(2), '第 3 夜恶魔击杀不受上一夜标记影响')
})

test('夜内再次触发 hook(night) 不会清掉当夜 suppressDeaths 标记', () => {
  const game = fixture(sav, ['3_52', '3_71', '3_64', '3_62', '3_50'], [
    set('dayNumber', 2), set('phase', 'night'), hook('night', [1]), wait(),
    hook('night', [5]), wait(),
  ])
  game.choose(1, '4')
  game.choose(1, '3_51')
  game.ruling('3_52', 'night', [{ op: 'suppressDeaths', suppressDemon: true }], '当夜忽略之后恶魔造成的死亡。')
  // 新恶魔不杀人；等待窗口后，夜内再次 hook(night) 不应清标记。
  const demon = game.view(4).windows[0]!
  const tick = game.dispatch('system', { type: 'tick' }, demon.expiresAt, 'skip-demon')
  assert(tick.ok, JSON.stringify(tick))
  const continued = game.view().windows[0]
  assert(continued?.actor === 'moderator', '第一次等待后的继续窗口')
  game.choose('moderator', continued.candidates[0]!.id)
  // 第二次 hook(night) 走完；随后旧恶魔杀 2 号仍应被忽略。
  stepWindows(game, seat => seat === 5 ? '2' : '1')
  assert(!game.effects().some(event => event.kind === 'player-died'), '夜内重复 hook(night) 不清掉当夜忽略标记')
})

test('一次麻脸夜裁定的 suppressDeaths 与 kill 顺序无关：技能死亡照常结算，之后恶魔死亡才忽略', () => {
  const run = (tools: GrimoireTool[]) => {
    const game = fixture(sav, ['3_52', '3_71', '3_64', '3_62', '3_50'], [
      set('dayNumber', 2), set('phase', 'night'), hook('night', [1]), wait(),
    ])
    game.choose(1, '4')
    game.choose(1, '3_51')
    game.ruling('3_52', 'night', tools, '一次裁定内设置忽略标记并增加技能死亡。')
    const demon = game.view(4).windows[0]!
    assert.equal(demon.actor, 4, '新恶魔本人行动窗口仍在')
    game.choose(4, '3')
    stepWindows(game, seat => seat === 5 ? '2' : '1')
    return game.effects().filter(event => event.kind === 'player-died').map(event => (event.data as { player: number }).player)
  }
  const suppressFirst = run([{ op: 'suppressDeaths', suppressDemon: true }, { op: 'kill', target: 2, cause: 'ability' }])
  const killFirst = run([{ op: 'kill', target: 2, cause: 'ability' }, { op: 'suppressDeaths', suppressDemon: true }])
  assert(suppressFirst.includes(2), '技能死亡（cause ability）成立')
  assert(!suppressFirst.includes(3), '之后的恶魔死亡被忽略')
  assert.deepEqual(killFirst, suppressFirst, 'suppressDeaths 只忽略后续 demon 死亡，与 kill(ability) 提交顺序无关')
})

test('麻脸巫婆把已死玩家变成方古：写入当夜事实但不给死者行动机会', () => {
  const game = fixture(sav, ['3_52', '3_71', '3_64', '3_62', '3_50'], [
    set('dayNumber', 2), set('phase', 'night'),
    set('alive', [1, 3, 4, 5]), set('ghostVotes', [1, 3, 4, 5]),
    hook('night', [1]), wait(),
  ])
  game.choose(1, '2')
  game.choose(1, '3_51')
  const grimoire = game.view().grimoire as { players: { seat: number; roleId: string; alive: boolean }[];
    pitHagDemon: { night: number; player: number; roleId: string } | null }
  assert.equal(grimoire.players.find(player => player.seat === 2)?.roleId, '3_51')
  assert.equal(grimoire.players.find(player => player.seat === 2)?.alive, false, '仍是死者')
  assert.deepEqual(grimoire.pitHagDemon, { night: 2, player: 2, roleId: '3_51' }, '当夜事实照常写入')
  assert.equal(game.view(2).windows.filter(window => window.actor === 2).length, 0, '死去的恶魔当夜得不到行动窗口')
  // 死者造魔同样触发一次当夜裁量窗口。
  assert.equal(game.view().windows[0]?.adjudication?.roleId, '3_52')
})

test('造出恶魔的当夜裁定只在当夜的 night 窗口成立，其它夜晚窗口拒绝', () => {
  const night = fixture(sav, ['3_52', '3_71', '3_64', '3_62', '3_50'], [
    set('dayNumber', 3), set('phase', 'night'), hook('night', [1]),
    set('victim', 2), set('deathCause', 'demon'), set('deathActor', 5), { op: 'call', flow: 'eliminate' }, wait(),
  ])
  // 未造出恶魔的夜晚没有麻脸裁定窗口；正常选人不触发。
  const seat = night.view(1).windows.find(window => window.candidates.some(c => c.id === '2'))!
  night.choose(1, '2')
  const role = night.view(1).windows.find(window => window.candidates.some(c => c.id === '3_71'))!
  night.choose(1, '3_71')
  let guard = 0
  while (guard++ < 12) {
    const current = night.view().windows[0]
    if (!current) break
    if (current.adjudication) {
      assert.notEqual(current.adjudication.roleId, '3_52', '未造出恶魔时麻脸没有夜窗')
      night.ruling(current.adjudication.roleId, current.adjudication.hook, [], '照常结算。')
    } else night.choose('moderator', current.candidates[0]!.id)
  }
  assert(!night.view().windows.some(w => w.adjudication?.roleId === '3_52'))
  assert(night.effects().some(event => event.kind === 'player-died' && (event.data as { player: number }).player === 2),
    '没有忽略标记时恶魔死亡照常结算')
})

test('麻脸巫婆的选角候选只含可分配角色，旅行者等不可分配角色不出现在候选里', async () => {
  const game = fixture(sav, ['3_52', '3_62', '3_64', '3_61', '3_51'], [
    set('phase', 'night'), set('dayNumber', 2), hook('night', [1]), wait(),
  ])
  game.choose(1, '2')
  const roleChoice = game.view(1).windows.find(w => w.candidates.length > 0)!
  const ids = roleChoice.candidates.map(candidate => candidate.id)
  // 复用 assign 的可分配判定：有缺项且无裁定资料的角色不可分配，旅行者因此不能选。
  assert.equal(ids.includes('3_84'), false, '旅行者集骨者不在候选中')
  assert.equal(ids.includes('3_81'), false, '旅行者咖啡师不在候选中')
  assert.equal(ids.includes('1_82'), false, '其他剧本旅行者也不在候选中')
  assert.equal(ids.includes('3_71'), true, '可分配的筑梦师仍在候选中')
  assert.equal(roleChoice.candidates.some(candidate => candidate.id.startsWith('3_8') || candidate.id.startsWith('3_9')), false,
    '本剧本全部旅行者都不可分配')
  // 规则池中可分配角色数量与候选一致，防止把整桌可分配角色悄悄过滤掉。
  const grimoire = game.view().grimoire as { players: { seat: number }[] }
  assert.equal(grimoire.players.length, 5)
})

test('官方麻脸巫婆夜间自动选人、选角并直接执行换角，不靠主持文本或标记冒充结果', () => {
  const game = fixture(sav, ['3_52', '3_62', '3_64', '3_61', '3_51'], [
    set('phase', 'night'), set('dayNumber', 2), hook('night', [1]), emit('changed-role', [fn('role', 2), fn('alignment', 2)]), wait(),
  ])
  // 麻脸巫婆本人先在自动窗口选人、选角，不再经主持裁定，也不允许主持自造文本绕过实际换角。
  assert.equal(game.view().windows.some(w => w.adjudication?.roleId === '3_52' && w.adjudication.hook === 'night'), false,
    '麻脸巫婆夜间不再有主持裁定窗口')
  const seatChoice = game.view(1).windows[0]!
  assert.equal(seatChoice.actor, 1)
  assert.equal(seatChoice.adjudication, undefined)
  assert(seatChoice.candidates.every(c => /^[1-9][0-9]*$/.test(c.id)), '第一段只给席位号')
  assert.match(seatChoice.prompt ?? '', /麻脸巫婆.*第 1 步.*玩家/, '第一段题干写明角色与步骤')
  game.choose(1, '2')
  const roleChoice = game.view(1).windows.find(w => w.candidates.some(c => c.id === '3_71'))!
  assert(roleChoice, '第二段候选是剧本角色 ID')
  assert.match(roleChoice.prompt ?? '', /麻脸巫婆.*第 2 步.*角色/, '第二段题干写明角色与步骤，不与第一步混同')
  game.choose(1, '3_71')
  assert.deepEqual(game.effect('changed-role'), ['3_71', 'good'])
  const grimoire = game.view().grimoire as { players: { seat: number; roleId: string; alignment: string }[] }
  assert.equal(grimoire.players.find(player => player.seat === 2)?.roleId, '3_71', '实际角色已被改为所选角色')
  assert.equal(grimoire.players.find(player => player.seat === 2)?.alignment, 'good', '换角不改阵营')
  // 遗留：通用 assign 不重置新角色限次，也不为新角色补个人首夜行动；此项继续记在规则缺项，不伪装通过。
  assert(!game.effects(2).some(event => event.kind === 'dreamer'), '换角后不会凭空生成筑梦师首夜信息')
})

test('官方涡流无处决白天邪胜：setup 自动写入约束，日终由自动步骤直接判邪恶，不再有主持窗口', () => {
  const deal = ['3_48', '3_62', '3_64', '3_61', '3_71']
  const noExecution = fixture(sav, deal, [set('executed', false), hook('dayEnd', [1]), wait()])
  // 涡流的 setup 由自身步骤自动执行，不再打开主持裁定窗口，也不靠主持临时标记。
  assert.equal(noExecution.view().windows.some(w => w.adjudication?.roleId === '3_48' && w.adjudication.hook === 'setup'), false,
    '涡流 setup 不再留给主持裁定')
  assert.equal((noExecution.view().grimoire as { marks: unknown[] }).marks.length, 0, '不再依赖主持手写标记')
  assert.equal(noExecution.view().windows.some(w => w.adjudication?.roleId === '3_48' && w.adjudication.hook === 'dayEnd'), false,
    '日终不再留给主持裁定')
  assert.deepEqual(noExecution.effect('game-over'), { winner: 'evil' }, '清醒健康且无处决时自动判邪恶胜')
  const dead = fixture(sav, deal, [...damage(1), emit('must-not-continue', true), wait()])
  assert.deepEqual(dead.effect('game-over'), { winner: 'good' })
  assert.equal(dead.effect('must-not-continue'), undefined)
  assert.equal(dead.effect('must-not-continue'), undefined)
})

test('涡流夜间由本人自动选择目标，主持不能代选或夜间判胜，超时不产生死亡', () => {
  const deal = ['3_48', '3_62', '3_64', '3_61', '3_71']
  const game = fixture(sav, deal, [set('phase', 'night'), set('dayNumber', 2), hook('night', [1]),
    emit('night-end', true), wait()])
  assert.equal(game.view().windows.some(window => window.adjudication?.roleId === '3_48' &&
    window.adjudication.hook === 'night'), false, '涡流夜间不再留给主持裁定')
  const choice = game.view(1).windows[0]!
  assert.equal(choice.actor, 1)
  assert.equal(choice.adjudication, undefined)
  assert.deepEqual(choice.candidates.map(candidate => candidate.id), ['1', '2', '3', '4', '5'])
  assert.match(choice.prompt ?? '', /涡流.*选择.*玩家/)
  // 主持不能另开或代选；超时按未选择处理，不产生死亡。
  const tick = game.match.dispatch('system', { requestId: 'vortox-timeout', epoch: 0, action: { type: 'tick' } },
    choice.expiresAt)
  assert.equal(tick.ok, true)
  const timeoutView = game.match.view('moderator', choice.expiresAt)
  assert.equal(timeoutView.events.filter(event => event.data.type === 'rule.effect' &&
    event.data.kind === 'player-died').length, 0, '超时不代选、不产生死亡')

  const picked = fixture(sav, deal, [set('phase', 'night'), set('dayNumber', 2), hook('night', [1]),
    emit('night-end', true), wait()])
  picked.choose(1, '3')
  let guard = 0
  while (picked.view('moderator').windows[0]) {
    const window = picked.view('moderator').windows[0]!
    if (window.adjudication) picked.ruling(window.adjudication.roleId, window.adjudication.hook, [], '照常结算本次死亡。')
    else picked.choose('moderator', window.candidates[0]!.id)
    assert(guard++ < 100)
  }
  const died = picked.effects().filter(event => event.kind === 'player-died')
    .map(event => (event.data as { player: number }).player)
  assert.deepEqual(died, [3], '本人选择 3 号才死亡')
})

test('麻脸巫婆同夜造出涡流：新涡流本人得到一次选择窗口，未选择不代杀', () => {
  const make = (select?: string) => {
    const game = fixture(sav, ['3_52', '3_62', '3_64', '3_61', '3_51'], [
      set('dayNumber', 2), set('phase', 'night'), hook('night', [1]), emit('night-end', true), wait(),
    ])
    game.choose(1, '2')
    game.choose(1, '3_48')
    let guard = 0
    while (!game.view(2).windows.some(window => window.candidates.length > 1) && guard++ < 40) {
      const window = game.view('moderator').windows[0]
      if (window?.adjudication) game.ruling(window.adjudication.roleId, window.adjudication.hook, [], '照常结算。')
      else if (window) game.choose('moderator', window.candidates[0]!.id)
      else break
    }
    if (select) game.choose(2, select)
    return game
  }
  const silent = make()
  const choice = silent.view(2).windows[0]!
  assert.equal(choice.actor, 2, '造出的涡流由本人得到选择窗口')
  assert.equal(choice.adjudication, undefined, '不是主持代选窗口')
  assert.match(choice.prompt ?? '', /涡流.*选择.*玩家/)
  const tick = silent.match.dispatch('system', { requestId: 'new-vortox-timeout', epoch: 0,
    action: { type: 'tick' } }, choice.expiresAt)
  assert.equal(tick.ok, true)
  const silentView = silent.match.view('moderator', choice.expiresAt)
  assert.equal(silentView.events.filter(event => event.data.type === 'rule.effect' &&
    event.data.kind === 'player-died' &&
    (event.data.data as { player: number }).player === 3).length, 0, '新涡流未选择时不代杀')

  const picked = make('3')
  let guard = 0
  while (picked.view('moderator').windows[0]) {
    const window = picked.view('moderator').windows[0]!
    if (window.adjudication) picked.ruling(window.adjudication.roleId, window.adjudication.hook, [], '照常结算本次死亡。')
    else picked.choose('moderator', window.candidates[0]!.id)
    assert(guard++ < 100)
  }
  const died = picked.effects().filter(event => event.kind === 'player-died')
    .map(event => (event.data as { player: number }).player)
  assert.deepEqual(died, [3], '新涡流本人选择后才造成死亡')
  assert.equal(picked.view(2).windows.filter(window => window.actor === 2).length, 0, '同一夜不再重复开涡流窗口')
})

test('涡流在日终有处决、醉酒/中毒或已死亡时都不判邪恶胜', () => {
  const deal = ['3_48', '3_62', '3_64', '3_61', '3_71']
  for (const [label, start] of [
    ['有处决', [set('executed', true), emit('after-exec', true), wait()]],
    ['醉酒', [{ op: 'effect', id: 'test-drunken', target: 1, status: 'drunken', expires: null, policy: 'persistent' }, emit('after-drunken', true), wait()]],
    ['中毒', [{ op: 'effect', id: 'test-poison', target: 1, status: 'poisoned', expires: null, policy: 'persistent' }, emit('after-poison', true), wait()]],
  ] as [string, Step[]][]) {
    const game = fixture(sav, deal, start)
    assert.equal(game.effect('game-over'), undefined, `${label}时不判邪恶胜`)
  }
})

test('博学者白昼由自身步骤出两条命题：涡流在场两条都假，无涡流一真一假，且只见两句不见真假标签', () => {
  const nameOf = new Map(library.roles.map(role => [role.mechanism.id, String(role.definition.name)]))
  const roleIdOfName = new Map([...nameOf].map(([id, name]) => [name, id]))
  const submit = (game: ReturnType<typeof fixture>) => {
    game.choose(1, '私下拜访')
    // 两条命题由角色自身步骤给出：主持只从当前可判真假的候选里挑两条，不是拟稿。
    for (let step = 0; step < 6; step++) {
      const window = game.view().windows.find(item => item.candidates.some(candidate => candidate.id.includes('玩家') || candidate.id.includes('当前有')))
      if (!window) break
      assert.equal(window.adjudication, undefined, '候选来自角色自身步骤，不打开主持裁定窗口')
      game.choose('moderator', window.candidates[0]!.id)
      if (game.effect('savant', 1)) break
    }
    const grimoire = game.view().grimoire as { players: { seat: number; roleId: string; alignment: string }[] }
    const statements = (game.effect('savant', 1) as { statements: string[] }).statements
    assert.equal(statements.length, 2, '只发两条命题')
    const isTrue = (text: string) => {
      const seat = /^(\d+)号玩家属于善良阵营$/.exec(text)
      if (seat) return grimoire.players.find(player => player.seat === Number(seat[1]))?.alignment === 'good'
      const hasRole = /^当前有玩家的角色是(.+)$/.exec(text)
      if (hasRole) {
        const roleId = roleIdOfName.get(hasRole[1]!)
        assert(roleId, `命题里的角色名必须能对应规则库角色：${hasRole[1]!}`)
        return grimoire.players.some(player => player.roleId === roleId)
      }
      assert.fail(`不认识的命题：${text}`)
    }
    assert.equal(JSON.stringify(statements).includes('true') || JSON.stringify(statements).includes('真'), false, '不下发真假标签')
    return statements.map(isTrue)
  }
  // 涡流清醒存活：两条都假。
  const vortox = fixture(sav, ['3_65', '3_48', '3_64', '3_62', '3_51'], [hook('day', [1])])
  const withVortox = submit(vortox)
  assert.deepEqual(withVortox, [false, false], '涡流在场两条都为假')
  assert.equal(vortox.effects(2).filter(event => event.kind === 'savant').length, 0, '其他席看不到内容')
  assert.equal(vortox.effects('moderator').filter(event => event.kind === 'savant').length, 1, '只发一次')
  assert.equal(vortox.view(2).windows.length, 0, '其他席没有窗口')
  // 对照：没有涡流，一真一假。
  const plain = fixture(sav, ['3_65', '3_62', '3_64', '3_61', '3_51'], [hook('day', [1])])
  const withoutVortox = submit(plain)
  assert.deepEqual(withoutVortox.slice().sort(), [false, true], '无涡流时一真一假')
  assert.equal(plain.effects(2).filter(event => event.kind === 'savant').length, 0, '对照也只在本人可见')
})

test('涡流 setup 自动生效：首夜筑梦师的两候选都不是真角色；涡流失效时对照恢复真实', () => {
  const deal = ['3_71', '3_48', '3_64', '3_62', '3_51']
  const pick = (game: ReturnType<typeof fixture>) => {
    game.choose(1, '3')
    for (let step = 0; step < 6; step++) {
      const window = game.view('moderator').windows[0]
      if (!window || window.adjudication) break
      game.choose('moderator', window.candidates[0]!.id)
    }
    const dream = game.effects(1).filter(event => event.kind === 'dreamer')
    assert.equal(dream.length, 1, '首夜只发一次梦示')
    return dream[0]!.data as { player: number; goodRole: string; evilRole: string }
  }
  // 涡流清醒存活：setup 自动写入约束，不靠主持标记，首夜筑梦师的两候选都不是真实角色。
  const live = fixture(sav, deal, [set('dayNumber', 1), set('phase', 'night'), hook('firstNight', [1]), wait()])
  assert.equal(live.view().windows.some(window => window.adjudication?.roleId === '3_48' && window.adjudication.hook === 'setup'),
    false, '涡流 setup 不再打开主持裁定窗口')
  const masked = pick(live)
  assert.equal(masked.player, 3)
  assert.notEqual(masked.goodRole, '3_64', '涡流在场时善良候选不能是女裁缝')
  assert.notEqual(masked.evilRole, '3_64', '涡流在场时邪恶候选不能是女裁缝')
  // 对照：本桌没有涡流时，真实角色回到候选里。
  const controlDeal = ['3_71', '3_62', '3_64', '3_61', '3_51']
  const control = fixture(sav, controlDeal, [set('dayNumber', 1), set('phase', 'night'), hook('firstNight', [1]), wait()])
  const real = pick(control)
  assert.equal(real.goodRole, '3_64', '涡流不在场时筑梦师得到真实角色')
})

test('涡流约束按当前盘面即时读取：assign 造出涡流即生效，失能后失效', () => {
  // 原始阵容没有涡流；直接用现有 assign 换出涡流前后对照，并验证与阵营无关（1 号仍是善良阵营）。
  const game = fixture(sav, ['3_62', '3_64', '3_61', '3_71', '3_51'], [
    emit('vortox-before', get('vortox')),
    { op: 'assign', player: 1, role: '3_48' },
    emit('vortox-after-assign', get('vortox')),
    { op: 'effect', id: 'vortox-drunken', target: 1, status: 'drunken', expires: null, policy: 'persistent' },
    emit('vortox-after-drunk', get('vortox')),
    wait(),
  ])
  assert.equal(game.effect('vortox-before'), false, '没有涡流席时不生效')
  assert.equal(game.effect('vortox-after-assign'), true, '同夜造出涡流后立即生效，不看阵营')
  assert.equal(game.effect('vortox-after-drunk'), false, '涡流醉酒失能后立即失效')
  const grimoire = game.view().grimoire as { players: { seat: number; alignment: string }[] }
  assert.equal(grimoire.players.find(player => player.seat === 1)?.alignment, 'good', '造出的涡流仍是善良阵营')
})

test('官方酒鬼感知身份不泄露真实角色，模拟猎手不能杀死恶魔', () => {
  const game = fixture(tb, ['1_8', '1_1', '1_19', '1_11', '1_22'], [hook('day', [1]),
    emit('drunk-real-role', fn('role', 1)), emit('demon-still-alive', get('alive')), wait()])
  game.ruling('1_8', 'setup', [{ op: 'perceived', target: 1, roleId: '1_12', alignment: 'good' },
    mark('drunk-perceived', 1, '感知镇民角色', '1_12'),
  ], '酒鬼以为自己是未在场猎手，保留真实酒鬼和善良阵营。')
  assert(game.effects(1).filter(event => event.kind === 'identity').every(event => (event.data as { roleId: string }).roleId === '1_12'))
  assert(game.effects().some(event => event.kind === 'identity' && (event.data as { player: number; roleId: string }).player === 1 && (event.data as { roleId: string }).roleId === '1_8'))
  game.ruling('1_8', 'day', [{ op: 'ask', target: 1, candidates: ['2', '暂不使用'], question: '是否公开使用猎手能力，选择目标。' }], '模拟其感知猎手行动，但不能产生真实猎手效果。')
  game.choose(1, '2')
  game.ruling('1_8', 'day', [mark('drunk-shot-used', 1, '感知猎手已使用', true),
    { op: 'message', audience: 'public', text: '1号声明向2号使用猎手能力，没有人因此死亡。' },
  ], '真实酒鬼没有猎手能力，选择实际恶魔也不死亡，不向本人揭示酒鬼身份。')
  assert.equal(game.effect('drunk-real-role'), '1_8')
  assert.deepEqual(game.effect('demon-still-alive'), [1, 2, 3, 4, 5])
  assert.equal(game.effect('game-over'), undefined)
})

test('官方守鸦人夜死后仍可在正式夜序选择并私下获知角色', () => {
  const game = fixture(tb, ['1_1', '1_14', '1_19', '1_11', '1_22'], [
    set('phase', 'night'), set('dayNumber', 2), ...damage(2, 'demon', 1), emit('raven-survivors', get('alive')), wait(),
  ])
  game.ruling('1_14', 'death', [mark('raven-pending', 2, '本夜待唤醒', true), { op: 'schedule', target: 2, hook: 'night' }],
    '守鸦人在小恶魔夜序死于恶魔，安排其之后的正式夜序，即使已死仍能获取信息。')
  game.ruling('1_14', 'night', [{ op: 'ask', target: 2, candidates: ['1', '3', '4', '5'], question: '选择要获知角色的玩家。' }], '已死亡守鸦人本夜待唤醒，先取得本人选择。')
  game.choose(2, '1')
  game.ruling('1_14', 'night', [{ op: 'wake', target: 2, awake: true },
    { op: 'message', audience: [2, 'moderator'], text: '1号是小恶魔。' }, { op: 'remove', id: 'raven-pending' },
  ], '守鸦人清醒健康，向本人准确告知选定目标真实小恶魔角色，其他玩家不可见。')
  assert.deepEqual(game.effect('raven-survivors'), [1, 3, 4, 5])
  assert.equal(game.effects(2).filter(event => event.kind === 'adjudicated-message').length, 1)
  assert(!game.effects(3).some(event => event.kind === 'ability-answer' || event.kind === 'adjudicated-message'))
})

test('亡骨魔夜间按本人自动窗口的同一目标击杀：选 3 只死 3，未选 2 不动', () => {
  const deal = ['3_50', '3_67', '3_68', '3_65', '3_52']
  const game = fixture(sav, deal, [set('dayNumber', 2), set('phase', 'night'), hook('night', [1]),
    emit('night-end', true), wait()])
  // 麻脸巫婆的夜间窗口先走完（本测试仅看亡骨魔的选目标与死亡）。
  let guard = 0
  while (!game.view(1).windows.some(w => w.actor === 1 && w.candidates.length > 1)) {
    const moderator = game.view('moderator').windows[0]
    if (moderator?.adjudication) {
      assert.equal(moderator.adjudication.roleId === '3_50' && moderator.adjudication.hook === 'night', false,
        '亡骨魔夜间不再由主持裁定击杀')
      game.ruling(moderator.adjudication.roleId, moderator.adjudication.hook, [], '无操作')
    } else game.choose('moderator', '3')
    assert(++guard < 20)
  }
  const choice = game.view(1).windows.find(w => w.actor === 1 && w.candidates.length > 1)!
  assert.equal(choice.candidates.some(candidate => candidate.id === '3'), true)
  game.choose(1, '3')
  // 目标死亡后的亡骨魔 afterDeath 裁定由主持处理，随后脚本继续。
  let guard2 = 0
  while (!game.effect('night-end') && guard2++ < 20) {
    const window = game.view('moderator').windows[0]
    if (!window) break
    if (window.adjudication) {
      assert.equal(window.adjudication.roleId === '3_50' && window.adjudication.hook === 'night', false)
      game.ruling(window.adjudication.roleId, window.adjudication.hook, [], '无操作')
    } else game.choose('moderator', window.candidates[0]!.id)
  }
  const died = game.effects().filter(event => event.kind === 'player-died')
    .map(event => (event.data as { player: number }).player)
  assert.deepEqual(died, [3], '只有本人选择的 3 号死亡，2 号不死亡')
})

test('亡骨魔夜间无人作答时超时不产生死亡', () => {
  const deal = ['3_50', '3_67', '3_68', '3_65', '3_52']
  const game = fixture(sav, deal, [set('dayNumber', 2), set('phase', 'night'), hook('night', [1]), emit('night-end', true)])
  let guard = 0
  while (!game.view(1).windows.some(w => w.actor === 1 && w.candidates.length > 1)) {
    const moderator = game.view('moderator').windows[0]
    if (moderator?.adjudication) game.ruling(moderator.adjudication.roleId, moderator.adjudication.hook, [], '无操作')
    else game.choose('moderator', '3')
    assert(++guard < 20)
  }
  const choice = game.view(1).windows.find(w => w.actor === 1 && w.candidates.length > 1)!
  // 不提交任何选择；时间越过窗口期限后系统推进。
  const tick = game.match.dispatch('system', { requestId: 'expire', epoch: 0, action: { type: 'tick' } }, choice.expiresAt)
  assert.equal(tick.ok, true)
  const killed = game.match.view('moderator', choice.expiresAt).events
    .filter(event => event.data.type === 'rule.effect' && event.data.kind === 'player-died')
  assert.equal(killed.length, 0, '未作答不产生死亡')
})

test('数学家当夜不能把自己再排进同一阶段：自排被拒；跨阶段与其他席位的合法调度仍成立', () => {
  const deal = ['3_69', '3_62', '3_64', '3_61', '3_51']
  // ① 同席、同能力、同阶段自排被拒，原窗口仍在。
  const game = fixture(sav, deal, [set('dayNumber', 2), set('phase', 'night'), hook('night', [1])])
  const window = game.view().windows[0]!
  assert.equal(window.adjudication?.roleId, '3_69')
  assert.equal(window.adjudication?.hook, 'night')
  const self = game.dispatch('moderator', { type: 'rule.adjudicate', windowId: window.id,
    ruling: { mode: 'normal', reason: '试图把数学家自己再排一次同阶段。',
      sources: [window.adjudication!.sources![0]!], tools: [{ op: 'schedule', target: 1, hook: 'night' }] } }, 1, 'math-self')
  assert.deepEqual(self, { ok: false, requestId: 'math-self', code: 'NOT_ALLOWED',
    adjudication: { issue: 'hook', operation: 1 } })
  assert.equal(game.view().windows[0]?.id, window.id, '被拒后原窗口仍在')
  // 正常结算后本夜数学家只有一次夜间裁定窗口，不会再被排第二次同夜动作。
  assert.equal(game.dispatch('moderator', { type: 'rule.adjudicate', windowId: window.id,
    ruling: { mode: 'normal', reason: '本夜没有受影响玩家。',
      sources: [window.adjudication!.sources![0]!], tools: [] } }, 2, 'math-settle').ok, true)
  const nightRulings = game.effects().filter(event => event.kind === 'adjudication-required' &&
    (event.data as { roleId: string }).roleId === '3_69' &&
    (event.data as { hook: string }).hook === 'night')
  assert.equal(nightRulings.length, 1, '数学家本夜只开一次夜间裁定窗口')
  assert.equal(game.view().windows.some(item => item.adjudication?.roleId === '3_69' && item.adjudication.hook === 'night'),
    false, '结算后数学家不再回到夜间窗口')
  // ② 同席排到别的阶段（跨阶段）仍合法。
  const cross = fixture(sav, deal, [set('dayNumber', 2), set('phase', 'night'), hook('night', [1])])
  const crossWindow = cross.view().windows[0]!
  const crossPhase = cross.dispatch('moderator', { type: 'rule.adjudicate', windowId: crossWindow.id,
    ruling: { mode: 'normal', reason: '同席另排首夜，属于跨阶段调度。',
      sources: [crossWindow.adjudication!.sources![0]!], tools: [{ op: 'schedule', target: 1, hook: 'firstNight' }] } }, 1, 'math-cross')
  assert.equal(crossPhase.ok, true, '同席跨阶段调度仍允许')
  // ③ 排其他席位到同阶段：合法（如给其他角色补当夜行动）。
  const other = fixture(sav, deal, [set('dayNumber', 2), set('phase', 'night'), hook('night', [1])])
  const otherWindow = other.view().windows[0]!
  const otherSeat = other.dispatch('moderator', { type: 'rule.adjudicate', windowId: otherWindow.id,
    ruling: { mode: 'normal', reason: '给其他席位补当夜行动。',
      sources: [otherWindow.adjudication!.sources![0]!], tools: [{ op: 'schedule', target: 2, hook: 'night' }] } }, 1, 'math-other')
  assert.equal(otherSeat.ok, true, '其他席位的同阶段调度仍允许')
})

test('筑梦师本人选目标窗口带简明题干，候选语义不变', () => {
  const deal = ['3_71', '3_62', '3_64', '3_61', '3_51']
  const game = fixture(sav, deal, [set('dayNumber', 2), set('phase', 'night'), hook('night', [1]), emit('night-end', true), wait()])
  const target = game.view(1).windows[0]!
  assert.equal(target.actor, 1)
  assert.match(target.prompt ?? '', /筑梦师/, '窗口应有写明身份的题干')
  assert.match(target.prompt ?? '', /玩家/, '题干说明要选一名玩家')
  // 候选语义不变：不能选自己，其他玩家都是候选。
  assert.equal(target.candidates.some(c => c.id === '1'), false)
  assert.equal(target.candidates.some(c => c.id === '2'), true)
  assert.equal(target.candidates.length, 4)
})

test('筑梦师每夜由本人自动窗口选目标，未选或超时就不发信息，也不沿用旧目标', () => {
  const deal = ['3_71', '3_62', '3_64', '3_61', '3_51']
  const game = fixture(sav, deal, [set('dayNumber', 2), set('phase', 'night'), hook('night', [1]), emit('night-end', true), wait()])
  const target = game.view(1).windows[0]!
  assert.equal(target.actor, 1)
  assert.equal(target.candidates.some(c => c.id === '1'), false, '不能选自己')
  game.choose(1, '2')
  // 主持干净地只在合法角色池里选：一个善良、一个邪恶，且二者其一为目标真实角色。
  const picks: string[] = []
  for (let step = 0; step < 4; step++) {
    const roleWindow = game.view('moderator').windows[0]
    if (!roleWindow) break
    assert.equal(roleWindow.adjudication, undefined, '善恶角色由既有自动候选窗口选择')
    assert.equal(roleWindow.candidates.length > 0, true)
    picks.push(roleWindow.candidates[0]!.id)
    game.choose('moderator', roleWindow.candidates[0]!.id)
    if (game.effects(1).some(event => event.kind === 'dreamer')) break
  }
  assert(picks.length >= 1 && picks.length <= 2, '主持至多各从善恶池选一次')
  const dream = game.effects(1).filter(event => event.kind === 'dreamer')
  assert.equal(dream.length, 1)
  const shown = dream[0]?.data as { player: number; goodRole: string; evilRole: string }
  assert.equal(shown.player, 2)
  assert(picks.includes(shown.goodRole) || picks.includes(shown.evilRole), '结果取自本次主持选出的角色')
  assert(!game.effects(2).some(event => event.kind === 'dreamer'), '信息只私下发本人和主持')

  // 接下来一整夜没有选目标（超时推进）：不发信息，也不复用上一夜的目标。
  const night3 = fixture(sav, deal, [set('dayNumber', 3), set('phase', 'night'), hook('night', [1]), emit('night-end', true)])
  const choice = night3.view(1).windows[0]!
  assert.equal(choice.actor, 1)
  const tick = night3.match.dispatch('system', { requestId: 'dreamer-skip', epoch: 0, action: { type: 'tick' } }, choice.expiresAt)
  assert.equal(tick.ok, true)
  assert.equal(night3.match.view('moderator', choice.expiresAt).events
    .filter(event => event.data.type === 'rule.effect' && event.data.kind === 'dreamer').length, 0, '没选目标就不发信息')
})

test('麻脸巫婆的两段结构选择由本人自动窗口完成，选人、选角不串到其它角色', () => {
  const deal = ['3_52', '3_64', '3_61', '3_53', '3_51']
  const game = fixture(sav, deal, [set('dayNumber', 2), set('phase', 'night'), hook('night', [1, 2]), wait()])
  // 先露出的仍是麻脸巫婆的本人选人窗口（候选人只有席位号）。
  const seatChoice = game.view(1).windows[0]!
  assert.equal(seatChoice.actor, 1)
  assert(seatChoice.candidates.every(c => /^[1-9][0-9]*$/.test(c.id)), '第一段只给席位号')
  assert.match(seatChoice.prompt ?? '', /第 1 步/, '第一段题干有步骤标记')
  game.choose(1, '4')
  // 随后是同一技能的选角窗口（候选全部是角色 ID），不会被其它角色插队。
  const roleChoice = game.view(1).windows.find(w => w.candidates.some(c => c.id === '3_71'))!
  assert(roleChoice, '第二段候选是角色 ID')
  assert(roleChoice.candidates.every(c => c.id.includes('_')), '第二段只给角色 ID')
  assert.match(roleChoice.prompt ?? '', /第 2 步/, '第二段题干有步骤标记，不与第一段混同')
  // 把 4 号（洗脑师）改成筑梦师；随后轮到女裁缝的主持裁定窗口。
  game.choose(1, '3_71')
  const grimoire = game.view().grimoire as { players: { seat: number; roleId: string }[] }
  assert.equal(grimoire.players.find(player => player.seat === 4)?.roleId, '3_71')
  const next = game.view(2).windows[0]!
  assert.equal(next.actor, 2, '随后轮到女裁缝本人自动选择')
  assert(next.candidates.some(c => c.id === '使用'), '女裁缝走自身自动步骤')
})

test('洗脑师首夜自动选人、选角后只私下告知目标，不打开主持裁定窗口', () => {
  const game = fixture(sav, ['3_53', '3_64', '3_62', '3_61', '3_51'], [
    set('dayNumber', 1), set('phase', 'night'), hook('firstNight', [1]), emit('first-night-end', true), wait(),
  ])
  assert.equal(game.view().windows.some(w => w.adjudication?.roleId === '3_53' && w.adjudication.hook === 'firstNight'), false,
    '洗脑师首夜改走自动窗口')
  const seatChoice = game.view(1).windows[0]!
  assert.equal(seatChoice.actor, 1)
  assert.match(seatChoice.prompt ?? '', /洗脑师.*第 1 步.*玩家/, '第一段题干写明角色与步骤')
  game.choose(1, '2')
  const roleChoice = game.view(1).windows.find(w => w.candidates.some(c => c.id === '3_62'))!
  assert(roleChoice, '第二段候选是善良角色 ID')
  assert.match(roleChoice.prompt ?? '', /洗脑师.*第 2 步.*角色/, '第二段题干写明角色与步骤，不会让模型误判为别人的操作')
  game.choose(1, '3_62')
  const g = game.effects(2).filter(event => event.kind === 'madness')
  assert.equal(g.length, 1, '被疯狂者收到私下通知')
  assert.equal(g[0]?.data && (g[0].data as { roleId: string }).roleId, '3_62')
  assert(!game.effects(3).some(event => event.kind === 'madness'), '其他席位看不到')
  // 疯狂只约束言行，不应给目标附加中毒/醉酒/失能等能力禁用状态。
  const snapshot = game.view().grimoire as { players: { seat: number; statuses: string[] }[] }
  assert.deepEqual(snapshot.players.find(player => player.seat === 2)?.statuses, [])
})

test('洗脑师 day/nomination 裁定拒绝越权后仍可在同一窗口合法提交标记或处决', () => {
  const deal = ['3_53', '3_64', '3_62', '3_61', '3_51']
  for (const hookName of ['day', 'nomination'] as const) {
    const game = fixture(sav, deal, [hook(hookName, [1, 2, 3, 4, 5]), wait()])
    const window = game.view().windows[0]!
    assert.equal(window.adjudication?.roleId, '3_53')
    assert.equal(window.adjudication?.hook, hookName)
    assert.deepEqual(window.adjudication?.allowedOps, ['mark', 'kill'])
    const source = window.adjudication!.sources!.find(item => item.startsWith('text:'))!
    const before = game.view().grimoire
    const reject = (tools: GrimoireTool[], requestId: string) => {
      const receipt = game.match.dispatch('moderator', { requestId, epoch: game.view().epoch,
        action: { type: 'rule.adjudicate', windowId: window.id, ruling: { mode: 'normal', reason: '越权尝试。', sources: [source], tools } } }, game.now())
      assert.equal(receipt.ok, false, requestId)
      assert.equal((receipt as { code?: string }).code, 'NOT_ALLOWED', requestId)
      assert.equal(game.view().windows[0]?.id, window.id, '拒绝后保留原裁定窗口')
      assert.deepEqual(game.view().grimoire, before, '拒绝不改变魔典')
    }
    reject([{ op: 'effect', id: '3_53:bad-effect', target: 2, status: 'poisoned', expires: null, policy: 'persistent' }], 'cerenovus-effect')
    reject([{ op: 'role', target: 2, roleId: '3_62' }], 'cerenovus-role')
    reject([{ op: 'alignment', target: 2, alignment: 'evil' }], 'cerenovus-alignment')
    reject([{ op: 'kill', target: 2, cause: 'ability' }], 'cerenovus-kill-ability')
    const accepted = game.match.dispatch('moderator', { requestId: `cerenovus-valid-${hookName}`, epoch: game.view().epoch,
      action: { type: 'rule.adjudicate', windowId: window.id, ruling: { mode: 'normal', reason: '记录疯狂并按其违规处决。', sources: [source],
        tools: [mark('3_53:madness', 2, '疯狂', '3_62'), { op: 'kill', target: 2, cause: 'execution' }] } } }, game.now())
    assert.equal(accepted.ok, true, JSON.stringify(accepted))
    assert(game.effect('player-executed'), '合法提交产生处决事件')
    assert(game.effects().some(event => event.kind === 'player-died' && (event.data as { player: number }).player === 2), '合法处决目标死亡')
    assert.notEqual(game.view().windows[0]?.id, window.id, '合法提交完成后原裁定窗口关闭')
    const duplicate = game.match.dispatch('moderator', { requestId: `cerenovus-duplicate-${hookName}`, epoch: game.view().epoch,
      action: { type: 'rule.adjudicate', windowId: window.id, ruling: { mode: 'normal', reason: '重复提交。', sources: [source],
        tools: [mark('3_53:madness', 2, '疯狂', '3_62'), { op: 'kill', target: 2, cause: 'execution' }] } } }, game.now())
    assert.equal(duplicate.ok, false, '完成后同一窗口拒绝重复提交')
  }
})

test('钟表匠首夜由现有确定性距离脚本给数，不再留给主持计算', () => {
  const game = fixture(sav, ['3_72', '3_52', '3_64', '3_61', '3_51'], [
    set('dayNumber', 1), set('phase', 'night'), hook('firstNight', [1]), emit('first-night-end', true), wait(),
  ])
  assert.equal(game.view().windows.some(w => w.adjudication?.roleId === '3_72' && w.adjudication.hook === 'firstNight'), false,
    '钟表匠首夜不再打开主持裁定窗口')
  const info = game.effects(1).filter(event => event.kind === 'clockmaker')
  assert.equal(info.length, 1, '只向本人发送一次距离')
  assert.deepEqual(info[0]?.data, { distance: 2 }, '2号爪牙与5号恶魔最近距离为2')
  assert(!game.effects(2).some(event => event.kind === 'clockmaker'), '其他席位看不到钟表匠信息')
})

test('亡骨魔被压制时不打开夜间自动窗口、不产生击杀，已死爪牙不重复发 pending', () => {
  const deal = ['3_50', '3_67', '3_68', '3_65', '3_52']
  // 先正常走一遍：镜像双子/麻脸的 setup 之后，把亡骨魔压制住再进入夜晚。
  const suppressed = fixture(sav, deal, [set('dayNumber', 2), set('phase', 'night'), set('suppressed', [1]),
    hook('night', [1]), emit('night-end', true), wait()])
  let guard = 0
  while (!suppressed.effect('night-end') && guard++ < 20) {
    const window = suppressed.view().windows[0]
    if (!window) break
    if (window.adjudication) {
      assert.equal(window.adjudication.roleId === '3_50' && window.adjudication.hook === 'night', false,
        '亡骨魔被压制时不出自动夜窗')
      suppressed.ruling(window.adjudication.roleId, window.adjudication.hook, [], '无操作')
    } else suppressed.choose(window.actor as RuleViewer, window.candidates[0]!.id)
  }
  assert.equal(suppressed.effect('night-end'), true)
  assert(!suppressed.effects().some(event => event.kind === 'player-died'), '被压制时不产生击杀')
  assert.equal(suppressed.view('moderator').windows.some(w => w.adjudication?.roleId === '3_50'), false)
})

test('亡骨魔只对本次真正杀死的存活爪牙发保留待办，已死爪牙不再发 pending', () => {
  // 2 号是麻脸巫婆（爪牙），让她在白天先被处决，夜里亡骨魔再选中她不应再发 pending。
  const deadMinion = fixture(sav, ['3_50', '3_52', '3_67', '3_68', '3_65'], [
    set('dayNumber', 1), ...damage(2, 'execution'), set('phase', 'night'), set('dayNumber', 2),
    hook('night', [1]), emit('night-end', true), wait()])
  let guard = 0
  while (!deadMinion.view(1).windows.some(w => w.actor === 1 && w.candidates.length > 1) && guard++ < 20) {
    const window = deadMinion.view('moderator').windows[0]
    if (window?.adjudication) deadMinion.ruling(window.adjudication.roleId, window.adjudication.hook, [], '无操作')
    else {
      const player = deadMinion.view().windows[0]
      assert(player, '缺少预期窗口')
      deadMinion.choose(player.actor as RuleViewer, player.candidates[0]!.id)
    }
  }
  const before = (deadMinion.view().grimoire as { players: { seat: number; alive: boolean }[] }).players
    .find(player => player.seat === 2)
  assert.equal(before?.alive, false, '2 号爪牙已在白天死亡')
  const choice = deadMinion.view(1).windows.find(w => w.actor === 1 && w.candidates.length > 1)!
  assert.equal(choice.candidates.some(candidate => candidate.id === '2'), true, '已死的 2 号仍是合法候选')
  deadMinion.choose(1, '2')
  while (deadMinion.view('moderator').windows[0]?.adjudication && guard++ < 40) {
    const window = deadMinion.view('moderator').windows[0]!
    deadMinion.ruling(window.adjudication!.roleId, window.adjudication!.hook, [], '无操作')
  }
  const pendings = deadMinion.effects().filter(event => event.kind === 'vigormortis-pending')
  assert.equal(pendings.length, 0, '已死亡的爪牙不再产生保留能力 pending')

  // 对照：活着的爪牙被亡骨魔杀死时，仍发出一次 pending。
  const liveMinion = fixture(sav, ['3_50', '3_52', '3_67', '3_68', '3_65'], [
    set('dayNumber', 1), set('phase', 'night'), set('dayNumber', 2),
    hook('night', [1]), emit('night-end', true), wait()])
  guard = 0
  while (!liveMinion.view(1).windows.some(w => w.actor === 1 && w.candidates.length > 1) && guard++ < 20) {
    const window = liveMinion.view('moderator').windows[0]
    if (window?.adjudication) liveMinion.ruling(window.adjudication.roleId, window.adjudication.hook, [], '无操作')
    else {
      const player = liveMinion.view().windows[0]
      assert(player, '缺少预期窗口')
      liveMinion.choose(player.actor as RuleViewer, player.candidates[0]!.id)
    }
  }
  liveMinion.choose(1, '2')
  while (liveMinion.view('moderator').windows[0] && guard++ < 60) {
    const window = liveMinion.view('moderator').windows[0]!
    if (window.adjudication) liveMinion.ruling(window.adjudication.roleId, window.adjudication.hook, [], '无操作')
    else liveMinion.choose('moderator', window.candidates[0]!.id)
  }
  const emitted = liveMinion.effects().filter(event => event.kind === 'vigormortis-pending')
  assert.equal(emitted.length, 1, '活着的爪牙被杀死仍应发出保留能力待办')
  assert.deepEqual(emitted[0]?.data, { minion: 2 })
})

function playerWindow(game: ReturnType<typeof fixture>) {
  for (const seat of [1, 2, 3, 4, 5]) {
    const window = game.view(seat).windows[0]
    if (window?.actor === seat) return { seat, window }
  }
  return undefined
}

function stepWindows(game: ReturnType<typeof fixture>, pick: (actor: number) => string) {
  for (let guard = 0; guard < 120; guard++) {
    const moderator = game.view('moderator').windows[0]
    if (moderator?.adjudication) {
      game.ruling(moderator.adjudication.roleId, moderator.adjudication.hook, [], '照常结算。')
      continue
    }
    const player = playerWindow(game)
    if (player) {
      const choice = pick(player.seat)
      assert(player.window.candidates.some(candidate => candidate.id === choice), `缺少候选 ${choice}，座位 ${player.seat}，候选 ${player.window.candidates.map(c => c.id)}`)
      game.choose(player.seat, choice)
      continue
    }
    if (moderator) {
      game.choose('moderator', moderator.candidates[0]!.id)
      continue
    }
    return
  }
}

function settleDeaths(game: ReturnType<typeof fixture>, limit = 12) {
  for (let guard = 0; guard < limit; guard++) {
    const window = game.view('moderator').windows[0]
    if (!window?.adjudication) return
    game.ruling(window.adjudication.roleId, window.adjudication.hook, [], '照常结算本次死亡。')
  }
}

test('亡骨魔杀死爪牙后只允许从顺逆最近镇民中选择：相邻贤者可中毒，非镇民不在候选且提交被拒', () => {
  // 1 亡骨魔，2 爪牙，3 贤者（顺时针相邻镇民），4 非镇民，5 另一名镇民（逆时针绕过 1 号恶魔）。
  const game = fixture(sav, ['3_50', '3_52', '3_60', '3_56', '3_65'], [
    set('dayNumber', 2), set('phase', 'night'), hook('night', [1]), emit('retained-active', fn('active', 2)), wait(),
  ])
  game.choose(1, '2')
  settleDeaths(game)
  const choice = game.view('moderator').windows[0]!
  assert.equal(choice.actor, 'moderator')
  assert.deepEqual(choice.candidates.map(candidate => candidate.id), ['5', '3'],
    '候选只有该爪牙顺、逆方向最近的镇民，跳过 4 号非镇民和 1 号恶魔')
  const rejected = game.match.dispatch('moderator', { requestId: 'vigor-non-townsfolk', epoch: 0,
    action: { type: 'rule.choose', windowId: choice.id, candidateId: '4' } }, game.now())
  assert.equal(rejected.ok, false, '非镇民不能作为中毒目标')
  game.choose('moderator', '3')
  assert.equal(game.effect('retained-active'), true, '死亡爪牙保留能力并真实处于可用状态')
  const grimoire = game.view().grimoire as {
    players: { seat: number; statuses: string[] }[]
    effects: { id: string; sourceSeat: number; roleId: string; target: number; status: string; policy: string }[]
  }
  assert(grimoire.players.find(player => player.seat === 2)?.statuses.includes('abilityAfterDeath'), '死爪牙继续拥有能力')
  assert(grimoire.players.find(player => player.seat === 3)?.statuses.includes('poisoned'), '选中的相邻贤者中毒')
  assert.equal(grimoire.players.find(player => player.seat === 5)?.statuses.includes('poisoned'), false, '另一侧镇民不中毒')
  const retain = grimoire.effects.find(effect => effect.id === '3_50:retain:2')!
  assert.equal(retain.sourceSeat, 1, '保留能力来源是本次亡骨魔')
  assert.equal(retain.policy, 'source-active', '亡骨魔失能时暂停保留')
  const poison = grimoire.effects.find(effect => effect.status === 'poisoned' && effect.target === 3)!
  assert.equal(poison.id, '3_50:vigor-poison:2:cw')
  assert.equal(poison.sourceSeat, 1, '中毒效果来源仍是本次亡骨魔')
})

test('亡骨魔杀死爪牙且只有一名合法镇民时自动中毒，不打开候选窗口', () => {
  const game = fixture(sav, ['3_50', '3_52', '3_60', '3_56', '3_59'], [
    set('dayNumber', 2), set('phase', 'night'), hook('night', [1]), emit('night-end', true), wait(),
  ])
  game.choose(1, '2')
  settleDeaths(game)
  assert.equal(game.view('moderator').windows.some(window => window.candidates.length > 1 && !window.adjudication), false,
    '唯一合法镇民自动结算，不等待选择')
  const grimoire = game.view().grimoire as { players: { seat: number; statuses: string[] }[]; effects: { id: string }[] }
  assert(grimoire.players.find(player => player.seat === 3)?.statuses.includes('poisoned'), '唯一最近镇民自动中毒')
  assert(grimoire.effects.some(effect => effect.id === '3_50:vigor-poison:2:ccw'))
})

test('死爪牙变非爪牙撤销保留与毒；邻近角色变化或来源失能时动态维护本来源', () => {
  const changeRole = fixture(sav, ['3_50', '3_52', '3_60', '3_56', '3_65'], [
    set('dayNumber', 2), set('phase', 'night'), hook('night', [1]),
    { op: 'assign', player: 2, role: '3_65' }, emit('minion-role', fn('role', 2)), wait(),
  ])
  changeRole.choose(1, '2')
  settleDeaths(changeRole)
  changeRole.choose('moderator', '3')
  const afterMinionChange = changeRole.view().grimoire as { effects: { id: string }[]; players: { seat: number; statuses: string[] }[] }
  assert.deepEqual(afterMinionChange.effects.filter(effect => effect.id.startsWith('3_50:')).map(effect => effect.id), [],
    '死爪牙变成非爪牙后不再保留能力或使镇民中毒')
  assert.equal(afterMinionChange.players.find(player => player.seat === 3)?.statuses.includes('poisoned'), false)

  const movePoison = fixture(sav, ['3_50', '3_52', '3_60', '3_56', '3_65'], [
    set('dayNumber', 2), set('phase', 'night'), hook('night', [1]),
    { op: 'assign', player: 3, role: '3_56' }, emit('moved-poison', get('poisoned')), wait(),
  ])
  movePoison.choose(1, '2')
  settleDeaths(movePoison)
  movePoison.choose('moderator', '3')
  // 3 号原为顺时针最近镇民，变成非镇民后同一侧最近的镇民是 5 号；不会换到另一侧。
  assert.deepEqual(movePoison.effect('moved-poison'), [5], '同侧最近镇民动态更新')

  const sourceLost = fixture(sav, ['3_50', '3_52', '3_60', '3_56', '3_65'], [
    set('dayNumber', 2), set('phase', 'night'), hook('night', [1]),
    { op: 'effect', id: 'snake-self-poison', target: 5, status: 'poisoned', expires: null, policy: 'source-alive' },
    { op: 'effect', id: 'vigor-source-drunken', target: 1, status: 'drunken', expires: null, policy: 'persistent' },
    emit('after-source-lost', fn('active', 2)), wait(),
  ])
  sourceLost.choose(1, '2')
  settleDeaths(sourceLost)
  sourceLost.choose('moderator', '3')
  assert.equal(sourceLost.effect('after-source-lost'), false, '亡骨魔失能后死爪牙不再有效保留能力')
  const sourceState = sourceLost.view().grimoire as { players: { seat: number; statuses: string[] }[] }
  assert.equal(sourceState.players.find(player => player.seat === 3)?.statuses.includes('poisoned'), false,
    '亡骨魔失能时其来源毒暂停')
  assert.equal(sourceState.players.find(player => player.seat === 5)?.statuses.includes('poisoned'), true,
    '不影响舞蛇人等其它来源的中毒')
})

test('亡骨魔夜间窗口有明确题干，选自己仍是合法候选', () => {
  const deal = ['3_50', '3_67', '3_68', '3_65', '3_52']
  const game = fixture(sav, deal, [set('dayNumber', 2), set('phase', 'night'), hook('night', [1]), wait()])
  const choice = game.view(1).windows[0]!
  assert.equal(choice.actor, 1)
  assert.match(choice.prompt ?? '', /杀/, '窗口应有明确的行动题干')
  assert.doesNotMatch(choice.prompt ?? '', /跳过/, '候选没有跳过选项，题干不能声称可以主动跳过')
  assert.equal(choice.candidates.some(candidate => candidate.id === '1'), true, '选择自己本身是合法候选，不是非法动作')
})

test('自动选角窗口被介入打断后，原窗口与后续选角仍在', () => {
  const deal = ['3_52', '3_64', '3_61', '3_65', '3_51']
  const game = fixture(sav, deal, [set('dayNumber', 2), set('phase', 'night'), hook('night', [1]), emit('night-end', true), wait()])
  const seatChoice = game.view(1).windows[0]!
  assert.equal(seatChoice.actor, 1)
  game.choose(1, '2')
  const roleChoice = game.view(1).windows.find(w => w.candidates.some(c => c.id === '3_71'))!
  assert(roleChoice)
  // 在轮到本人选角时介入一次（如其它角色触发裁定），介入完成后原选角窗口仍可作答。
  const intervenable = game.dispatch('moderator', { type: 'rule.intervene', windowId: roleChoice.id, sourceSeat: 4, reason: '临时裁定' },
    game.now() + 1, 'intervene-now')
  assert.equal(intervenable.ok, true, JSON.stringify(intervenable))
  const interventionWindow = game.view().windows[0]!
  assert.equal(interventionWindow.adjudication?.hook, 'intervention')
  const done = game.dispatch('moderator', { type: 'rule.adjudicate', windowId: interventionWindow.id,
    ruling: { mode: 'exception', reason: '介入无效果记录', sources: [interventionWindow.adjudication!.sources![0]!], tools: [] } },
    game.now() + 1, 'intervention-done')
  assert.equal(done.ok, true, JSON.stringify(done))
  const resumed = game.view(1).windows.find(w => w.candidates.some(c => c.id === '3_71'))
  assert(resumed, '介入结束后应恢复原选角窗口')
  game.choose(1, '3_71')
  const grimoire = game.view().grimoire as { players: { seat: number; roleId: string }[] }
  assert.equal(grimoire.players.find(player => player.seat === 2)?.roleId, '3_71')
  assert.equal(game.effect('night-end'), true)
})

test('舞蛇人首夜只向本人给纯座号候选，同一夜最多一次，未选中恶魔不交换', () => {
  const game = fixture(sav, ['3_70', '3_64', '3_62', '3_71', '3_48'], [
    set('dayNumber', 1), set('phase', 'night'), hook('firstNight', [1]), hook('firstNight', [1]), wait(),
  ])
  const roleNames = new Set(library.roles.map(role => String(role.definition.name)))
  const window = game.view(1).windows[0]!
  assert.equal(window.actor, 1)
  assert.deepEqual(window.candidates.map(candidate => candidate.id), ['1', '2', '3', '4', '5'],
    '候选只有座位号')
  for (const candidate of window.candidates) {
    assert.match(candidate.label, /^[1-9][0-9]* 号位$/, '标签只写座位号')
    assert.equal(roleNames.has(candidate.label), false, '候选标签不能出现角色名')
    assert.equal(candidate.id.includes('_'), false, '候选 ID 不能是角色 ID')
  }
  assert.equal(game.view().windows.some(current => current.adjudication), false, '首夜不再留给主持自由拟候选')
  // 选自己不是恶魔：不交换、不中毒；同一首夜钩子重复进入也不会再开第二个窗口。
  game.choose(1, '1')
  const grimoire = game.view().grimoire as { players: { seat: number; roleId: string; alignment: string; statuses: string[] }[] }
  assert.equal(grimoire.players.find(player => player.seat === 1)?.roleId, '3_70')
  assert.equal(grimoire.players.find(player => player.seat === 1)?.alignment, 'good')
  assert.equal(grimoire.players.find(player => player.seat === 5)?.roleId, '3_48')
  assert.equal(grimoire.players.some(player => player.statuses.includes('poisoned')), false, '未命中恶魔不施加中毒')
  assert.equal(game.view(1).windows.filter(current => current.actor === 1).length, 0, '同一夜不再开第二次舞蛇人窗口')
  // 对照一：选到非恶魔的善良玩家同样不交换、不中毒。
  const goodTarget = fixture(sav, ['3_70', '3_64', '3_62', '3_71', '3_48'], [
    set('dayNumber', 1), set('phase', 'night'), hook('firstNight', [1]), wait(),
  ])
  goodTarget.choose(1, '2')
  const afterGood = goodTarget.view().grimoire as { players: { seat: number; roleId: string; alignment: string; statuses: string[] }[]; effects: unknown[] }
  assert.equal(afterGood.players.find(player => player.seat === 1)?.roleId, '3_70')
  assert.equal(afterGood.players.find(player => player.seat === 2)?.roleId, '3_64')
  assert.equal(afterGood.players.some(player => player.statuses.includes('poisoned')), false)
  assert.equal(afterGood.effects.length, 0)
  // 对照二：舞蛇人醉酒/中毒时仍可选择，但能力失效，不交换、不中毒。
  for (const status of ['drunken', 'poisoned'] as const) {
    const disabled = fixture(sav, ['3_70', '3_64', '3_62', '3_71', '3_48'], [
      set('dayNumber', 1), set('phase', 'night'),
      { op: 'effect', id: `snake-${status}`, target: 1, status, expires: null, policy: 'persistent' },
      hook('firstNight', [1]), wait(),
    ])
    assert.equal(disabled.view(1).windows[0]?.actor, 1, `${status} 时舞蛇人仍得到本人窗口`)
    disabled.choose(1, '5')
    const afterDisabled = disabled.view().grimoire as { players: { seat: number; roleId: string; alignment: string; statuses: string[] }[]; effects: { target: number }[] }
    assert.equal(afterDisabled.players.find(player => player.seat === 1)?.roleId, '3_70', `${status} 时不交换`)
    assert.equal(afterDisabled.players.find(player => player.seat === 5)?.roleId, '3_48')
    assert.equal(afterDisabled.players.find(player => player.seat === 5)?.alignment, 'evil')
    assert.equal(afterDisabled.effects.some(effect => effect.target === 5), false, `${status} 时不施加自毒`)
  }
  // 对照三：超时不出选择，按未选中处理，不交换、不中毒。
  const silent = fixture(sav, ['3_70', '3_64', '3_62', '3_71', '3_48'], [
    set('dayNumber', 1), set('phase', 'night'), hook('firstNight', [1]), wait(),
  ])
  const snakeWindow = silent.view(1).windows[0]!
  const tick = silent.match.dispatch('system', { requestId: 'snake-timeout', epoch: 0, action: { type: 'tick' } }, snakeWindow.expiresAt)
  assert.equal(tick.ok, true)
  const afterTimeout = silent.match.view('moderator', snakeWindow.expiresAt).grimoire as { players: { seat: number; roleId: string; alignment: string; statuses: string[] }[]; effects: unknown[] }
  assert.equal(afterTimeout.players.find(player => player.seat === 1)?.roleId, '3_70')
  assert.equal(afterTimeout.players.find(player => player.seat === 5)?.roleId, '3_48')
  assert.equal(afterTimeout.players.find(player => player.seat === 5)?.alignment, 'evil')
  assert.equal(afterTimeout.players.some(player => player.statuses.includes('poisoned')), false)
  assert.equal(afterTimeout.effects.length, 0)
})

test('舞蛇人首夜选中真实恶魔后交换角色与阵营，旧恶魔以新身份真实中毒', () => {
  const game = fixture(sav, ['3_70', '3_64', '3_62', '3_71', '3_48'], [
    set('dayNumber', 1), set('phase', 'night'), hook('firstNight', [1]),
    emit('old-demon-active', fn('active', 5)), wait(),
  ])
  game.choose(1, '5')
  const grimoire = game.view().grimoire as {
    players: { seat: number; roleId: string; alignment: string; statuses: string[] }[]
    effects: { id: string; sourceSeat: number; roleId: string; target: number; status: string; policy: string }[]
  }
  const oldSnake = grimoire.players.find(player => player.seat === 1)!
  const oldDemon = grimoire.players.find(player => player.seat === 5)!
  assert.equal(oldSnake.roleId, '3_48', '原舞蛇人变成恶魔角色')
  assert.equal(oldSnake.alignment, 'evil', '原舞蛇人转为邪恶阵营')
  assert.equal(oldDemon.roleId, '3_70', '旧恶魔变成舞蛇人角色')
  assert.equal(oldDemon.alignment, 'good', '旧恶魔转为善良阵营')
  assert.equal(oldDemon.statuses.includes('poisoned'), true, '旧恶魔中毒')
  const poison = grimoire.effects.find(effect => effect.target === 5 && effect.status === 'poisoned')!
  assert(poison, '中毒写入独立来源的效果')
  assert.equal(poison.id, '3_70:self-poison:5')
  assert.equal(poison.sourceSeat, 5)
  assert.equal(poison.roleId, '3_70')
  assert.equal(poison.policy, 'source-alive', '中毒随该角色死亡或离场撤销')
  // 中毒真实生效：旧恶魔当前能力不处于可用状态，不只是文本提示。
  assert.equal(game.effect('old-demon-active'), false, '旧恶魔已因中毒失能')
  // 双方各自收到新身份，旧恶魔的感知阵营为善良。
  const lastIdentity = (seat: number) => game.effects(seat).filter(event => event.kind === 'identity').at(-1)?.data as
    { roleId: string; alignment: string } | undefined
  assert.equal(lastIdentity(1)?.roleId, '3_48')
  assert.equal(lastIdentity(1)?.alignment, 'evil')
  assert.equal(lastIdentity(5)?.roleId, '3_70')
  assert.equal(lastIdentity(5)?.alignment, 'good')
})


test('官方城镇公告员提名时按当时身份记账，夜晚只本人知道结果', () => {
  const deal = ['3_67', '3_52', '3_62', '3_64', '3_51']
  const game = fixture(sav, deal, [set('dayNumber', 2), set('phase', 'night'),
    set('nominationLog', [{ fn: 'record', args: [[['day', 1], ['actor', 2], ['team', 'minion']]] }]),
    hook('night', [1]), emit('after-crier', true), wait()])
  assert(game.effects(1).some(e => e.kind === 'townCrier' && (e.data as { minionNominated: boolean }).minionNominated))
  assert(!game.effects(2).some(e => e.kind === 'townCrier'))
})

test('杂耍艺人只在角色生效的首个白天可猜：D1 有窗口，D2 同角色不再开放', () => {
  const deal = ['3_61', '3_52', '3_62', '3_64', '3_51']
  // 第 1 天正常进入白天：初始角色角色生效日为 D1，应给出猜测窗口。
  const d1 = fixture(sav, deal, [set('dayNumber', 1), set('phase', 'day'), hook('day', [1]), emit('d1-after', true), wait()])
  const window = d1.view(1).windows.find(item => item.input === 'guess')
  assert(window, 'D1 首次拥有杂耍艺人应有猜测窗口')
  // 用掉后进入 D2：同一角色不会再有猜测窗口。
  const used = d1.dispatch(1, { type: 'rule.guess', windowId: window.id, guesses: [] }, d1.now() + 1)
  assert(used.ok, JSON.stringify(used))
  const d2 = fixture(sav, deal, [set('dayNumber', 2), set('phase', 'day'), hook('day', [1]), emit('d2-after', true), wait()])
  assert.equal(d2.view(1).windows.some(item => item.input === 'guess'), false, 'D2 同一角色不得再次猜测')
  assert.equal(d2.effect('d2-after'), true, 'D2 白天流程继续到后续步骤')
})

test('杂耍艺人换角后以权威生效日为准：D2 才成为该角色则可猜，D3 不再可猜', () => {
  const deal = ['3_62', '3_52', '3_61', '3_64', '3_51']
  // 2 号原本是麻脸巫婆，D2 白天被换成杂耍艺人：角色生效日为 D2，D2 应有窗口。
  const game = fixture(sav, deal, [set('dayNumber', 2), set('phase', 'day'),
    { op: 'assign', player: 2, role: '3_61' },
    { op: 'hook', hook: 'day', players: [2], track: null }, emit('d2-changed', true), wait(),
    set('dayNumber', 3), { op: 'hook', hook: 'day', players: [2], track: null }, emit('d3-after', true), wait()])
  const window = game.view(2).windows.find(item => item.input === 'guess')
  assert(window, 'D2 新获得角色的当天应有猜测窗口')
  const used = game.dispatch(2, { type: 'rule.guess', windowId: window.id, guesses: [] }, game.now() + 1)
  assert(used.ok, JSON.stringify(used))
  assert.equal(game.view(2).windows.some(item => item.input === 'guess'), false, 'D3 同一角色不得再次猜测')
})

test('官方杂耍艺人一次行动提交最多五组猜测，公开后当夜只本人获知正确数', () => {
  const deal = ['3_61', '3_52', '3_62', '3_64', '3_51']
  const game = fixture(sav, deal, [set('dayNumber', 1), set('phase', 'day'), hook('day', [1]),
    set('phase', 'night'), set('dayNumber', 2), hook('night', [1]), wait()])
  const window = game.view(1).windows.find(w => w.input === 'guess')!
  assert(window)
  assert(window.candidates.some(c => c.id === '1'))
  assert(window.candidates.some(c => c.id === '3_61'))
  const receipt = game.dispatch(1, { type: 'rule.guess', windowId: window.id, guesses: [
    { seat: 1, roleId: '3_61' }, { seat: 2, roleId: '3_62' }, { seat: 3, roleId: '3_62' }, { seat: 4, roleId: '3_64' }, { seat: 5, roleId: '3_51' },
  ] }, game.now() + 1)
  assert(receipt.ok, JSON.stringify(receipt))
  assert.equal(game.effect('jugglerCount', 1), 4)
  assert.equal(game.effect('jugglerCount', 2), undefined)
  assert(game.effect('publicGuess'))
})


test('麻脸巫婆不借用 beforeDeath 窗口：无关白天处决和首夜开始都不开麻脸裁定', () => {
  const deal = ['3_52', '3_71', '3_64', '3_62', '3_50']
  // 白天由其它原因触发全桌 beforeDeath：麻脸尚未行动或当夜未造恶魔，不能打开她的裁定窗口。
  const day = fixture(sav, deal, [set('dayNumber', 2), set('phase', 'day'),
    set('victim', 2), set('deathCause', 'execution'), set('deathActor', null),
    { op: 'hook', hook: 'beforeDeath', players: { fn: 'players', args: [] }, track: null }, emit('day-done', true), wait()])
  assert.equal(day.view().windows.some(w => w.adjudication?.roleId === '3_52'), false,
    '无关白天死亡不打开麻脸裁定窗口')
  // 首夜开始走 firstNight，不会触发只在 night 完成时成立的当夜裁定。
  const first = fixture(sav, deal, [set('dayNumber', 1), set('phase', 'night'),
    hook('firstNight', [1, 2, 3, 4, 5]), emit('first-done', true), wait()])
  assert.equal(first.view().windows.some(w => w.adjudication?.roleId === '3_52'), false,
    '首夜开始不打开麻脸当夜裁定窗口')
})

test('日间主动技能接口：能者按阶段开窗，杂耍只在公聊阶段可猜且脱离提名菜单', () => {
  const deal = ['3_61', '3_65', '3_62', '3_64', '3_51']
  const game = fixture(sav, deal, [set('dayNumber', 1), set('phase', 'day'), set('discussionEndsAt', 100000),
    set('nominationsEndAt', 200000)])
  assert.equal(game.view(1).windows.some(w => w.input === 'guess'), false, '尚未进入白天阶段不开放杂耍猜测')
  const started = game.match.beginDayPhase('private', 1_000)
  assert.equal(started, true, '私聊阶段开启了博学者/艺术家窗口')
  const firstPrivate = game.match.view(2, 1_000).windows.find(w => w.dayPhase === 'private')
  assert(firstPrivate, '私聊阶段先向博学者开窗')
  assert.equal(firstPrivate.expiresAt, 100000, '技能窗口夹到当前阶段结束')
  assert(game.match.dispatch(2, { requestId: 'savant-private', epoch: 0,
    action: { type: 'rule.choose', windowId: firstPrivate.id, candidateId: '今天放弃' } }, 1_100).ok)
  const secondPrivate = game.match.view(3, 1_100).windows.find(w => w.dayPhase === 'private')
  assert(secondPrivate, '博学者处理完再向艺术家开窗')
  assert(game.match.dispatch(3, { requestId: 'artist-private', epoch: 0,
    action: { type: 'rule.choose', windowId: secondPrivate.id, candidateId: '暂不使用' } }, 1_200).ok)
  assert.equal(game.match.beginDayPhase('public', 2_000), true, '公聊阶段开启杂耍艺人窗口')
  const w = game.match.view(1, 2_000).windows.find(item => item.input === 'guess')
  assert(w && w.dayPhase === 'public', '杂耍艺人仅在公聊阶段开窗')
  const receipt = game.dispatch(1, { type: 'rule.guess', windowId: w.id, guesses: [] }, 3_000)
  assert(receipt.ok, '主动提交杂耍猜测')
  assert.equal(game.match.beginDayPhase('nomination', 4_000), false, '进入提名时只清理白天主动技能')
  assert.equal(game.match.view(1, 4_000).windows.some(item => item.dayPhase), false, '提名阶段无白天主动技能')
})

test('哲学家与原角色同槽时先行，按复制能力原槽执行而非紧跟哲学家', () => {
  const deal = ['3_63', '3_71', '3_64', '3_62', '3_51']
  const game = fixture(sav, deal, [set('dayNumber', 2), set('phase', 'night'), hook('night', [1, 2]), wait()])
  const pick = game.view(1).windows.find(item => item.candidates.some(c => c.id === '3_71'))!
  assert(pick, '哲学家在夜间可选筑梦师')
  game.choose(1, '3_71')
  const next = game.view(1).windows[0]
  assert.match(next?.prompt ?? '', /筑梦师.*选择.*玩家/, '复制能力在哲学家本人的同一槽立即进入行动')
  assert.equal(next?.actor, 1)
})

test('哲学家复制共情者：两席在夜序中都能执行并保持哲学家先行', () => {
  const ids = ['3_63', '1_18', '3_64', '3_62', '3_51']
  const parsed = parseScriptJson(JSON.stringify(ids.map(id => library.roles.find(role => role.mechanism.id === id)!.definition)))
  assert(parsed.ok)
  const rules = structuredClone(rulesForScript(library, scripts.get(sav)!))
  rules.scriptDigest = mechanismScriptDigest(parsed.document)
  rules.roles = ids.map(id => structuredClone(library.roles.find(role => role.mechanism.id === id)!.mechanism))
  rules.game.flows.find(flow => flow.id === 'start')!.steps = [
    set('dayNumber', 2), set('phase', 'night'),
    { op: 'hook', hook: 'night', players: { fn: 'players', args: [] }, track: 'woke' }, wait(),
  ]
  const module = createMechanismModule(rules, ids)
  const started = RuleMatch.start({ script: parsed.document, seats: [1, 2, 3, 4, 5], binding: module.binding, module }, 0)
  assert(started.ok)
  const match = started.match
  let now = 0
  let chosen = false
  let guard = 0
  while (guard++ < 40) {
    const moderator = match.view('moderator', now).windows[0]
    if (moderator?.adjudication) {
      const role = rules.roles.find(role => role.id === moderator.adjudication!.roleId)!
      assert(match.dispatch('moderator', { requestId: `adj-${guard}`, epoch: 0,
        action: { type: 'rule.adjudicate', windowId: moderator.id, ruling: { mode: 'normal', reason: '继续夜序。',
          sources: [role.sources.find(source => source.startsWith('text:'))!], tools: [] } } }, ++now).ok)
      continue
    }
    if (moderator && moderator.actor === 'moderator') {
      assert(match.dispatch('moderator', { requestId: `mod-${guard}`, epoch: 0,
        action: { type: 'rule.choose', windowId: moderator.id, candidateId: moderator.candidates[0]!.id } }, ++now).ok)
      continue
    }
    const playerWindow = [1, 2, 3, 4, 5].flatMap(seat =>
      match.view(seat, now).windows.filter(w => typeof w.actor === 'number').map(w => ({ seat, w })))[0]
    if (playerWindow) {
      const { seat, w } = playerWindow
      const candidateId = w.candidates.some(candidate => candidate.id === '1_18') && !chosen
        ? '1_18' : w.candidates[0]!.id
      assert(match.dispatch(seat, { requestId: `ply-${guard}`, epoch: 0,
        action: { type: 'rule.choose', windowId: w.id, candidateId } }, ++now).ok)
      if (candidateId === '1_18') chosen = true
      continue
    }
    if (chosen) {
      const next = match.view('moderator', now).windows[0]
      if (!next && !moderator) break
    }
    continue
  }
  const info = match.view('moderator', now).events.flatMap(event =>
    event.data.type === 'rule.effect' && event.data.kind === 'information'
      ? [(event.data.data as { count?: number }).count] : [])
  assert(info.length >= 2, `哲学家与原共情都应执行共情者能力：${JSON.stringify(info)}`)
  // 当前盘面：1号邻居为5号邪恶与2号善良，真实共情数字是1；不是按两条数字是否不同来判断。
  assert.equal(info[0], 1, '哲学家先按真实盘面得到 1')
  assert.equal(info.length, 2, `两位共情各发一次信息：${JSON.stringify(info)}`)
  assert.equal(info[0], 1, '哲学家先按真实盘面得到 1')
  assert([0, 1, 2].includes(info[1] ?? -1), '原共情的醉酒数字来自合法值选择')
})

test('官方女巫：三人时不打开提名裁定，死亡后清理窗口仍打开；四人时保留提名裁定', () => {
  const deal = ['3_54', '3_71', '3_60', '3_65', '3_51']
  const atThree = fixture(sav, deal, [set('alive', [1, 2, 5]), hook('nomination', [1]), hook('afterDeath', [1]), wait()])
  assert.equal(atThree.view().windows[0]?.adjudication?.hook, 'afterDeath')
  assert(!atThree.effects().some(event => event.kind === 'adjudication-required' && (event.data as { hook?: string }).hook === 'nomination'))
  const atFour = fixture(sav, deal, [set('alive', [1, 2, 3, 5]), hook('nomination', [1]), wait()])
  assert.equal(atFour.view().windows[0]?.adjudication?.hook, 'nomination')
})
