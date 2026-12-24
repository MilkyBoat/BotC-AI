import assert from 'node:assert/strict'
import { randomInt } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { createInterface } from 'node:readline'
import { parseArgs } from 'node:util'
import type { RuleViewer } from '../../packages/contracts/src/rules.ts'
import { createMechanismModule, readMechanismRules, scriptForRoles } from '../../packages/engine/src/mechanism-rules.ts'
import { RuleMatch } from '../../packages/engine/src/rule-match.ts'
import { parseScriptJson } from '../../packages/script-format/src/index.ts'

type ReplayStep = { actor: RuleViewer } & (
  { choose: string } |
  { expect: { kind: string; data?: unknown } } |
  { absent: string }
)

function shuffle(ids: string[]) {
  const deal = [...ids]
  for (let end = deal.length - 1; end > 0; end--) {
    const index = randomInt(end + 1)
    const last = deal[end]!
    deal[end] = deal[index]!
    deal[index] = last
  }
  return deal
}

function runReplay(match: RuleMatch<unknown>, steps: ReplayStep[]) {
  let sequence = 0
  for (const [index, step] of steps.entries()) {
    const view = match.view(step.actor, sequence)
    const label = `第 ${index + 1} 步，操作者 ${step.actor}`
    if ('choose' in step) {
      const window = view.windows.find(item => item.candidates.some(candidate => candidate.id === step.choose))
      assert(window, `${label}没有选项 ${step.choose}`)
      const receipt = match.dispatch(step.actor, {
        requestId: `replay-${++sequence}`, epoch: view.epoch,
        action: { type: 'rule.choose', windowId: window.id, candidateId: step.choose },
      }, sequence)
      assert(receipt.ok, `${label}被拒绝`)
    } else {
      const kind = 'expect' in step ? step.expect.kind : step.absent
      const event = view.events.findLast(({ data }) => data.type === 'rule.effect' && data.kind === kind)?.data
      if ('absent' in step) assert.equal(event, undefined, `${label}看到了 ${kind}`)
      else {
        assert(event?.type === 'rule.effect', `${label}缺少事件 ${kind}`)
        if (Object.hasOwn(step.expect, 'data')) {
          assert.deepEqual(event.data, step.expect.data, `${label}的 ${kind} 与预期不符`)
        }
      }
    }
  }
  return { checked: steps.length, accepted: sequence }
}

async function play(match: RuleMatch<unknown>, seats: number[]) {
  const terminal = createInterface({ input: process.stdin, output: process.stdout })
  let requests = 0
  console.log(`已开局，${seats.length} 名玩家。说书人可用终端私下转达各玩家的信息。`)
  console.log('看 主持 ｜ 看 玩家编号 ｜ 选 玩家编号或主持 窗口编号 选项编号 ｜ 退出')
  try {
    for await (const line of terminal) {
      const [verb, player, windowId, ...terms] = line.trim().split(/\s+/)
      if (verb === '退出') break
      const actor = player === '主持' ? 'moderator' : Number(player)
      if (actor !== 'moderator' && !seats.includes(actor)) {
        console.log('请输入主持或有效的玩家编号')
        continue
      }
      const now = Date.now()
      const view = match.view(actor, now)
      if (verb === '看') console.log(JSON.stringify(view, null, 2))
      else if (verb === '选' && windowId && terms.length) {
        const receipt = match.dispatch(actor, {
          requestId: `local-${++requests}`, epoch: view.epoch,
          action: { type: 'rule.choose', windowId, candidateId: terms.join(' ') },
        }, now)
        console.log(receipt.ok ? '操作已结算' : `操作未接受 ${receipt.code}`)
      }
    }
  } finally {
    terminal.close()
  }
}

async function main() {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: { rules: { type: 'string' }, replay: { type: 'string' }, help: { type: 'boolean' } },
  })
  const [path] = positionals
  if (values.help || !path || positionals.length !== 1 || !values.rules) {
    console.log('用法：pnpm script:play <剧本.json> --rules <可执行规则.json> [--replay <回放.json>]')
    process.exitCode = values.help ? 0 : 2
    return
  }
  const parsed = parseScriptJson(await readFile(path, 'utf8'))
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues))
  const rules = readMechanismRules(JSON.parse(await readFile(values.rules, 'utf8')))
  const ids = rules.roles.map(role => role.id)
  const script = scriptForRoles(parsed.document, ids)
  const seats = ids.map((_, index) => index + 1)
  const replay = values.replay ? JSON.parse(await readFile(values.replay, 'utf8')) as {
    deal: string[]
    cases: { name: string; steps: ReplayStep[] }[]
  } : null
  const module = createMechanismModule(rules, replay?.deal ?? shuffle(ids))
  function start(now: number) {
    const result = RuleMatch.start({ script, seats, binding: module.binding, module }, now)
    if (!result.ok) throw new Error(JSON.stringify(result.coverage.issues))
    return result.match
  }
  if (replay) {
    for (const scenario of replay.cases) {
      console.log(JSON.stringify({ replay: scenario.name, ...runReplay(start(0), scenario.steps) }))
    }
  } else {
    await play(start(Date.now()), seats)
  }
}

try {
  await main()
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error))
  process.exitCode = 1
}
