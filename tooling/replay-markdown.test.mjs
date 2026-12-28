import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, readFileSync, statSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { test } from 'node:test'

const script = new URL('./replay-markdown.mjs', import.meta.url).pathname

function jsonl(records) {
  return records.map(record => JSON.stringify(record)).join('\n') + '\n'
}

test('回放导出：去重公开广播、保留私聊上下文、不输出隐藏推理，且时间线不重叠', () => {
  const dir = mkdtempSync(join(tmpdir(), 'botc-replay-'))
  try {
    const base = 1798446000000
    const viewer = (extra = {}) => ({
      startedAt: base,
      receivedAt: base,
      counts: {},
      newEvents: [],
      snapshot: { roomId: 'TEST01', title: '测试桌', members: [{ seat: 1, name: '一人' }, { seat: 2, name: '二人' }] },
      ...extra,
    })
    const publicChat = { channel: 'table-message', index: 0, cursor: null, data: { kind: 'chat.public', from: 1, at: base + 1000, text: '公开正文' } }
    const hostSpeech = { channel: 'host-speech', index: 0, cursor: null, data: { kind: 'host.speech', at: base + 5000, text: '主持正文' } }
    const duplicateChat = { channel: 'table', index: 0, cursor: null, data: { kind: 'chat.public', from: 1, at: base + 1000, text: '公开正文' } }
    const privateRule = {
      channel: 'rule', index: 0, cursor: 1,
      data: {
        type: 'rule.effect', kind: 'adjudication-applied',
        data: {
          windowId: 'w1', sourceSeat: 1, hook: 'firstNight', reason: '测试裁定',
          tools: [{ op: 'message', audience: [2], text: '只给2号的私密技能消息' }],
        },
      },
    }
    const poll = {
      type: 'view-snapshot', poll: 1, capturedAt: base, stage: 'running',
      viewers: {
        publicHost: viewer({ newEvents: [publicChat, hostSpeech] }),
        moderator: viewer({ newEvents: [publicChat, privateRule] }),
        seat1: viewer({ newEvents: [duplicateChat] }),
        seat2: viewer({ newEvents: [duplicateChat] }),
      },
    }
    const event = (name, at, actor, details = {}, content = null, decisionId = undefined) => ({
      schema: 'botc-sav-qa/1', type: 'developer-event', actor, capturedAt: at,
      event: { event: name, at: new Date(at).toISOString(), actor, windowId: 'w1', ...(decisionId ? { decisionId } : {}), details, content },
    })
    const prompt = '策略提示原文不应该出现在报告里\n' + JSON.stringify({
      messages: [{ role: 'developer', content: 'DEVELOPER_SECRET' }, { role: 'system', content: 'SYSTEM_SECRET' }, { role: 'assistant', reasoning: 'HIDDEN_REASONING', content: '已捕获的回答' }],
      evidence: [{ ref: 'TEST01:1:chat:1', source: { kind: 'player', seat: 1 }, audience: 'seat', text: '已送达证据', status: 'recorded' }],
      publicDialogue: ['chat.public 1:公开正文'],
      extra: { authorization: 'Bearer SECRET_TOKEN', nested: { reasoning: 'HIDDEN_NESTED_REASONING', safe: '安全字段' } },
      clockmaker: { distance: 7 },
    })
    const dev = [
      event('decision_started', base + 1000, 1, { kind: 'conversation' }, null, 'd1'),
      event('model_started', base + 1100, 1, { modelRequest: 'req:1', turn: 1, step: 1 }),
      event('session_input', base + 1200, 1, { sessionId: 's1', model: 'fixture' }, { kind: 'input', text: prompt }),
      event('model_tool', base + 2000, 1, { modelRequest: 'req:1', turn: 1, step: 1, tool: 'botc_chat' }, { kind: 'arguments', text: JSON.stringify({ text: '公开正文', choice: 'chat.public' }) }),
      event('tool_result', base + 2100, 1, { modelRequest: 'req:1', turn: 1, step: 1, tool: 'botc_chat', toolError: false }, { kind: 'result', text: 'TOOL_OUTPUT_BODY' }),
      event('model_ended', base + 2200, 1, { modelRequest: 'req:1', turn: 1, step: 1, elapsedMs: 1100, outcome: 'committed', finish: 'tool-calls', toolCalls: 1 }),
      event('engine_submit', base + 2300, 1, { action: 'chat.public' }),
      event('engine_receipt', base + 2400, 1, { ok: true, replayed: false }),
      event('decision_ended', base + 2500, 1, { aborted: true, attemptedSubmission: true }, null, 'd1'),
    ]
    writeFileSync(join(dir, 'views-and-events.jsonl'), jsonl([poll]))
    writeFileSync(join(dir, 'developer-events.jsonl'), jsonl(dev))
    writeFileSync(join(dir, 'summary.json'), JSON.stringify({ stopReason: 'timeout', elapsedSeconds: 1, gameOver: null, assessment: { status: 'no-natural-game-over', viewers: {} } }))
    const result = spawnSync(process.execPath, [script, dir], { encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr)
    const outPath = join(dir, 'replay.md')
    const md = readFileSync(outPath, 'utf8')
    assert.equal(statSync(outPath).mode & 0o777, 0o600)
    assert.equal((md.match(/^\| \d+ \| .*玩家公聊.*公开正文/mg) ?? []).length, 1, '公聊应按正文去重')
    assert.match(md, /主持正文/)
    assert.match(md, /只给2号的私密技能消息/)
    assert.match(md, /已送达证据/)
    assert.match(md, /已捕获的回答/)
    assert.doesNotMatch(md, /TOOL_OUTPUT_BODY/)
    assert.match(md, /工具输出未展开/)
    assert.match(md, /elapsedMs.*1100 ms|1100 ms（1\.10s）/)
    assert.doesNotMatch(md, /DEVELOPER_SECRET|SYSTEM_SECRET|HIDDEN_REASONING|HIDDEN_NESTED_REASONING|SECRET_TOKEN|策略提示原文不应该出现在报告里/)
    assert.doesNotMatch(md, /None|undefined/)
    assert.match(md, /首日耗时概览/)
    assert.match(md, /按视角导航/)
    assert.match(md, /#view-seat-1/)
    assert.match(md, /#private-captured/)
    assert.doesNotMatch(md.split('## 实际公开广播')[0], /测试裁定|只给2号的私密技能消息/)
    // 自动时间线相邻段首尾相接，不允许重叠。
    const segments = [...md.matchAll(/^\| [^|]+（([0-9]+\.[0-9]+)s） \| (?:[^|]+（([0-9]+\.[0-9]+)s）|—) \|/mg)]
      .map(m => ({ start: Number(m[1]), end: m[2] === undefined ? null : Number(m[2]) }))
    for (let i = 0; i < segments.length - 1; i++) {
      assert.ok(segments[i].end !== null)
      assert.ok(segments[i].end <=  segments[i + 1].start + 1e-9, JSON.stringify(segments.slice(i, i + 2)))
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('完整 session_input JSON 的末尾 evidence 不丢失，截断输入只保留完整前导键且不输出敏感结构键', () => {
  const dir = mkdtempSync(join(tmpdir(), 'botc-replay-parse-'))
  try {
    const base = 1798446000000
    const fullContext = '策略提示\n' + JSON.stringify({
      book: { scriptName: '测试' },
      publicDialogue: ['chat.public 1:公开'],
      evidence: [{ ref: 'TEST01:1:chat:1', source: { kind: 'player', seat: 1 }, audience: 'seat', text: '末尾证据' }],
    })
    const truncatedContext = '策略提示\n' + JSON.stringify({
      book: { scriptName: '测试' },
      evidence: [{ ref: 'TEST01:2:chat:1', text: '截断前证据' }],
      receipt: 'x'.repeat(12000),
      messages: [{ role: 'assistant', content: '截断后的不应出现', reasoning: 'HIDDEN_TRUNC_REASON' }],
    }).slice(0, 12000)
    const event = (name, at, actor, details = {}, content = null) => ({ type: 'developer-event', actor, capturedAt: at, event: { event: name, at: new Date(at).toISOString(), actor, windowId: 'w1', details, content } })
    const dev = [
      event('session_input', base + 100, 1, { sessionId: 's1' }, { kind: 'input', text: fullContext }),
      event('session_input', base + 200, 2, { sessionId: 's2' }, { kind: 'input', text: truncatedContext }),
    ]
    const poll = { poll: 1, capturedAt: base, viewers: { publicHost: { startedAt: base, receivedAt: base, snapshot: { roomId: 'TEST01', title: '测试', members: [{ seat: 1, name: '一人' }, { seat: 2, name: '二人' }] }, newEvents: [] } } }
    writeFileSync(join(dir, 'views-and-events.jsonl'), jsonl([poll]))
    writeFileSync(join(dir, 'developer-events.jsonl'), jsonl(dev))
    const result = spawnSync(process.execPath, [script, dir], { encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr)
    const md = readFileSync(join(dir, 'replay.md'), 'utf8')
    assert.match(md, /末尾证据/)
    assert.match(md, /截断前证据/)
    assert.doesNotMatch(md, /截断后的不应出现|HIDDEN_TRUNC_REASON|authorization|api[_-]?key/i)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('备注不经由未审原样展开，私密理由和技能问答不进入全局线', () => {
  const dir = mkdtempSync(join(tmpdir(), 'botc-replay-notes-'))
  try {
    const base = 1798446000000
    const privateRule = {
      channel: 'rule', index: 0, cursor: 1,
      data: { type: 'rule.effect', kind: 'adjudication-applied', data: { windowId: 'w1', sourceSeat: 1, hook: 'firstNight', reason: 'PRIVATE_JUDGE_REASON', tools: [{ op: 'message', audience: [2], text: 'PRIVATE_SKILL_MESSAGE' }] } },
    }
    const poll = { poll: 1, capturedAt: base, viewers: {
      publicHost: { startedAt: base, receivedAt: base, snapshot: { roomId: 'TEST02', title: '测试', members: [] }, newEvents: [] },
      moderator: { startedAt: base, receivedAt: base, snapshot: { roomId: 'TEST02', title: '测试' }, newEvents: [privateRule] },
    } }
    writeFileSync(join(dir, 'views-and-events.jsonl'), jsonl([poll]))
    writeFileSync(join(dir, 'developer-events.jsonl'), '')
    const notesPath = join(dir, 'notes.md')
    writeFileSync(notesPath, '### 人工核对\n\n| 起点 | 阶段 |\n| ---: | --- |\n| 0 | 开始 |\n\nPRIVATE_UNSAFE_LINE 忽略\n```secret\nAuthorization: Bearer TOPSECRET\n```\n')
    const result = spawnSync(process.execPath, [script, dir, '--notes', notesPath], { encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr)
    const md = readFileSync(join(dir, 'replay.md'), 'utf8')
    const timelinePart = md.split('## 已捕获的私聊/裁定消息与私密材料')[0]
    assert.doesNotMatch(timelinePart, /PRIVATE_JUDGE_REASON|PRIVATE_SKILL_MESSAGE/)
    assert.match(md, /PRIVATE_JUDGE_REASON/)
    assert.match(md, /人工核对/)
    assert.doesNotMatch(md, /PRIVATE_UNSAFE_LINE|TOPSECRET|Authorization: Bearer/)
    assert.match(md, /仅私密裁定者/ )
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('自由文本内嵌带引号 JSON 与多项 Cookie 头会被去掉，规则化事件仍保留公开可见内容', () => {
  const dir = mkdtempSync(join(tmpdir(), 'botc-replay-redact-'))
  try {
    const base = 1798446000000
    const fullContext = '策略提示\n' + JSON.stringify({
      evidence: [{
        ref: 'TEST03:1:chat:1', source: { kind: 'player', seat: 1 }, audience: 'public',
        text: JSON.stringify({ api_key: 'SYNTH_API_KEY_123', reasoning_content: 'SYNTH_REASONING_CONTENT', message: '可以保留的正文' }) + '\nCookie: a=1; b=2; c=3',
      }],
      messages: [{ role: 'assistant', content: '普通回答\n' + JSON.stringify({ api_key: 'SYNTH_NESTED_KEY', reasoning_content: 'SYNTH_NESTED_REASONING' }) }],
    })
    const event = (name, at, actor, details = {}, content = null) => ({ type: 'developer-event', actor, capturedAt: at, event: { event: name, at: new Date(at).toISOString(), actor, windowId: 'w1', details, content } })
    const dev = [event('session_input', base + 100, 1, { sessionId: 's1' }, { kind: 'input', text: fullContext })]
    const poll = { poll: 1, capturedAt: base, viewers: { publicHost: { startedAt: base, receivedAt: base, snapshot: { roomId: 'TEST03', title: '测试', members: [] }, newEvents: [] } } }
    writeFileSync(join(dir, 'views-and-events.jsonl'), jsonl([poll]))
    writeFileSync(join(dir, 'developer-events.jsonl'), jsonl(dev))
    const notesPath = join(dir, 'notes.md')
    writeFileSync(notesPath, '### 人工核对\n\n| 起点 | 阶段 |\n| ---: | --- |\n| 0 | 开始 |\nCookie: a=1; b=2; c=3\nSet-Cookie: sid=COOKIE_SID\n')
    const result = spawnSync(process.execPath, [script, dir, '--notes', notesPath], { encoding: 'utf8' })
    assert.equal(result.status, 0, result.stderr)
    const md = readFileSync(join(dir, 'replay.md'), 'utf8')
    assert.match(md, /可以保留的正文/)
    assert.match(md, /普通回答/)
    assert.doesNotMatch(md, /SYNTH_API_KEY_123|SYNTH_REASONING_CONTENT|SYNTH_NESTED_KEY|SYNTH_NESTED_REASONING|COOKIE_SID|a=1; b=2; c=3/)
    assert.match(md, /人工核对/)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
