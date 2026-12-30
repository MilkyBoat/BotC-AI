import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, readFileSync, statSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { test } from 'node:test'

const script = fileURLToPath(new URL('./replay-markdown.mjs', import.meta.url))
const base = Date.UTC(2026, 11, 28, 8, 20)
const windowId = '1c106302-6784-40cf-ace0-7db4cb02a044'
const roleNames = { '3_72': '钟表匠', '3_61': '杂耍艺人', '3_48': '涡流' }
const members = [{ seat: 1, name: '甲' }, { seat: 2, name: '乙' }]
const players = [{ seat: 1, roleId: '3_72', alignment: 'good', alive: true }, { seat: 2, roleId: '3_61', alignment: 'good', alive: true }]
const table = (kind, ms, data) => ({ channel: 'table', data: { kind, at: base + ms, ...data } })
const rule = (kind, data) => ({ channel: 'rule', data: { type: 'rule.effect', kind, data } })
const choice = (ms, w, candidateId) => ({ channel: 'rule', data: { type: 'rule.choice', window: w, candidateId, at: base + ms } })
const event = (name, ms, actor, details, content, id = windowId) => ({ actor, event: {
  event: name, at: new Date(base + ms).toISOString(), windowId: id, decisionId: `${actor}:${id}`, details, content,
} })
const frame = (ms, byViewer = {}, book) => ({ poll: ms + 1, capturedAt: base + ms, viewers: Object.fromEntries(
  Object.entries(byViewer).map(([viewer, newEvents]) => [viewer, { receivedAt: base + ms, newEvents, snapshot:
    viewer === 'moderator' ? { grimoire: book && { players: book } } : { title: '梦殒春宵', members, roleNames } }]),
) })

function render({ frames = [], dev = [], notes, summary, usage, monitorOnly = false }) {
  const dir = mkdtempSync(join(tmpdir(), 'botc-replay-'))
  try {
    for (const [name, rows] of monitorOnly ? [] : [['views-and-events.jsonl', frames], ['developer-events.jsonl', dev]]) {
      writeFileSync(join(dir, name), rows.map(record => JSON.stringify(record)).join('\n'))
    }
    if (summary) writeFileSync(join(dir, 'summary.json'), JSON.stringify(summary))
    if (usage) writeFileSync(join(dir, 'model-usage.jsonl'), usage.map(record => JSON.stringify(record)).join('\n'))
    const notesArgs = notes ? ['--notes', join(dir, 'notes.md')] : []
    if (notes) writeFileSync(notesArgs[1], notes)
    const result = spawnSync(process.execPath, [script, dir, ...notesArgs], { encoding: 'utf8', env: { ...process.env, TZ: 'Asia/Shanghai' } })
    assert.equal(result.status, 0, result.stderr)
    const out = join(dir, 'replay.md')
    assert.equal(statSync(out).mode & 0o777, 0o600)
    return readFileSync(out, 'utf8')
  } finally { rmSync(dir, { recursive: true, force: true }) }
}

test('把魔典放在开头，公私聊、裁定、技能消息与胜负按同一顺序列出', () => {
  const night = rule('phase', { phase: 'night', day: 1 })
  const day = rule('phase', { phase: 'day', day: 1 })
  const hello = table('chat.public', 9000, { from: 1, text: '公布线索' })
  const whisper = table('chat.private', 11000, { from: 2, to: 1, text: '私下交换' })
  const host = table('host.speech', 13000, { text: '投票即将开始' })
  const outcome = rule('adjudication-applied', { windowId, sourceSeat: 2, roleId: '3_61', hook: 'day', reason: '不需要输出的裁定说明', tools: [
    { op: 'message', audience: [2], text: '技能结果，只有乙知道' },
  ] })
  const changed = players.map(p => p.seat === 2 ? { ...p, roleId: '3_48', alignment: 'evil', alive: false } : p)
  const md = render({ frames: [
    frame(0, { publicHost: [], moderator: [] }, players),
    frame(1000, { publicHost: [night] }),
    frame(5000, { publicHost: [day] }),
    frame(10000, { publicHost: [hello], seat1: [hello] }),
    frame(12000, { seat1: [whisper], seat2: [whisper] }),
    frame(14500, { publicHost: [host], seat1: [host], moderator: [outcome], seat2: [rule('adjudicated-message', { text: '技能结果，只有乙知道' })] }),
    frame(20000, { publicHost: [rule('phase', { phase: 'night', day: 2 })], moderator: [] }, changed),
    frame(31000, { publicHost: [rule('phase', { phase: 'day', day: 2 })] }),
    frame(36000, { publicHost: [rule('game-over', { winner: 'good' })] }),
  ], dev: [event('decision_started', 12000, 'moderator', { kind: 'adjudication' }), event('engine_receipt', 14000, 'moderator', { ok: true })] })
  assert.match(md, /2026 年 12 月 28 日 16:20:00.*北京时间/)
  assert.match(md, /\| 1 号 \| 甲 \| 钟表匠 \| 善良 \| 存活 \|/)
  assert.match(md, /\| 2 号 \| 乙 \| 杂耍艺人 \| 善良 \| 已死亡；现为涡流；邪恶 \|/)
  assert.ok(md.indexOf('## 魔典') < md.indexOf('## 全局时间线'))
  const timeline = md.split('## 各席与说书人用时')[0]
  for (const clue of ['公布线索', '私下交换', '投票即将开始', '技能结果，只有乙知道']) {
    assert.equal(timeline.split(clue).length, 2, `${clue} 应只展示一次`)
  }
  assert.ok(timeline.indexOf('公布线索') < timeline.indexOf('私下交换') && timeline.indexOf('私下交换') < timeline.indexOf('投票即将开始'))
  assert.match(timeline, /仅收发双方 \| 2 号 私聊 1 号/)
  assert.match(timeline, /仅 2 号 \| 说书人给出技能信息/)
  assert.match(timeline, /处理 2 号（杂耍艺人）的技能.*\| 2 秒 \|/)
  assert.match(timeline, /2 号 真实角色从杂耍艺人变为涡流/)
  assert.match(timeline, /第 2 夜 · 约 11 秒/)
  assert.match(timeline, /第 2 天 · 约 5 秒/)
  assert.match(timeline, /善良阵营获胜/)
  assert.doesNotMatch(md, /首日耗时|锚点|墙钟|1798446000000|adjudication|3_61|不需要输出的裁定说明/)
  assert.ok(!md.includes(windowId))
})

test('第二天同一个席位再次提名不会丢，表述人话并保留提名耗时和投票区别', () => {
  const w = { id: 'ballot-1-intent-2', actor: 2, intent: 'ballot-intent', candidates: [{ id: '赞成', label: '赞成' }] }
  const md = render({ frames: [
    frame(0, { publicHost: [rule('phase', { phase: 'day', day: 1 })] }),
    frame(6000, { publicHost: [rule('nomination-turn', { actor: 1 }), rule('nomination', { actor: 1, target: 2 })] }),
    frame(7000, { seat2: [choice(6900, w, '赞成')], publicHost: [rule('ballot-intent', { seat: 2, target: 1, choice: '赞成' })] }),
    frame(9000, { publicHost: [rule('ballot-opened', { player: 2 }), rule('ballot-confirm', { seat: 2, target: 1, choice: '赞成' })] }),
    frame(12000, { publicHost: [rule('ballot-result', { player: 2, votes: 1, threshold: 1, status: 'highest' })] }),
    frame(15000, { publicHost: [rule('phase', { phase: 'night', day: 2 })] }),
    frame(19000, { publicHost: [rule('phase', { phase: 'day', day: 2 })] }),
    frame(21000, { publicHost: [rule('nomination-turn', { actor: 1 }), rule('nomination', { actor: 1, target: 2 })] }),
  ], dev: [
    event('decision_started', 6000, 2, { kind: 'choice' }, null, w.id),
    event('engine_receipt', 6900, 2, { ok: true }, null, w.id),
  ] })
  assert.equal(md.split('1 号 提名 2 号').length, 3)
  assert.match(md, /提前表示赞成处决 1 号（尚未计票） \| 0.9 秒/)
  assert.match(md, /确认赞成处决 1 号/)
  assert.match(md, /计票约 3 秒；本次提名约 6 秒/)
  assert.match(md, /未见对局结束/)
  assert.match(md, /没有留存说书人的魔典/)
  assert.doesNotMatch(md, /ballot-1-intent-2/)
})

test('只保留实际对话和关键决定；完整与截断输入均不输出机器字段或隐藏内容', () => {
  const context = fields => ({ kind: 'input', text: `不要输出说明原文\n${JSON.stringify(fields)}` })
  const dev = [
    event('decision_started', 0, 1, { kind: 'conversation' }),
    event('session_input', 200, 1, null, context({
      messages: [{ role: 'system', content: 'SYSTEM_SECRET' }, { role: 'assistant', reasoning: 'HIDDEN_REASONING', content: '实际对话' }],
      evidence: [{ ref: 'TECH_REF', text: '证据：{"nested":{"authorization":"TOKEN"},"reasoning_content":"HIDDEN_DATA","message":"已经收到线索"}\nCookie: a=1; b=2' }],
    })),
    event('decision_reason', 300, 1, null, { kind: 'assistant', text: '证据不足，不同意处决。' }),
    event('tool_result', 400, 1, {}, { kind: 'result', text: 'TOOL_OUTPUT_BODY' }),
    event('session_input', 500, 2, null, { kind: 'input', text: '说明\n{"evidence":[{"text":"截断前收到的信息"}],"window": {"secret":"TRUNCATED_FIELD' }),
  ]
  const md = render({ frames: [frame(0, { publicHost: [] })], dev, notes: '- 人工确认记录结束前未有胜负\n```\n- INTERNAL_NOTE\n```' })
  assert.match(md, /证据：已经收到线索/)
  assert.match(md, /实际对话/)
  assert.match(md, /截断前收到的信息/)
  assert.match(md, /人工确认记录结束前未有胜负/)
  assert.doesNotMatch(md.split('## 各席与说书人用时')[0], /证据不足/)
  assert.match(md, /决定说明（未公开）：证据不足/)
  assert.doesNotMatch(md, /```|\{"|SYSTEM_SECRET|HIDDEN_|TECH_REF|TRUNCATED_FIELD|TOOL_OUTPUT_BODY|TOKEN|Cookie|a=1|INTERNAL_NOTE|不要输出说明原文/)
})

test('模型用量按房间和请求去重，统一计入两个主持、压缩与分支，缺失用量不记零', () => {
  const row = (actor, requestId, source, phase, extra = {}) => ({ roomId: '0ABC12', actor, requestId, source, phase, ...extra })
  const counted = row(1, '1', 'decision', 'ended', { usage: { inputTokens: 40, cacheReadTokens: 50, cacheWriteTokens: 10, outputTokens: 5, totalTokens: 105 } })
  const md = render({ summary: { roomId: '0ABC12' }, usage: [
    row(1, '1', 'decision', 'started'), counted, counted,
    row(1, '2', 'compaction', 'ended', { usage: { inputTokens: 10, cacheReadTokens: 10, outputTokens: 2 } }),
    row('moderator', '3', 'branch', 'started'), row('moderator', '3', 'branch', 'ended', { status: 'cancelled' }),
    row('publicHost', '4', 'decision', 'ended', { usage: { inputTokens: 15, outputTokens: 3 } }),
    row('publicHost', '5', 'decision', 'started'),
    row(1, '1', 'decision', 'ended', { roomId: 'AAAAAA', usage: { inputTokens: 1000, outputTokens: 100 } }),
  ], dev: [event('model_usage', 0, 1, { modelRequest: 'legacy', inputTokens: 9999, outputTokens: 1 })] })
  assert.match(md, /\| 1 号 \| 2 \/ 2 \| 120 \| 60 \| 10 \| 7 \| 127 \| 50\.0% \|/)
  assert.match(md, /\| 说书人（私下裁定） \| 0 \/ 1 \| — \|/)
  assert.match(md, /\| 说书人（公开主持） \| 1 \/ 2 \| 15 \| 0 \| 0 \| 3 \| 18 \| 0\.0% \|/)
  assert.match(md, /\| \*\*可核实合计\*\* \| 3 \/ 5 \| 135 \| 60 \| 10 \| 10 \| 145 \| 44\.4% \|/)
  assert.match(md, /有 \*\*2\*\* 笔/)
  assert.match(md, /\| 会话压缩 \| 1 \/ 1 \| 20/)
  assert.match(md, /\| 后台分支 \| 0 \/ 1/)
  assert.doesNotMatch(md, /9,999|1,000/)
})

test('旧归档仍按原有请求汇总，并把公开主持和缺回报标为未采集', () => {
  const md = render({ dev: [
    event('model_started', 0, 1, { modelRequest: 'old1' }),
    event('model_started', 100, 1, { modelRequest: 'old2' }),
    event('model_usage', 200, 1, { modelRequest: 'old1', inputTokens: 150, outputTokens: 10, cacheReadTokens: 50, totalTokens: 210 }),
  ] })
  assert.match(md, /旧版开发者日志/)
  assert.match(md, /\| 1 号 \| 1 \/ 2 \| 200 \| 50 \| 0 \| 10 \| 210 \| 25\.0% \|/)
  assert.match(md, /说书人（公开主持） \| 未采集/)
  assert.match(render({}), /本局未采集到模型用量/)
})


test('默认拒绝覆盖已有回放，并用 0600 创建新文件', () => {
  const dir = mkdtempSync(join(tmpdir(), 'botc-replay-wx-'))
  try {
    writeFileSync(join(dir, 'views-and-events.jsonl'), JSON.stringify(frame(0, { publicHost: [] })) + '\n')
    writeFileSync(join(dir, 'developer-events.jsonl'), '')
    const out = join(dir, 'replay.md')
    writeFileSync(out, '旧回放', { mode: 0o644 })
    const blocked = spawnSync(process.execPath, [script, dir], { encoding: 'utf8' })
    assert.notEqual(blocked.status, 0)
    assert.match(blocked.stderr, /输出文件已存在/)
    assert.equal(readFileSync(out, 'utf8'), '旧回放')
    const fresh = join(dir, 'fresh.md')
    const result = spawnSync(process.execPath, [script, dir, '--out', fresh], { encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr)
    assert.equal(statSync(fresh).mode & 0o777, 0o600)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('逐请求列出产品场景、双首 token 和完整耗时，旧档保留但不套新口径', () => {
  const usage = [
    { roomId: '0ABC12', actor: 1, requestId: 'r1', source: 'decision', phase: 'started', at: new Date(base).toISOString() },
    { roomId: '0ABC12', actor: 1, requestId: 'r1', source: 'decision', phase: 'ended', at: new Date(base + 2000).toISOString(),
      status: 'completed', elapsedMs: 2000, firstOutputMs: 350, usage: { inputTokens: 10, outputTokens: 2 } },
    { roomId: '0ABC12', actor: 'moderator', requestId: 'r2', source: 'branch', phase: 'ended', at: new Date(base + 9000).toISOString(),
      status: 'cancelled', elapsedMs: 900, windowId: windowId },
    { roomId: '0ABC12', actor: 'publicHost', requestId: 'r3', source: 'decision', scene: 'public-host', phase: 'ended',
      at: new Date(base + 12000).toISOString(), status: 'completed', elapsedMs: 1500, firstTokenMs: 0, firstJsonTokenMs: 821,
      textOutputs: ['public-host-speech'], usage: { inputTokens: 10, outputTokens: 2 } },
  ]
  const md = render({ summary: { roomId: '0ABC12' }, usage, dev: [
    event('model_started', 0, 2, { modelRequest: 'old1' }, null, 'old-window'),
    event('model_ended', 1200, 2, { modelRequest: 'old1', elapsedMs: 1200, outcome: 'committed', finish: 'tool-calls' }, null, 'old-window'),
    event('decision_started', 2000, 2, { kind: 'choice' }, null, 'old-window'),
  ] })
  const requests = md.split('## 模型请求耗时')[1].split('## 全局时间线')[0]
  assert.match(requests, /\| 1 号 \| #1 \|.*\| 对局决策与播报 \| — \| 已完成 \| 350 毫秒（旧口径） \| — \| 2\.0 秒 \| 未记录 \|/)
  assert.match(requests, /说书人（私下裁定） \| #1 \|.*后台分支 \| — \| 已取消 \| — \| — \| 900 毫秒 \| 未记录 \|/)
  assert.match(requests, /说书人（公开主持） \| #1 \|.*说书人公开播报 \| 公开播报 \| 已完成 \| 0 毫秒 \| 821 毫秒 \| 1\.5 秒 \| 未记录 \|/)
  assert.doesNotMatch(requests, /r1|r2|r3|0ABC12/)
  assert.match(render({ usage, monitorOnly: true }), /821 毫秒.*1\.5 秒/)
  const noWindowStart = event('model_started', 3000, 2, { modelRequest: 'old2' }, null, 'unused')
  const noWindowEnd = event('model_ended', 3600, 2, { modelRequest: 'old2', elapsedMs: 600, outcome: 'committed', finish: 'incomplete' }, null, 'unused')
  delete noWindowStart.event.windowId
  delete noWindowEnd.event.windowId
  const legacy = render({ dev: [
    event('model_started', 0, 2, { modelRequest: 'old1' }, null, 'actual-window'),
    event('model_ended', 1200, 2, { modelRequest: 'old1', elapsedMs: 1200, outcome: 'committed', finish: 'tool-calls' }, null, 'actual-window'),
    event('decision_started', 1400, 2, { kind: 'choice' }, null, 'actual-window'),
    noWindowStart, noWindowEnd,
  ] })
  const legacyRequests = legacy.split('## 模型请求耗时')[1]
  assert.match(legacyRequests, /\| 2 号 \| #1 \|.*\| 已提交（调用了工具） \| — \| — \| 1\.2 秒 \| 作出技能或规则选择 \|/)
  assert.match(legacyRequests, /\| 2 号 \| #2 \|.*\| 已提交（未生成完整回复） \| — \| — \| 600 毫秒 \| 未记录 \|/)
  assert.doesNotMatch(legacy, /actual-window|unused/)
})
