import { readFile, writeFile } from 'node:fs/promises'
import { basename, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import type { RuleViewer } from '../../packages/contracts/src/rules.ts'
import { createMechanismModule } from '../../packages/engine/src/mechanism-rules.ts'
import { rulesForScript, readRoleLibrary, libraryVersion } from '../../packages/engine/src/role-library.ts'
import type { RoleLibrary } from '../../packages/engine/src/role-library.ts'
import { randomLineup, seededRandom } from '../../packages/engine/src/random-lineup.ts'
import { RuleMatch } from '../../packages/engine/src/rule-match.ts'
import { parseScriptJson } from '../../packages/script-format/src/index.ts'
import type { ScriptDocument } from '../../packages/script-format/src/index.ts'

export function simulateLibrary(library: RoleLibrary, script: ScriptDocument, count: number, seed: number, maxDays: number,
  coveredOnly = false, adjudicationFixture = false) {
  const random = seededRandom(seed)
  const rules = rulesForScript(library, script)
  const eligible = coveredOnly ? new Set(rules.roles.filter(role => !role.gaps.length).map(role => role.id)) : undefined
  const lineup = randomLineup(script, count, random, eligible)
  const gaps = lineup.deal.flatMap(id => {
    const role = rules.roles.find(role => role.id === id)!
    return role.adjudication ? [] : role.gaps.map(message => ({ roleId: id, message }))
  })
  const base = { players: count, seed, counts: lineup.counts, godfatherDelta: lineup.godfatherDelta,
    selection: coveredOnly ? 'covered-only' : 'full-script' }
  if (gaps.length) return { ...base, status: 'blocked' as const, gaps }
  const module = createMechanismModule(rules, lineup.deal)
  const seats = lineup.deal.map((_, index) => index + 1)
  const result = RuleMatch.start({ script, seats, binding: module.binding, module }, 0)
  if (!result.ok) return { ...base, status: 'blocked' as const, gaps: result.coverage.issues }
  const match = result.match
  let now = 0
  const kinds: Record<string, number> = {}
  let cursor = 0
  let days = 0
  let completedDays = 0
  let winner: unknown = null
  let adjudications = 0
  const inspect = () => {
    const view = match.view('moderator', now, cursor)
    for (const event of view.events) {
      cursor = event.cursor
      if (event.data.type !== 'rule.effect') continue
      kinds[event.data.kind] = (kinds[event.data.kind] ?? 0) + 1
      if (event.data.kind === 'game-over') winner = event.data.data
      if (event.data.kind === 'phase' && typeof event.data.data === 'object' && event.data.data !== null &&
          !Array.isArray(event.data.data)) {
        const phase = (event.data.data as { phase?: unknown }).phase
        if (phase === 'day') days++
        if (phase === 'night' && days > 0) completedDays = days
      }
    }
  }
  for (let choice = 0; choice < 5000; choice++) {
    inspect()
    let owner: RuleViewer | null = null
    let window: ReturnType<typeof match.view>['windows'][number] | undefined
    for (const actor of ['moderator', ...seats] as RuleViewer[]) {
      const view = match.view(actor, now)
      if (actor !== 'moderator' && view.events.some(event => event.data.type === 'rule.effect' &&
          event.data.kind === 'identity' && typeof event.data.data === 'object' && event.data.data !== null &&
          !Array.isArray(event.data.data) && (event.data.data as { player?: unknown }).player !== actor)) {
        throw new Error('玩家视图泄露其他席位身份')
      }
      if (!window && view.windows[0]) { owner = actor; window = view.windows[0] }
    }
    if (winner || completedDays >= maxDays) return { ...base, status: 'passed' as const,
      ended: Boolean(winner), days, completedDays, choices: choice, winner, events: kinds, adjudications,
      control: adjudicationFixture ? 'no-op-adjudication-fixture' : 'random-candidates' }
    if (!window || owner === null) throw new Error('没有行动窗口且没有正常结束')
    if (window.adjudication) {
      if (!adjudicationFixture) return { ...base, status: 'awaiting-adjudication' as const,
        roleId: window.adjudication.roleId, hook: window.adjudication.hook, days, completedDays,
        note: '完整角色池已开局，需说书人通过工具结算；不能用随机空裁定替代技能验收。' }
      const role = rules.roles.find(role => role.id === window!.adjudication!.roleId)!
      const view = match.view('moderator', now)
      const receipt = match.dispatch('moderator', { requestId: `simulation-${choice}`, epoch: view.epoch,
        action: { type: 'rule.adjudicate', windowId: window.id, ruling: { mode: 'normal',
          reason: '仅验证裁定暂停、提交与继续的流程替身，不代表此角色无效果或规则正确。', sources: [role.sources[0]!], tools: [] } } }, ++now)
      if (!receipt.ok) throw new Error(`裁定替身提交失败：${receipt.code}`)
      adjudications++
      continue
    }
    const candidates = window.candidates
    let candidate = candidates[Math.floor(random() * candidates.length)]!
    if (candidates.some(item => item.id === '结束白天')) {
      const skill = candidates.find(item => item.id === '玩家发动技能')
      if (skill && random() < 0.35) candidate = skill
      else if (random() < 0.3) candidate = candidates.find(item => item.id === '结束白天')!
    }
    const view = match.view(owner, now)
    const receipt = match.dispatch(owner, { requestId: `simulation-${choice}`, epoch: view.epoch,
      action: { type: 'rule.choose', windowId: window.id, candidateId: candidate.id } }, ++now)
    if (!receipt.ok) throw new Error(`合法候选提交失败：${receipt.code}`)
  }
  throw new Error('模拟超过 5000 次行动，可能无法推进')
}

async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: {
    library: { type: 'string', default: './data/rule/roles.json' }, out: { type: 'string' },
    'adjudication-fixture': { type: 'boolean' },
    'covered-only': { type: 'boolean' }, seeds: { type: 'string', default: '3' }, days: { type: 'string', default: '3' }, help: { type: 'boolean' },
  } })
  if (values.help) { console.log('用法：pnpm rules:simulate <剧本.json>… [--library <规则库.json>] [--seeds 3] [--days 3] [--covered-only] [--adjudication-fixture] [--out <报告.json>]'); return }
  const seeds = Number(values.seeds), maxDays = Number(values.days)
  if (![seeds, maxDays].every(value => Number.isInteger(value) && value > 0)) throw new Error('模拟次数与天数应为正整数')
  const library = readRoleLibrary(JSON.parse(await readFile(values.library!, 'utf8')))
  const files = positionals.length ? positionals : ['#暗流涌动.json', '#黯月初升.json', '#梦殒春宵.json'].map(file => `./data/script/${file}`)
  const cases: object[] = []
  let failed = 0, blocked = 0, passed = 0, awaitingAdjudication = 0
  for (const file of files) {
    const parsed = parseScriptJson(await readFile(file, 'utf8'))
    if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues))
    for (let count = 10; count <= 15; count++) for (let seed = 1; seed <= seeds; seed++) {
      let report: { status: string; [key: string]: unknown }
      try { report = simulateLibrary(library, parsed.document, count, seed, maxDays, values['covered-only'], values['adjudication-fixture']) }
      catch (error) { report = { players: count, seed, status: 'failed', error: error instanceof Error ? error.message : String(error) } }
      if (report.status === 'failed') failed++
      else if (report.status === 'blocked') blocked++
      else if (report.status === 'awaiting-adjudication') awaitingAdjudication++
      else passed++
      const item = { script: basename(file), ...report }
      cases.push(item)
      console.log(JSON.stringify(item))
    }
  }
  const report = { libraryVersion: libraryVersion(library), maxDays, passed, blocked, failed, awaitingAdjudication, cases,
    control: values['adjudication-fixture'] ? 'no-op-adjudication-fixture' : 'random-candidates',
    humanPlay: '未验证', realModelPlayers: '未验证', selection: values['covered-only'] ? 'covered-only' : 'full-script',
    generation: '角色规则来源见规则库 inputs；模拟使用固定种子选择，不是 AI 玩家体验验证' }
  if (values.out) await writeFile(values.out, JSON.stringify(report, null, 2) + '\n')
  console.log(JSON.stringify({ passed, blocked, failed, awaitingAdjudication, output: values.out }))
  if (failed || blocked) process.exitCode = 1
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { await main() }
  catch (error) { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1 }
}
