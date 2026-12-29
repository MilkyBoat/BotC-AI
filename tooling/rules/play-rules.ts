import assert from 'node:assert/strict'
import { randomInt } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { createInterface } from 'node:readline'
import { parseArgs } from 'node:util'
import type { RuleRuling, RuleViewer } from '../../packages/contracts/src/rules.ts'
import { createMechanismModule, readMechanismRules, scriptForRoles } from '../../packages/engine/src/mechanism-rules.ts'
import { readRoleLibrary, rulesForScript } from '../../packages/engine/src/role-library.ts'
import { assertLineup, randomLineup, seededRandom } from '../../packages/engine/src/random-lineup.ts'
import { RuleMatch } from '../../packages/engine/src/rule-match.ts'
import { parseScriptJson } from '../../packages/script-format/src/index.ts'

type ReplayStep = { actor: RuleViewer } & (
  { choose: string } |
  { ruling: RuleRuling } |
  { intervene: number; reason: string } |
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
    } else if ('ruling' in step || 'intervene' in step) {
      const window = view.windows[0]
      assert(window, `${label}缺少窗口`)
      const action = 'ruling' in step ? { type: 'rule.adjudicate', windowId: window.id, ruling: step.ruling }
        : { type: 'rule.intervene', windowId: window.id, sourceSeat: step.intervene, reason: step.reason }
      assert(match.dispatch(step.actor, { requestId: `replay-${++sequence}`, epoch: view.epoch, action }, sequence).ok, `${label}裁定被拒绝`)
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
  console.log('看 主持 ｜ 看 玩家编号 ｜ 选 玩家编号或主持 窗口编号 选项编号 ｜ 裁定 窗口编号 JSON ｜ 介入 窗口编号 来源席位 依据 ｜ 退出')
  try {
    for await (const line of terminal) {
      const [verb, player, windowId, ...terms] = line.trim().split(/\s+/)
      if (verb === '退出') break
      if (verb === '裁定' || verb === '介入') {
        const view = match.view('moderator', Date.now())
        try {
          const action = verb === '裁定'
            ? { type: 'rule.adjudicate', windowId: player, ruling: JSON.parse([windowId, ...terms].join(' ')) }
            : { type: 'rule.intervene', windowId: player, sourceSeat: Number(windowId), reason: terms.join(' ') }
          const receipt = match.dispatch('moderator', { requestId: `local-${++requests}`, epoch: view.epoch, action }, Date.now())
          console.log(receipt.ok ? '裁定已结算' : `裁定未接受 ${receipt.code}`)
        } catch (error) {
          if (!(error instanceof SyntaxError)) throw error
          console.log('裁定需要完整 JSON')
        }
        continue
      }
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
    options: { rules: { type: 'string' }, replay: { type: 'string' }, players: { type: 'string' },
      journal: { type: 'string' }, actions: { type: 'string' }, snapshot: { type: 'string' },
      seed: { type: 'string', default: '1' }, help: { type: 'boolean' } },
  })
  const [path] = positionals
  if (values.help || !path || positionals.length !== 1 || !values.rules) {
    console.log('用法：pnpm script:play <剧本.json> --rules <可执行规则或统一规则库.json> [--players 10 --seed 1] [--replay <回放.json>] [--journal <秘密记录.json> --actions <追加动作.json> --snapshot <主持视图.json>]')
    process.exitCode = values.help ? 0 : 2
    return
  }
  const parsed = parseScriptJson(await readFile(path, 'utf8'))
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues))
  const input = JSON.parse(await readFile(values.rules, 'utf8'))
  if (input?.format === 'role-library-build-input/1') throw new Error('构建输入不是运行规则库：请使用 role-library/1 主库')
  const isLibrary = input.format === 'role-library/1'
  const rules = isLibrary ? rulesForScript(readRoleLibrary(input), parsed.document) : readMechanismRules(input)
  const ids = rules.roles.map(role => role.id)
  const script = isLibrary ? parsed.document : scriptForRoles(parsed.document, ids)
  const replay = values.replay ? JSON.parse(await readFile(values.replay, 'utf8')) as {
    deal: string[]
    godfatherDelta?: number
    cases: { name: string; steps: ReplayStep[] }[]
  } : null
  if (isLibrary && !replay && !values.players && !values.journal) throw new Error('使用统一规则库开局需 --players 指定人数')
  const journal = values.journal ? await readFile(values.journal, 'utf8').then(text => JSON.parse(text) as {
    deal: string[]; godfatherDelta: number; binding: { moduleId: string; version: string }; steps: ReplayStep[]
  }).catch(error => { if (error.code === 'ENOENT') return null; throw error }) : null
  const count = Number(values.players)
  const seed = Number(values.seed)
  if (!Number.isInteger(seed)) throw new Error('--seed 应为整数')
  const drawn = isLibrary && !replay && !journal ? randomLineup(script, count, seededRandom(seed)) : null
  const deal = journal?.deal ?? replay?.deal ?? drawn?.deal ?? shuffle(ids)
  if (isLibrary && (replay || journal)) assertLineup(script, deal, journal?.godfatherDelta ?? replay?.godfatherDelta ?? 0)
  const seats = deal.map((_, index) => index + 1)
  const module = createMechanismModule(rules, deal)
  if (journal?.binding && JSON.stringify(journal.binding) !== JSON.stringify(module.binding)) throw new Error('规则版本已变化，不能沿用旧对局记录')
  function start(now: number) {
    const result = RuleMatch.start({ script, seats, binding: module.binding, module }, now)
    if (!result.ok) throw new Error(JSON.stringify(result.coverage.issues))
    return result.match
  }
  if (values.journal) {
    const steps = [...(journal?.steps ?? []), ...(values.actions ? JSON.parse(await readFile(values.actions, 'utf8')) as ReplayStep[] : [])]
    const match = start(0)
    const checked = runReplay(match, steps)
    await writeFile(values.journal, JSON.stringify({ deal, binding: module.binding, godfatherDelta: journal?.godfatherDelta ?? drawn?.godfatherDelta ?? 0, steps }, null, 2) + '\n', { mode: 0o600 })
    const view = match.view('moderator', checked.accepted)
    const views = [view, ...seats.map(seat => match.view(seat, checked.accepted))]
    if (values.snapshot) await writeFile(values.snapshot, JSON.stringify({ ...view,
      playerWindows: views.slice(1).flatMap(player => player.windows) }, null, 2) + '\n', { mode: 0o600 })
    console.log(JSON.stringify({ journal: values.journal, snapshot: values.snapshot, accepted: checked.accepted,
      windows: views.flatMap(view => view.windows).map(window => ({ id: window.id, actor: window.actor, hook: window.adjudication?.hook })) }))
  } else if (replay) {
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
