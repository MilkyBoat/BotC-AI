import assert from 'node:assert/strict'
import { randomInt } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { createInterface } from 'node:readline/promises'
import { parseArgs } from 'node:util'
import type { RuleViewer } from '../../contracts/src/rules.ts'
import { parseScriptJson } from '../../script-format/src/index.ts'
import { RuleMatch } from './rule-match.ts'
import { createSanjiaojiuliuModule, selectTrialRoles, trialRoles, trialSeats } from './sanjiaojiuliu.ts'

function shuffledRoles() {
  const shuffled = [...trialRoles]
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = randomInt(i + 1)
    const role = shuffled[i]!
    shuffled[i] = shuffled[j]!
    shuffled[j] = role
  }
  return shuffled
}

function verifyTrial(match: RuleMatch<unknown>, startNoExecution: () => RuleMatch<unknown>) {
  let now = 0
  function events(actor: RuleViewer, kind: string) {
    return match.view(actor, now).events.flatMap(({ data }) =>
      data.type === 'rule.effect' && data.kind === kind ? [data.data] : [])
  }
  function choose(actor: RuleViewer, candidateId: string) {
    const view = match.view(actor, now)
    const window = view.windows.find(item => item.candidates.some(candidate => candidate.id === candidateId))
    assert(window, `${actor} 没有候选 ${candidateId}`)
    const receipt = match.dispatch(actor, {
      requestId: `verify-${now}`, epoch: view.epoch, action: { type: 'rule.choose', windowId: window.id, candidateId },
    }, ++now)
    assert(receipt.ok)
  }
  function voteOn(target: string, voters: number[]) {
    choose('moderator', target)
    for (const player of trialSeats) {
      if (match.view(player, now).windows.length) choose(player, voters.includes(player) ? 'yes' : 'no')
    }
    choose('moderator', 'end')
  }
  for (const player of trialSeats) {
    const identities = events(player, 'identity')
    assert.equal(identities.length, 1)
    assert.equal(Reflect.get(identities[0] as object, 'player'), player)
  }
  assert.equal(events('moderator', 'identity').length, 7)
  assert.deepEqual(events(6, 'known-mother'), [{ player: 7 }])
  assert.deepEqual(events(1, 'known-mother'), [])
  const firstNight = match.view(7, now).windows[0]!
  assert.equal(match.dispatch(1, {
    requestId: 'wrong-player', epoch: 0, action: { type: 'rule.choose', windowId: firstNight.id, candidateId: '3' },
  }, now).ok, false)
  choose(7, '3')
  assert.deepEqual(events('moderator', 'poison-resolved'), [{ player: 3, applied: true }])
  assert.deepEqual(events(3, 'poison-resolved'), [])
  assert.deepEqual(events(1, 'stove-information'), [{ players: [1, 2, 3], roleTypes: 1 }])
  assert.deepEqual(events(2, 'stove-information'), [])
  assert.deepEqual(events(3, 'phase').at(-1), { phase: 'day', day: 1 })

  voteOn('6', [1, 4, 6, 7])
  assert.deepEqual(events(2, 'player-died').at(-1), { player: 6, cause: 'execution' })
  choose(2, '1')
  choose(7, '2')
  assert.deepEqual(events('moderator', 'poison-resolved').at(-1), { player: 2, applied: false })
  assert.deepEqual(events(4, 'incense-information').at(-1), { lit: false })
  choose(3, '2')
  choose('moderator', 'stove')
  assert.deepEqual(events(3, 'doctor-information').at(-1), { player: 2, hint: '灶火' })
  assert.deepEqual(events(5, 'doctor-information'), [])
  choose(5, 'announce')
  assert.deepEqual(events(5, 'watch-information').at(-1), { count: 4 })
  choose('moderator', '1')
  assert.deepEqual(events(1, 'known-mother').at(-1), { player: 7 })
  assert.equal(Reflect.get(events(1, 'identity').at(-1) as object, 'alignment'), '邪恶')
  assert.equal(events(2, 'identity').length, 1)

  voteOn('7', [1, 2, 3, 4])
  assert.deepEqual(events(5, 'game-over'), [{ winner: 'good', reason: '恶魔已死亡' }])
  assert.equal(match.nextDeadline, null)

  const other = startNoExecution()
  function selectOther(actor: RuleViewer, id: string, time: number) {
    const view = other.view(actor, time)
    const window = view.windows[0]!
    assert(other.dispatch(actor, {
      requestId: `other-${time}`, epoch: view.epoch, action: { type: 'rule.choose', windowId: window.id, candidateId: id },
    }, time).ok)
  }
  selectOther(7, '3', 1)
  selectOther(6, '2', 2)
  assert.deepEqual(other.view(5, 2).events.find(({ data }) =>
    data.type === 'rule.effect' && data.kind === 'player-died')?.data,
  { type: 'rule.effect', kind: 'player-died', data: { player: 2, cause: 'day-ability' } })
  selectOther('moderator', 'end', 3)
  const ended = other.view(5, 3).events.some(({ data }) =>
    data.type === 'rule.effect' && data.kind === 'game-over' &&
    typeof data.data === 'object' && data.data !== null && 'winner' in data.data && data.data.winner === 'evil')
  assert(ended)
  console.log('验收通过：7 人发牌与身份隔离、首夜中毒与灶王爷信息、两天投票、续任及双方胜负结算。')
}

async function play(match: RuleMatch<unknown>) {
  const terminal = createInterface({ input: process.stdin, output: process.stdout })
  let request = 0
  console.log('三教九流 7 人试局已开局。此终端由说书人操作，请私下转告身份和夜间信息。')
  console.log('命令：看 主持 ｜ 看 玩家编号 ｜ 选 玩家编号或主持 行动编号 选项编号 ｜ 退出')
  try {
    for await (const line of terminal) {
      const [command, who, windowId, candidateId] = line.trim().split(/\s+/)
      if (command === '退出') break
      const actor = who === '主持' ? 'moderator' : Number(who)
      if (actor !== 'moderator' && !trialSeats.some(seat => seat === actor)) {
        console.log('请输入主持或 1 到 7 的玩家编号')
        continue
      }
      const now = Date.now()
      const view = match.view(actor, now)
      if (command === '看') {
        console.log(JSON.stringify(view, null, 2))
      } else if (command === '选' && windowId && candidateId) {
        const receipt = match.dispatch(actor, { requestId: `local-${++request}`, epoch: view.epoch,
          action: { type: 'rule.choose', windowId, candidateId } }, now)
        console.log(receipt.ok ? '操作已结算' : `操作未接受 ${receipt.code}`)
      } else {
        console.log('请输入“看”或“选”')
      }
    }
  } finally {
    terminal.close()
  }
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { verify: { type: 'boolean' }, help: { type: 'boolean' } },
  })
  const [path] = positionals
  if (values.help || !path || positionals.length !== 1) {
    console.log('用法：pnpm script:play-sanjiaojiuliu <三教九流V4.5.json> [--verify]')
    process.exitCode = values.help ? 0 : 2
    return
  }
  const imported = parseScriptJson(await readFile(path, 'utf8'))
  if (!imported.ok) throw new Error(JSON.stringify(imported.issues))
  const script = selectTrialRoles(imported.document)
  const module = createSanjiaojiuliuModule(values.verify ? trialRoles : shuffledRoles())
  function start(now: number) {
    const result = RuleMatch.start({ script, seats: trialSeats, binding: module.binding, module }, now)
    if (!result.ok) throw new Error(JSON.stringify(result.coverage.issues))
    return result.match
  }
  if (values.verify) {
    const full = RuleMatch.start({ script: imported.document, seats: trialSeats, binding: module.binding, module }, 0)
    assert(!full.ok)
    assert.equal(full.coverage.issues.filter(issue => issue.code === 'ROLE_UNBOUND').length,
      imported.document.roles.length - script.roles.length)
    verifyTrial(start(0), () => start(0))
  } else {
    await play(start(Date.now()))
  }
}

try {
  await main()
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
}
