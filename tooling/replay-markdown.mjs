#!/usr/bin/env node
import { createReadStream, existsSync, writeFileSync, chmodSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'

const USAGE = `用法: node tooling/replay-markdown.mjs <run-dir> [--out <file.md>] [--notes <file.md>]
也可使用: pnpm replay:md <run-dir>
默认输出到 <run-dir>/replay.md（权限 0600）；手审备注需显式 --notes <file.md> 传入并会做基础脱敏。`

function parseArgs(argv) {
  const options = { runDir: null, out: null, notes: null }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '-h' || arg === '--help') {
      console.log(USAGE)
      process.exit(0)
    } else if (arg === '--out') options.out = argv[++i]
    else if (arg === '--notes') options.notes = argv[++i]
    else if (!arg.startsWith('-') && !options.runDir) options.runDir = arg
    else throw new Error(`未知参数: ${arg}`)
  }
  if (!options.runDir) throw new Error(USAGE)
  options.runDir = resolve(options.runDir)
  options.out = resolve(options.out ?? join(options.runDir, 'replay.md'))
  if (options.notes) options.notes = resolve(options.notes)
  return options
}

async function readJsonLines(path, onRecord) {
  if (!existsSync(path)) return 0
  const rl = createInterface({ input: createReadStream(path, { encoding: 'utf8' }), crlfDelay: Infinity })
  let lineNo = 0
  for await (const line of rl) {
    lineNo++
    if (!line.trim()) continue
    try {
      onRecord(JSON.parse(line), lineNo)
    } catch (error) {
      throw new Error(`${path}:${lineNo} JSON 解析失败: ${error.message}`)
    }
  }
  return lineNo
}

function isoTime(ms) {
  if (ms === null || ms === undefined || !Number.isFinite(Number(ms))) return '—'
  return new Date(Number(ms)).toISOString().replace('T', ' ').replace('.000Z', 'Z')
}

function seconds(ms) {
  if (ms === null || ms === undefined || !Number.isFinite(Number(ms))) return '—'
  const s = Number(ms) / 1000
  return `${s.toFixed(s >= 100 ? 1 : 2)}s`
}

function relative(ms, base) {
  if (!Number.isFinite(ms) || !Number.isFinite(base)) return '—'
  return `${((ms - base) / 1000).toFixed(1)}s`
}

function actorLabel(actor, meta) {
  if (actor === 'moderator') return '说书人'
  if (actor === 'publicHost') return '公开主持'
  if (String(actor).startsWith('seat')) return `座位 ${String(actor).slice(4)}`
  const n = Number(actor)
  if (Number.isInteger(n) && n > 0) {
    const member = meta.members?.find(m => m.seat === n)
    return `${n} 号${member?.name && member.name !== `${n} 号` ? `（${member.name}）` : ''}`
  }
  return String(actor)
}

function redactSensitiveText(text) {
  return String(text ?? '')
    .replace(/Bearer\s+[A-Za-z0-9._~+\/=-]+/gi, 'Bearer [REDACTED]')
    .replace(/(["']?(?:authorization|cookie|set-cookie|api[_-]?key|reasoning_content|access[_-]?token|refresh[_-]?token|secret|password)["']?)\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi, '$1=[REDACTED]')
    .replace(/sk-[A-Za-z0-9_-]{8,}/g, '[REDACTED_KEY]')
}

function maskCookieLines(text) {
  return String(text ?? '').split(/\r?\n/).map(line =>
    /^\s*(cookie|set-cookie)\s*:/i.test(line) ? line.replace(/:.*$/, ': [REDACTED_COOKIE]') : line
  ).join('\n')
}

function redactSensitiveJsonInText(text, depth = 0) {
  const value = String(text ?? '')
  if (depth > 2) return ['{','}'].join('')
  // 扫描自由文本中的平衡 JSON 片段，解析后复用递归结构过滤，避免带引号的 api_key / reasoning_content 漏出。
  let out = ''
  let i = 0
  while (i < value.length) {
    const start = value.indexOf('{', i)
    if (start < 0) { out += value.slice(i); break }
    let level = 0
    let inString = false
    let escape = false
    let end = -1
    for (let j = start; j < value.length; j++) {
      const c = value[j]
      if (inString) {
        if (escape) escape = false
        else if (c === '\\') escape = true
        else if (c === '"') inString = false
        continue
      }
      if (c === '"') { inString = true; continue }
      if (c === '{') level++
      else if (c === '}') {
        level--
        if (level === 0) { end = j; break }
      }
      if (j - start > 50000) break
    }
    if (end < 0) { out += value.slice(i, start + 1); i = start + 1; continue }
    out += value.slice(i, start)
    const candidate = value.slice(start, end + 1)
    let replacement = candidate
    try {
      const parsed = JSON.parse(candidate)
      replacement = JSON.stringify(sanitizeStructured(parsed))
    } catch { /* 不是完整 JSON，按普通文本继续脱敏 */ }
    out += redactSensitiveText(maskCookieLines(replacement))
    i = end + 1
  }
  return redactSensitiveText(maskCookieLines(out))
}

function markdownEscape(text) {
  return redactSensitiveJsonInText(String(text ?? '')).replace(/\r\n/g, '\n').trim()
}

function cell(text, max = 220) {
  let value = markdownEscape(text).replace(/\n+/g, ' ').replace(/\|/g, '\\|')
  if (value.length > max) value = value.slice(0, max - 1) + '…'
  return value || '—'
}

function codeFence(text, lang = 'text') {
  const value = markdownEscape(text)
  const runs = [...value.matchAll(/`+/g)].map(m => m[0].length)
  const fence = '`'.repeat(Math.max(3, ...runs.map(n => n + 1)))
  return `${fence}${lang}\n${value}\n${fence}`
}

function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return '[' + value.map(stableStringify).join(',') + ']'
  return '{' + Object.keys(value).sort().map(k => JSON.stringify(k) + ':' + stableStringify(value[k])).join(',') + '}'
}

function addDedupe(map, key, value, observedAt, observer) {
  const hit = map.get(key)
  if (hit) {
    hit.count++
    hit.firstAt = Math.min(hit.firstAt, observedAt)
    hit.lastAt = Math.max(hit.lastAt, observedAt)
    if (observer) hit.observers.add(observer)
    return hit
  }
  const item = { value, count: 1, firstAt: observedAt, lastAt: observedAt, observers: new Set(observer ? [observer] : []) }
  map.set(key, item)
  return item
}

// 先完整 JSON.parse；仅在 12000 字截断时走保守前缀解析。
// 顶层对象闭合时也要 flush 最后一个键，不能漏掉 evidence 等末尾字段。
function extractCompleteTopLevelFields(text) {
  const start = text.indexOf('{')
  if (start < 0) return { fields: {}, complete: false }
  try {
    const parsed = JSON.parse(text.slice(start))
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return { fields: parsed, complete: true }
  } catch { /* 可能是截断输入，继续保守扫描 */ }
  let i = start + 1
  let depth = 1
  let inString = false
  let escape = false
  let memberStart = i
  const fields = {}
  let complete = false
  while (i < text.length) {
    const c = text[i]
    if (inString) {
      if (escape) escape = false
      else if (c === '\\') escape = true
      else if (c === '"') inString = false
      i++
      continue
    }
    if (c === '"') { inString = true; i++; continue }
    if (c === '{' || c === '[') depth++
    else if (c === '}' || c === ']') {
      depth--
      if (depth === 0) {
        parseMember(text.slice(memberStart, i), fields)
        complete = true
        break
      }
    } else if (c === ',' && depth === 1) {
      parseMember(text.slice(memberStart, i), fields)
      memberStart = i + 1
    }
    i++
  }
  if (!complete && memberStart < text.length) parseMember(text.slice(memberStart), fields)
  return { fields, complete }
}

function parseMember(raw, out) {
  const trimmed = raw.trim().replace(/^,/, '').trim()
  if (!trimmed) return
  let i = 0
  if (trimmed[i] !== '"') return
  let j = i + 1
  let esc = false
  for (; j < trimmed.length; j++) {
    if (esc) { esc = false; continue }
    if (trimmed[j] === '\\') esc = true
    else if (trimmed[j] === '"') break
  }
  if (j >= trimmed.length) return
  let key
  try { key = JSON.parse(trimmed.slice(i, j + 1)) } catch { return }
  const colon = trimmed.indexOf(':', j + 1)
  if (colon < 0) return
  const valueText = trimmed.slice(colon + 1).trim()
  if (!valueText) return
  try { out[key] = JSON.parse(valueText) } catch { /* 截断值不纳入 */ }
}

const SENSITIVE_STRUCT_KEY = /(reasoning|reasoning_content|thinking|chain.?of.?thought|analysis|credential|authorization|auth[_-]?header|cookie|set[_-]?cookie|secret|password|api[_-]?key|access[_-]?token|refresh[_-]?token|session[_-]?token|bearer|grimoire)/i

function sanitizeStructured(value, key = '') {
  if (value === undefined) return undefined
  if (value === null || typeof value === 'number' || typeof value === 'boolean') return value
  if (typeof value === 'string') return redactSensitiveJsonInText(value, 1)
  if (Array.isArray(value)) return value.map(item => sanitizeStructured(item, key)).filter(item => item !== undefined)
  if (typeof value === 'object') {
    const out = {}
    for (const [childKey, childValue] of Object.entries(value)) {
      if (SENSITIVE_STRUCT_KEY.test(childKey)) continue
      if (['headers', 'system', 'developer'].includes(childKey.toLowerCase())) continue
      if (key === 'messages' && ['tool_calls', 'reasoning', 'thinking'].includes(childKey)) continue
      const cleaned = sanitizeStructured(childValue, childKey)
      if (cleaned !== undefined) out[childKey] = cleaned
    }
    return out
  }
  return undefined
}

function safeMessage(value) {
  if (value === null || value === undefined) return null
  if (typeof value === 'string') return { text: redactSensitiveJsonInText(value) }
  if (typeof value !== 'object') return null
  const role = value.role ?? value.author ?? value.kind
  if (role === 'system' || role === 'developer') return null
  const content = value.content ?? value.text ?? value.message
  let text = ''
  if (typeof content === 'string') text = content
  else if (Array.isArray(content)) {
    text = content
      .filter(part => part && typeof part === 'object' && ['text', 'input_text', 'output_text'].includes(part.type) && typeof part.text === 'string')
      .map(part => part.text)
      .join('\n')
  }
  if (!text) {
    if (role === 'tool') return { role: 'tool', text: '[工具输出未展开，见本机授权归档]' }
    return null
  }
  const out = { text: redactSensitiveJsonInText(text) }
  if (role && ['user', 'assistant', 'tool'].includes(role)) out.role = role
  return out
}

function sanitizeDeliveredValue(key, value) {
  if (value === undefined) return undefined
  if (key === 'messages') {
    const list = Array.isArray(value) ? value : [value]
    return list.map(safeMessage).filter(Boolean)
  }
  if (key === 'rules') return typeof value === 'string' ? redactSensitiveText(value) : undefined
  if (key === 'evidence' || key === 'publicDialogue' || key === 'publicHistory' || key === 'recent' || key === 'publicVoteHistory' || key === 'openingKnowledge' || key === 'skillResults' || key === 'perceivedIdentity' || key === 'identity' || key === 'question' || key === 'adjudication' || key === 'window') {
    return sanitizeStructured(value, key)
  }
  return undefined
}

const DELIVERED_KEYS = ['messages', 'evidence', 'publicDialogue', 'publicHistory', 'recent', 'publicVoteHistory', 'openingKnowledge', 'skillResults', 'perceivedIdentity', 'identity', 'question', 'adjudication', 'window', 'rules']

function summarizeArgs(tool, raw) {
  if (!raw) return {}
  let parsed
  try { parsed = JSON.parse(raw) } catch { return { rawLength: raw.length } }
  const out = {}
  if (tool === 'botc_chat' || tool === 'botc_speak') {
    if (typeof parsed.text === 'string') out.text = redactSensitiveJsonInText(parsed.text)
    for (const key of ['choice', 'target', 'to']) if (parsed[key] !== undefined) out[key] = redactSensitiveJsonInText(String(parsed[key]))
  } else if (tool === 'botc_choose') {
    for (const key of ['candidateId', 'choice', 'target']) if (parsed[key] !== undefined) out[key] = redactSensitiveJsonInText(String(parsed[key]))
  } else if (tool === 'botc_rule') {
    if (parsed.mode !== undefined) out.mode = String(parsed.mode)
    if (Array.isArray(parsed.tools)) {
      out.operations = parsed.tools.map(item => item?.op ?? item?.operation ?? 'unknown')
      const messages = parsed.tools.filter(item => item?.op === 'message').map(item => ({ audience: item.audience, text: redactSensitiveJsonInText(String(item.text ?? '')) }))
      if (messages.length) out.messages = messages
    }
  }
  return out
}

function summarizeToolOutput(text) {
  const trimmed = String(text ?? '').trim()
  if (trimmed === '操作已由规则引擎接受，无需再次提交。') return trimmed
  if (trimmed === '操作已由规则引擎接受。') return trimmed
  return `[工具输出未展开：已捕获 ${trimmed.length} 字${trimmed.length >= 12000 ? '（可能截断）' : ''}；仅保留结构化授权上下文与本席可读对话，避免输出任意内部材料]`
}

function actionCategory(windowId, action, toolArgs) {
  const id = String(windowId ?? '')
  const choice = toolArgs?.choice ?? toolArgs?.candidateId ?? ''
  if (id.startsWith('ballot-') || /确认|赞成|反对|弃权/.test(String(choice)) || String(action).includes('ballot')) return '投票'
  if (id.includes('-reason') || /nomination-reason/i.test(id)) return '提名陈述'
  if (id.includes('-response') || /nomination-response/i.test(id)) return '提名回应'
  if (String(action) === 'rule.speak') return '公开陈述'
  if (String(choice).includes('提名') || /nomination/i.test(id)) return '提名'
  if (id.startsWith('mechanism-') || String(action).startsWith('rule.')) return '技能/裁定/规则'
  if (String(choice).startsWith('chat.private')) return '私聊'
  if (String(choice).startsWith('chat.public') || String(action).startsWith('chat.')) return '公开发言'
  if (String(choice).startsWith('speech.')) return '发言/跳过'
  return '其他行动'
}

function visibilityFor(kind, data, item) {
  const observers = [...(item?.observers ?? [])]
  const seats = observers.filter(name => name.startsWith('seat')).map(name => name.slice(4)).sort((a, b) => Number(a) - Number(b))
  if (kind === 'rule.choice') {
    const actor = String(data?.actor ?? '')
    if (Number(actor) > 0) return `仅 ${actor} 号本席及私密裁定者`
    return '仅私密裁定者/授权主持'
  }
  if (kind.startsWith('adjudication') || (observers.includes('moderator') && seats.length === 0)) return '仅私密裁定者/授权主持'
  if (['identity', 'evil-team', 'evil-bluffs', 'clockmaker', 'ability-question', 'ability-answer', 'adjudicated-message'].includes(kind)) {
    if (seats.length) return `仅 ${seats.join('、')} 号本席${observers.includes('moderator') ? '及私密裁定者' : ''}`
    return '仅私密裁定者'
  }
  if (observers.includes('publicHost') || seats.length >= 10) return '公开（公开主持及各席）'
  if (seats.length) return `仅 ${seats.join('、')} 号本席`
  return '仅私密裁定者/授权主持'
}

function buildTimelineLabel(kind, data, item) {
  if (!data) return `${kind}（${visibilityFor(kind, data, item)}）`
  if (kind === 'nomination') return `提名：${data.actor} 号 → ${data.target} 号（公开）`
  if (kind === 'nomination-reason') return `${data.actor} 号提名陈述（公开；正文见规则事件表）`
  if (kind === 'nomination-response') return `${data.actor} 号提名回应（公开；正文见规则事件表）`
  if (kind === 'ballot-opened') return `开票：${data.ballotId ?? ''} ${data.target ? `目标 ${data.target} 号` : ''}（公开）`
  if (kind === 'ballot-intent') return `公开意向：${data.seat} 号对 ${data.target} 号投 ${data.choice}（公开）`
  if (kind === 'ballot-confirm') return `确认票：${data.seat} 号对 ${data.target} 号 ${data.choice}${data.status ? `（${data.status}）` : ''}（公开）`
  if (kind === 'ballot-result') return `投票结果：${data.player} 号 ${data.votes} 票，门槛 ${data.threshold}，${data.qualifies ? '达标' : '未达标'}${data.status ? `（${data.status}）` : ''}（公开）`
  if (kind === 'player-executed') return `处决：${data.player} 号（公开）`
  if (kind === 'player-died') return `死亡：${data.player} 号（${data.cause ?? '—'}；公开）`
  if (kind === 'phase') return `阶段：${data.phase}${data.day ? `，第 ${data.day} 天` : ''}（公开）`
  if (kind === 'nomination-turn') return `轮到 ${data.actor} 号提名（公开）`
  if (['speech.turn', 'speech.done', 'speech.timeout'].includes(kind)) return `发言节点：${data.seat ?? '—'} 号（公开）`
  if (kind === 'nomination.skip') return `提名跳过：${data.seat ?? '—'} 号（公开）`
  if (kind === 'day.free') return '自由交流阶段（公开）'
  if (kind === 'day.nomination') return '提名阶段（公开）'
  if (kind === 'ability-question') return '技能提问（仅涉及席及私密裁定者；正文见私密裁定小节）'
  if (kind === 'ability-answer') return `技能回答（仅 ${data.target ?? '—'} 号本席及私密裁定者；正文见私密裁定小节）`
  if (kind === 'adjudication-applied') return `裁定完成：窗口 ${data.windowId ?? '—'} ${data.hook ?? ''}（仅私密裁定者；理由见私密裁定小节）`
  if (kind === 'adjudication-required') return `需要裁定：${data.seat} 号（${data.hook ?? '—'}；仅私密裁定者）`
  if (kind === 'rule.choice') return `规则选择：窗口 ${data.windowId ?? '—'}（${visibilityFor('rule.choice', data, item)}；候选见规则事件表）`
  return `${kind}（${visibilityFor(kind, data, item)}）`
}

function buildEffectSummary(kind, data, item) {
  if (!data) return kind
  if (kind === 'nomination') return `提名：${data.actor} 号 → ${data.target} 号`
  if (kind === 'nomination-reason') return `${data.actor} 号提名陈述：${redactSensitiveText(data.text ?? '')}`
  if (kind === 'nomination-response') return `${data.actor} 号提名回应：${redactSensitiveText(data.text ?? '')}`
  if (kind === 'ballot-opened') return `开票：${data.ballotId ?? ''} ${data.target ? `目标 ${data.target} 号` : ''}`
  if (kind === 'ballot-intent') return `公开意向：${data.seat} 号对 ${data.target} 号投 ${data.choice}`
  if (kind === 'ballot-confirm') return `确认票：${data.seat} 号对 ${data.target} 号 ${data.choice}${data.status ? `（${data.status}）` : ''}`
  if (kind === 'ballot-result') return `投票结果：${data.player} 号 ${data.votes} 票，门槛 ${data.threshold}，${data.qualifies ? '达标' : '未达标'}${data.status ? `（${data.status}）` : ''}`
  if (kind === 'player-executed') return `处决：${data.player} 号`
  if (kind === 'player-died') return `死亡：${data.player} 号（${data.cause ?? '—'}）`
  if (kind === 'phase') return `阶段：${data.phase}${data.day ? `，第 ${data.day} 天` : ''}`
  if (kind === 'nomination-turn') return `轮到 ${data.actor} 号提名`
  if (kind === 'ability-question') return '技能提问（正文见私密裁定小节）'
  if (kind === 'ability-answer') return `${data.target ?? '—'} 号技能回答（正文见私密裁定小节）`
  if (kind === 'adjudication-applied') return `裁定完成：窗口 ${data.windowId ?? '—'} ${data.hook ?? ''} ${data.sourceSeat ?? ''} 号（理由见私密裁定小节）`
  if (kind === 'adjudication-required') return `需要裁定：${data.seat} 号 ${data.roleId ?? ''}（${data.hook ?? '—'}）`
  if (kind === 'identity') return `身份事件：${data.player} 号 ${data.name ?? data.roleId}`
  if (kind === 'clockmaker') return '钟表匠首夜信息：距离值待阅（见私密裁定者/本席材料）'
  if (kind === 'adjudicated-message') return '裁定私密消息（正文见已捕获私聊/裁定消息小节）'
  return `${kind}`
}

function sanitizeNotes(text) {
  const lines = String(text ?? '').replace(/\r\n/g, '\n').split('\n')
  const safe = []
  for (const rawLine of lines) {
    const line = redactSensitiveJsonInText(rawLine)
    const trimmed = line.trim()
    if (!trimmed) { if (safe.at(-1) !== '') safe.push(''); continue }
    if (/^```|^~~~|<script|<iframe|<img|javascript:|data:|Bearer\s+|https?:\/\//i.test(trimmed)) continue
    if (/api[_-]?key|reasoning_content|reasoning|reasoning_content|cookie|set-cookie|authorization|secret|password|access[_-]?token|refresh[_-]?token/i.test(trimmed)) continue
    // 备注只保留人工核对阶段表和简短说明，不接受任意内部材料、代码块或 HTML 原样展开。
    if (/^#{1,4}\s/.test(trimmed) || /^\|/.test(trimmed) || /^[-*]\s/.test(trimmed) || /^>\s/.test(trimmed)) {
      safe.push(line.slice(0, 1000))
      if (safe.length >= 250) break
    } else if (/^(人工核对|说明|注意|阶段|边界)[：:]/.test(trimmed)) {
      safe.push(line.slice(0, 1000))
      if (safe.length >= 250) break
    }
  }
  return safe.join('\n').trim()
}

async function run() {
  const options = parseArgs(process.argv.slice(2))
  const devPath = join(options.runDir, 'developer-events.jsonl')
  const viewsPath = join(options.runDir, 'views-and-events.jsonl')
  const summaryPath = join(options.runDir, 'summary.json')
  const baselinePath = join(options.runDir, 'baseline.json')
  if (!existsSync(devPath) && !existsSync(viewsPath)) throw new Error(`目录中没有 developer-events.jsonl 或 views-and-events.jsonl: ${options.runDir}`)

  const summary = existsSync(summaryPath) ? JSON.parse((await import('node:fs')).readFileSync(summaryPath, 'utf8')) : null
  const baseline = existsSync(baselinePath) ? JSON.parse((await import('node:fs')).readFileSync(baselinePath, 'utf8')) : null
  const meta = { runId: null, roomId: null, title: null, members: null, roleNames: null, host: null, script: summary?.script ?? baseline?.script ?? null, players: summary?.players ?? baseline?.players ?? null }
  const publicBroadcasts = new Map()
  const roomEvents = new Map()
  const ruleEffects = new Map()
  const privateMessages = new Map()
  const windowInfo = new Map()
  let firstFrameAt = null
  let lastFrameAt = null
  let viewPolls = 0
  let viewRows = 0
  let viewLines = 0

  await readJsonLines(viewsPath, (poll) => {
    viewLines++
    const capturedAt = Number(poll.capturedAt)
    if (Number.isFinite(capturedAt)) {
      firstFrameAt = firstFrameAt === null ? capturedAt : Math.min(firstFrameAt, capturedAt)
      lastFrameAt = lastFrameAt === null ? capturedAt : Math.max(lastFrameAt, capturedAt)
    }
    if (!poll.viewers || typeof poll.viewers !== 'object') return
    viewPolls++
    for (const [viewerName, viewer] of Object.entries(poll.viewers)) {
      viewRows++
      const snap = viewer.snapshot
      if (snap && typeof snap === 'object') {
        if (!meta.runId && poll.runId) meta.runId = poll.runId
        if (!meta.roomId && snap.roomId) meta.roomId = snap.roomId
        if (!meta.title && snap.title) meta.title = snap.title
        if (!meta.members && Array.isArray(snap.members)) meta.members = snap.members
        if (!meta.roleNames && snap.roleNames) meta.roleNames = snap.roleNames
        if (!meta.host && snap.host) meta.host = snap.host
        if (viewerName === 'moderator' && Array.isArray(snap.windows)) {
          for (const w of snap.windows) {
            if (!w?.id) continue
            const prior = windowInfo.get(w.id)
            if (!prior) {
              windowInfo.set(w.id, {
                id: w.id, actor: w.actor, firstAt: viewer.receivedAt ?? capturedAt, expiresAt: w.expiresAt,
                candidates: w.candidates, adjudication: w.adjudication,
              })
            }
          }
        }
      }
      const observedAt = Number(viewer.receivedAt ?? viewer.startedAt ?? capturedAt)
      const events = Array.isArray(viewer.newEvents) ? viewer.newEvents : []
      for (const envelope of events) {
        const channel = envelope?.channel
        const data = envelope?.data
        if (!data || typeof data !== 'object') continue
        const kind = data.kind
        if (channel === 'table-message' && kind === 'chat.public') {
          const key = `chat:${data.from}:${data.at}:${data.text}`
          const item = addDedupe(publicBroadcasts, key, { type: 'chat.public', from: data.from, at: data.at, text: data.text }, observedAt, viewerName)
          item.channel = 'table-message'
        } else if ((channel === 'host-speech' || (channel === 'table-message' && kind === 'host.speech')) && kind === 'host.speech') {
          const key = `host:${data.at}:${data.text}`
          const item = addDedupe(publicBroadcasts, key, { type: 'host.speech', at: data.at, text: data.text }, observedAt, viewerName)
          item.channel = 'host-speech'
        } else if (channel === 'table' && kind === 'chat.public') {
          // 座位视图里的公聊收到件，按同一内容合并到公开广播。
          const key = `chat:${data.from}:${data.at}:${data.text}`
          const item = addDedupe(publicBroadcasts, key, { type: 'chat.public', from: data.from, at: data.at, text: data.text }, observedAt, viewerName)
          item.channel = 'table'
        } else if ((channel === 'table-message' || channel === 'table') && (kind === 'chat.private' || String(kind).startsWith('chat.private'))) {
          const recipients = [Number(data.from), Number(data.to ?? String(kind).split(':')[1])].filter(Number.isInteger)
          const seat = recipients.includes(Number(viewerName.slice(4))) ? Number(viewerName.slice(4)) : recipients.at(-1)
          const mkey = `private:${seat}:${data.from}:${data.at}:${data.text}`
          addDedupe(privateMessages, mkey, { seat, recipients, from: data.from, at: data.at, text: data.text, windowId: null, source: '玩家私聊/直达私聊' }, observedAt, viewerName)
        } else if (channel === 'table') {
          const key = 'table:' + stableStringify(data)
          addDedupe(roomEvents, key, data, observedAt, viewerName)
        } else if (channel === 'rule' && data.type === 'rule.effect') {
          const key = 'effect:' + data.kind + ':' + stableStringify(data.data ?? null)
          const item = addDedupe(ruleEffects, key, { kind: data.kind, data: data.data ?? null }, observedAt, viewerName)
          if (data.kind === 'adjudicated-message' && data.data && typeof data.data.text === 'string') {
            const recipientSeat = viewerName.startsWith('seat') ? Number(viewerName.slice(4)) : null
            const recipientSeats = recipientSeat ? [recipientSeat] : (Array.isArray(data.data.audience) ? data.data.audience : [])
            for (const seat of recipientSeats) {
              const mkey = `private:${seat}:${data.data.text}`
              addDedupe(privateMessages, mkey, { seat, recipients: [seat], from: 'moderator', at: observedAt, text: data.data.text, windowId: item.firstAt ? null : null, source: '裁定私密消息' }, observedAt, viewerName)
            }
          }
          if (data.kind === 'adjudication-applied' && Array.isArray(data.data?.tools)) {
            for (const op of data.data.tools) {
              if (op?.op === 'message' && typeof op.text === 'string') {
                const audience = Array.isArray(op.audience) ? op.audience : []
                for (const seat of audience) {
                  const mkey = `private:${seat}:${op.text}`
                  addDedupe(privateMessages, mkey, { seat, recipients: [seat], from: 'moderator', at: observedAt, text: op.text, windowId: data.data.windowId, source: '规则裁定消息' }, observedAt, viewerName)
                }
              }
            }
          }
        } else if (channel === 'rule' && data.type === 'rule.choice') {
          const key = 'choice:' + stableStringify({ id: data.window?.id, actor: data.window?.actor, candidateId: data.candidateId, at: data.at })
          addDedupe(ruleEffects, key, { kind: 'rule.choice', data: { windowId: data.window?.id, actor: data.window?.actor, candidateId: data.candidateId, at: data.at, intent: data.window?.intent } }, observedAt, viewerName)
        }
      }
    }
  })

  // 开发者事件：模型调用、决策、工具参数、提交回执与已送达上下文。
  const devEvents = []
  let developerLines = 0
  let firstDevAt = null
  let lastDevAt = null
  await readJsonLines(devPath, (record) => {
    developerLines++
    const event = record.event
    if (!event) return
    const at = Date.parse(event.at)
    if (Number.isFinite(at)) {
      firstDevAt = firstDevAt === null ? at : Math.min(firstDevAt, at)
      lastDevAt = lastDevAt === null ? at : Math.max(lastDevAt, at)
    }
    devEvents.push(record)
  })

  if (firstFrameAt === null) firstFrameAt = firstDevAt
  if (lastFrameAt === null) lastFrameAt = lastDevAt

  const actors = new Set(['moderator'])
  for (const m of meta.members ?? []) if (m?.seat) actors.add(String(m.seat))
  for (const record of devEvents) if (record.actor) actors.add(String(record.actor))
  for (const viewer of ['seat1', 'seat2', 'seat3', 'seat4', 'seat5', 'seat6', 'seat7', 'seat8', 'seat9', 'seat10']) actors.add(viewer.startsWith('seat') ? viewer.slice(4) : viewer)
  const sortedActors = [...actors].sort((a, b) => {
    if (a === 'moderator' && b === 'moderator') return 0
    if (a === 'moderator') return 1
    if (b === 'moderator') return -1
    const an = Number(a), bn = Number(b)
    if (Number.isFinite(an) && Number.isFinite(bn)) return an - bn
    return String(a).localeCompare(String(b))
  })

  const decisionByKey = new Map()
  const modelByRequest = new Map()
  const actorEvents = new Map()
  const deliveredByActor = new Map()
  const toolOutputs = new Map()
  const sessionSeenByActor = new Map()

  const ensureActor = (actor) => {
    const key = String(actor)
    if (!actorEvents.has(key)) actorEvents.set(key, { decisions: [], modelCalls: [], tools: [], submits: [], receipts: [], decisionReasons: [], sessionInputs: [] })
    if (!deliveredByActor.has(key)) deliveredByActor.set(key, new Map())
    if (!toolOutputs.has(key)) toolOutputs.set(key, new Map())
    if (!sessionSeenByActor.has(key)) sessionSeenByActor.set(key, { count: 0, firstAt: null, lastAt: null, truncated: 0, windows: new Set(), sessions: new Set() })
  }

  for (const record of devEvents) {
    const actor = String(record.actor)
    const event = record.event
    const at = Date.parse(event.at)
    const details = event.details ?? {}
    ensureActor(actor)
    const state = actorEvents.get(actor)

    if (event.event === 'decision_started') {
      const key = event.decisionId ?? `${event.windowId}:${at}`
      const item = { key, actor, windowId: event.windowId ?? null, decisionId: event.decisionId ?? null, start: at, end: null, aborted: null, attemptedSubmission: null, kind: details.kind ?? null, hook: details.hook ?? null, epoch: details.epoch ?? null }
      decisionByKey.set(key, item)
      state.decisions.push(item)
    } else if (event.event === 'decision_ended') {
      const key = event.decisionId ?? [...decisionByKey.values()].reverse().find(d => d.actor === actor && d.windowId === event.windowId && d.end === null)?.key
      const item = key ? decisionByKey.get(key) : null
      if (item) {
        item.end = at
        item.aborted = details.aborted ?? null
        item.attemptedSubmission = details.attemptedSubmission ?? null
      }
    } else if (event.event === 'model_started' || event.event === 'model_ended' || event.event === 'model_usage') {
      const request = String(details.modelRequest ?? '')
      if (!request) continue
      const key = `${actor}:${request}`
      let item = modelByRequest.get(key)
      if (!item) {
        item = { request, actor, start: at, end: null, elapsedMs: null, outcome: null, finish: null, toolCalls: null, inputTokens: null, outputTokens: null, totalTokens: null, cacheReadTokens: null, turn: details.turn ?? null, step: details.step ?? null }
        modelByRequest.set(key, item)
        state.modelCalls.push(item)
      }
      if (event.event === 'model_started') item.start = Math.min(item.start ?? at, at)
      if (event.event === 'model_ended') {
        item.end = at
        item.elapsedMs = details.elapsedMs ?? null
        item.outcome = details.outcome ?? null
        item.finish = details.finish ?? null
        item.toolCalls = details.toolCalls ?? null
      }
      if (event.event === 'model_usage') {
        item.inputTokens = details.inputTokens ?? item.inputTokens
        item.outputTokens = details.outputTokens ?? item.outputTokens
        item.totalTokens = details.totalTokens ?? item.totalTokens
        item.cacheReadTokens = details.cacheReadTokens ?? item.cacheReadTokens
      }
    } else if (event.event === 'model_tool') {
      const args = summarizeArgs(details.tool, event.content?.kind === 'arguments' ? event.content.text : null)
      state.tools.push({ at, windowId: event.windowId ?? null, modelRequest: details.modelRequest ?? null, tool: details.tool ?? 'unknown', args, at_iso: event.at })
    } else if (event.event === 'tool_dispatched' || event.event === 'tool_result') {
      const text = event.event === 'tool_result' ? (event.content?.kind === 'result' ? event.content.text : null) : null
      if (event.event === 'tool_result' && text) {
        const key = `${details.tool ?? 'unknown'}:${text}`
        const item = addDedupe(toolOutputs.get(actor), key, { tool: details.tool ?? 'unknown', text, windowId: event.windowId ?? null, toolError: details.toolError ?? null }, at, null)
        item.lastAt = Math.max(item.lastAt, at)
      }
    } else if (event.event === 'engine_submit') {
      state.submits.push({ at, windowId: event.windowId ?? null, action: details.action ?? null, decisionId: event.decisionId ?? null, at_iso: event.at })
    } else if (event.event === 'engine_receipt') {
      state.receipts.push({ at, windowId: event.windowId ?? null, ok: details.ok ?? null, replayed: details.replayed ?? null, code: details.code ?? null, issue: details.issue ?? null, operation: details.operation ?? null, at_iso: event.at })
    } else if (event.event === 'decision_reason') {
      if (event.content?.kind === 'assistant' && typeof event.content.text === 'string') {
        state.decisionReasons.push({ at, windowId: event.windowId ?? null, decisionId: event.decisionId ?? null, text: event.content.text, candidateId: details.candidateId ?? null, tool: details.tool ?? null, action: details.action ?? null })
      }
    } else if (event.event === 'session_input') {
      const seen = sessionSeenByActor.get(actor)
      seen.count++
      seen.firstAt = seen.firstAt === null ? at : Math.min(seen.firstAt, at)
      seen.lastAt = seen.lastAt === null ? at : Math.max(seen.lastAt, at)
      if (event.windowId) seen.windows.add(event.windowId)
      if (details.sessionId) seen.sessions.add(details.sessionId)
      const text = event.content?.kind === 'input' ? event.content.text : ''
      state.sessionInputs.push({ at, windowId: event.windowId ?? null, sessionId: details.sessionId ?? null, model: details.model ?? null, textLength: text.length, truncated: Boolean(event.content?.truncated) || text.length >= 12000 })
      const { fields, complete } = extractCompleteTopLevelFields(text)
      if (!complete) seen.truncated++
      for (const key of DELIVERED_KEYS) {
        if (!(key in fields)) continue
        const sanitized = sanitizeDeliveredValue(key, fields[key])
        if (sanitized === undefined || sanitized === null) continue
        if (key === 'messages' || key === 'evidence' || key === 'publicDialogue' || key === 'publicHistory' || key === 'recent' || key === 'publicVoteHistory' || key === 'openingKnowledge' || key === 'skillResults') {
          const list = Array.isArray(sanitized) ? sanitized : [sanitized]
          for (const entry of list) {
            if (entry === null || entry === undefined) continue
            const subkey = typeof entry === 'object' && entry.ref ? `${key}:${entry.ref}:${stableStringify(entry.text ?? entry)}` : `${key}:${stableStringify(entry)}`
            const map = deliveredByActor.get(actor)
            const item = addDedupe(map, subkey, { field: key, value: entry }, at, null)
            if (event.windowId) { if (!item.windows) item.windows = new Set(); item.windows.add(event.windowId) }
            item.lastAt = Math.max(item.lastAt, at)
          }
        } else {
          const subkey = `${key}:${stableStringify(sanitized)}`
          const item = addDedupe(deliveredByActor.get(actor), subkey, { field: key, value: sanitized }, at, null)
          if (event.windowId) { if (!item.windows) item.windows = new Set(); item.windows.add(event.windowId) }
          item.lastAt = Math.max(item.lastAt, at)
        }
      }
    }
  }

  const publicSorted = [...publicBroadcasts.values()].sort((a, b) => (a.value.at ?? a.firstAt) - (b.value.at ?? b.firstAt))
  const effectsSorted = [...ruleEffects.values()].sort((a, b) => a.firstAt - b.firstAt)
  const privateSorted = [...privateMessages.values()].sort((a, b) => a.value.at - b.value.at)

  // 非重叠墙钟时间段：只用可观察锚点；每个锚点到下一个锚点结束，不重叠。
  const anchors = []
  const anchorMap = new Map()
  const addAnchor = (time, label, sourceKind) => {
    if (!Number.isFinite(time)) return
    const rounded = Math.round(time)
    if (!anchorMap.has(rounded)) {
      const item = { time: rounded, labels: new Set(), kinds: new Set() }
      anchorMap.set(rounded, item)
      anchors.push(item)
    }
    const item = anchorMap.get(rounded)
    if (label) item.labels.add(label)
    if (sourceKind) item.kinds.add(sourceKind)
  }
  if (firstFrameAt !== null) addAnchor(firstFrameAt, '观察开始（首个视图帧）', 'frame')
  if (lastFrameAt !== null) addAnchor(lastFrameAt, '观察结束（最后视图帧）', 'frame')
  for (const item of publicSorted) {
    const data = item.value
    if (data.type === 'chat.public') addAnchor(data.at ?? item.firstAt, `公聊 ${data.from} 号：${data.text}`, 'chat')
    else if (data.type === 'host.speech') addAnchor(data.at ?? item.firstAt, `公开主持：${data.text}`, 'host')
  }
  for (const item of effectsSorted) {
    const { kind, data } = item.value
    if (['identity', 'evil-team', 'evil-bluffs', 'nomination-turn', 'adjudication-required', 'clockmaker', 'adjudicated-message'].includes(kind)) continue
    if (kind === 'rule.choice') {
      if (data?.at) addAnchor(data.at, buildTimelineLabel('rule.choice', data, item), 'choice')
      continue
    }
    if (['phase', 'nomination', 'nomination-reason', 'nomination-response', 'ballot-opened', 'ballot-result', 'player-executed', 'player-died', 'ability-question', 'ability-answer', 'adjudication-applied'].includes(kind)) {
      addAnchor(item.firstAt, buildTimelineLabel(kind, data, item), 'rule')
    }
  }
  for (const item of roomEvents.values()) {
    const d = item.value
    if (['day.free', 'day.nomination', 'speech.turn', 'speech.done', 'speech.timeout', 'nomination.skip'].includes(d.kind)) {
      addAnchor(d.at ?? item.firstAt, buildTimelineLabel(d.kind, d), 'table')
    }
  }
  anchors.sort((a, b) => a.time - b.time)
  // 同一锚点只保留一个带来源说明的行段；每段结束于下一锚点，避免重叠。
  const timelineRows = anchors.map((anchor, index) => {
    const next = anchors[index + 1]
    const end = next ? next.time : null
    const labels = [...anchor.labels].slice(0, 6)
    const extra = anchor.labels.size > labels.length ? ` …另 ${anchor.labels.size - labels.length} 项` : ''
    return { start: anchor.time, end, labels: labels.join('；') + extra, kinds: [...anchor.kinds].join(' / ') }
  })

  function actorMetaLabel(actor) {
    return actorLabel(actor, meta)
  }

  function countActions(actor) {
    const state = actorEvents.get(actor) ?? { decisions: [], modelCalls: [], tools: [], submits: [], receipts: [], decisionReasons: [], sessionInputs: [] }
    const counts = { publicChat: 0, privateChat: 0, nomination: 0, vote: 0, skill: 0, submit: state.submits.length, modelCalls: state.modelCalls.length, decisions: state.decisions.length }
    for (const tool of state.tools) {
      const a = tool.args ?? {}
      const choice = String(a.choice ?? a.candidateId ?? '')
      const cat = actionCategory(tool.windowId, state.submits.find(s => s.windowId === tool.windowId)?.action, a)
      if (choice.startsWith('chat.private')) counts.privateChat++
      else if (choice.startsWith('chat.public') || tool.tool === 'botc_speak') counts.publicChat++
      if (cat === '提名') counts.nomination++
      if (cat === '投票') counts.vote++
      if (cat === '技能/裁定/规则' && actor !== 'moderator') counts.skill++
    }
    for (const effect of effectsSorted) {
      const e = effect.value
      if (e.kind === 'nomination' && String(e.data?.actor) === actor) counts.nomination++
      if (e.kind === 'nomination-reason' && String(e.data?.actor) === actor) counts.nomination++
      if (e.kind === 'nomination-response' && String(e.data?.actor) === actor) counts.nomination++
      if (e.kind === 'ballot-confirm' && String(e.data?.seat) === actor) counts.vote++
    }
    return counts
  }

  function modelDuration(item) {
    if (item.elapsedMs !== null && item.elapsedMs !== undefined) return Number(item.elapsedMs)
    if (item.start !== null && item.end !== null) return item.end - item.start
    return null
  }

  const summaryGameOver = summary?.gameOver ?? null
  const out = []
  const push = (...lines) => out.push(...lines)

  const totalModel = [...modelByRequest.values()]
  const completedModel = totalModel.filter(m => m.end !== null)
  const totalModelMs = totalModel.map(modelDuration).filter(v => v !== null).reduce((a, b) => a + b, 0)
  const truncCount = [...sessionSeenByActor.values()].reduce((n, s) => n + s.truncated, 0)
  const sessionCount = [...sessionSeenByActor.values()].reduce((n, s) => n + s.count, 0)

  push(`# 对局回放记录${meta.roomId ? `：${meta.roomId}` : ''}`)
  push('')
  push(`> **仅限本机授权复盘。** 本文件由本地归档日志自动生成，包含按职责捕获的公开/私密游戏内容、规则裁定材料与工具参数；不包含模型隐藏思维链、系统提示原文、授权头或密钥。不要提交到 Git 或对外分发。`)
  push('')
  push('## 基本信息')
  push('')
  push('| 项目 | 值 |')
  push('| --- | --- |')
  push(`| 房间 / 标题 | ${cell(meta.roomId ?? '—')} / ${cell(meta.title ?? '—')} |`)
  push(`| runId | ${cell(meta.runId ?? '—')} |`)
  push(`| 观察起点（墙钟） | ${isoTime(firstFrameAt)}（${cell(firstFrameAt ?? '—')}） |`)
  push(`| 观察终点（墙钟） | ${isoTime(lastFrameAt)}（${cell(lastFrameAt ?? '—')}） |`)
  push(`| 观察跨度 | ${firstFrameAt !== null && lastFrameAt !== null ? seconds(lastFrameAt - firstFrameAt) : '—'} |`)
  push(`| 脚本 / 人数 | ${cell(meta.script ?? summary?.script ?? '—')} / ${cell(meta.players ?? summary?.players ?? '—')} |`)
  push(`| 停止方式 | ${cell(summary?.stopReason ?? '—')}${summary?.elapsedSeconds ? `，记录 elapsedSeconds=${summary.elapsedSeconds}` : ''} |`)
  push(`| 游戏是否自然结束 | ${summaryGameOver === null || summaryGameOver === undefined ? '未见 gameOver（未自然完局）' : cell(JSON.stringify(summaryGameOver))} |`)
  push(`| 采集规模 | 视图行 ${viewLines} / 视图条目 ${viewRows}；开发者事件 ${developerLines}；去重公开广播 ${publicSorted.length}（玩家 ${publicSorted.filter(x => x.value.type === 'chat.public').length}、主持 ${publicSorted.filter(x => x.value.type === 'host.speech').length}） |`)
  push(`| 结构化上下文会话 | session_input ${sessionCount} 次；其中顶层 JSON 截断相关会话 ${truncCount} 次 |`)
  push('| 公开主持原始输入/耗时 | 未采集（视图仅提供公开主持发言文本，没有公开主持模型的 session_input/model_started 事件） |')
  push(`| 结束评估 | ${cell(summary?.assessment?.status ?? '—')}；视图错误 ${cell(summary?.assessment?.viewers ? Object.values(summary.assessment.viewers).filter(v => v.error).length : '—')} |`)
  push('')
  push('**时间口径：** 观察以首个视图帧为 0 秒。公聊、主持公开说话和开发者事件使用日志中的事件时间；视图通道里的规则效果、技能问答、私聊裁定消息等没有独立事件时间时，只能使用首次捕获到该视图条目的 `receivedAt`（约 1 秒轮询精度），不能反推更早的精确发生时刻。模型耗时同时给出事件起止墙钟差值和服务端 `elapsedMs`；同席多次调用及不同座位之间可能并行，总耗时为调用耗时求和，不代表墙钟占用。历史手审节点若与本自动时间线口径不同，见末尾“手工核对节点”，不混入自动推导。')
  push('')
  push('### 首日耗时概览')
  push('')
  const startSec = firstFrameAt !== null && lastFrameAt !== null ? (lastFrameAt - firstFrameAt) / 1000 : null
  const publicChats = publicSorted.filter(x => x.value.type === 'chat.public')
  const hostSpeeches = publicSorted.filter(x => x.value.type === 'host.speech')
  const chatSpan = publicChats.length ? ((publicChats.at(-1).value.at ?? publicChats.at(-1).firstAt) - (publicChats[0].value.at ?? publicChats[0].firstAt)) / 1000 : null
  const firstNominationEffect = effectsSorted.find(x => x.value.kind === 'nomination')
  const firstBallotResult = effectsSorted.find(x => x.value.kind === 'ballot-result')
  const executedEffect = effectsSorted.find(x => x.value.kind === 'player-executed')
  const diedEffect = effectsSorted.find(x => x.value.kind === 'player-died')
  const lastEventAt = Math.max(...devEvents.map(r => Date.parse(r.event?.at)).filter(Number.isFinite), ...publicSorted.map(x => x.value.at ?? x.firstAt).filter(Number.isFinite), ...effectsSorted.map(x => x.firstAt).filter(Number.isFinite))
  const eligibleActors = sortedActors.filter(a => a !== 'moderator')
  const actorDur = new Map(sortedActors.map(a => [a, (actorEvents.get(a)?.modelCalls ?? []).map(modelDuration).filter(v => v !== null).reduce((x, y) => x + y, 0)]))
  const sortedDur = [...actorDur.entries()].sort((a, b) => b[1] - a[1])
  push('| 指标 | 结果 |')
  push('| --- | --- |')
  push(`| 观察总时长 | ${startSec === null ? '—' : `${startSec.toFixed(1)} 秒`} |`)
  push(`| 最后可见记录相对 0 秒 | ${Number.isFinite(lastEventAt) && firstFrameAt !== null ? `${((lastEventAt - firstFrameAt) / 1000).toFixed(1)} 秒` : '—'} |`)
  push(`| 玩家公聊 | ${publicChats.length} 条；首条→末条跨度 ${chatSpan === null ? '—' : `${chatSpan.toFixed(1)} 秒`} |`)
  push(`| 公开主持广播 | ${hostSpeeches.length} 条 |`)
  push(`| 首个提名事件 | ${firstNominationEffect ? `${relative(firstNominationEffect.firstAt, firstFrameAt)}（${isoTime(firstNominationEffect.firstAt)}）` : '未捕获'} |`)
  push(`| 首个投票结果 | ${firstBallotResult ? `${relative(firstBallotResult.firstAt, firstFrameAt)}（${isoTime(firstBallotResult.firstAt)}）` : '未捕获'} |`)
  push(`| 处决 / 死亡 | ${executedEffect ? `处决 ${relative(executedEffect.firstAt, firstFrameAt)}` : '未见处决'}${diedEffect ? `；死亡 ${relative(diedEffect.firstAt, firstFrameAt)}` : ''} |`)
  push(`| 模型请求 | ${totalModel.length} 个；服务端耗时/起止差合计 ${seconds(totalModelMs)}（可并行） |`)
  push(`| 模型耗时最高角色 | ${sortedDur[0] ? `${actorMetaLabel(sortedDur[0][0])} ${seconds(sortedDur[0][1])}` : '—'} |`)
  push(`| 按席技能/裁定与动作 | 见下方“按席与主持”和“技能、提名与投票的实际规则事件” |`)
  push('')
  push('### 按视角导航')
  push('')
  push('- [非重叠墙钟时间线](#非重叠墙钟时间线)')
  push('- [实际公开广播（按时间、已去重）](#public-broadcasts)')
  push('- [已捕获的私聊/裁定消息与私密材料](#private-captured)')
  push('- [技能、提名与投票的实际规则事件](#skill-nominations-votes)')
  for (const actor of sortedActors) push(`- [${actorMetaLabel(actor)}：动作与耗时](#view-${actor === 'moderator' ? 'moderator' : `seat-${actor}`})`)
  push('- [已送达上下文（玩家本席 / 私密裁定者）](#delivered-context)')
  push('- [手工核对节点（可选备注）](#手工核对节点可选备注)')
  push('')

  push('## 详细目录')
  push('')
  push('- [非重叠墙钟时间线](#非重叠墙钟时间线)')
  push('- [实际公开广播（按时间、已去重）](#public-broadcasts)')
  push('- [按席与主持：动作、模型调用和耗时](#按席与主持动作模型调用和耗时)')
  push('- [已送达上下文（玩家本席 / 私密裁定者）](#delivered-context)')
  push('- [手工核对节点（可选备注）](#手工核对节点可选备注)')
  push('')

  push('## 非重叠墙钟时间线')
  push('')
  push('> 自动时间线由上方列出的可观察锚点切分：每行从本锚点到下一锚点，互不重叠。规则/视图事件采用首次捕获时间，精度见时间口径说明；全局线只标记动作、受众和可见范围，私密理由/技能正文/裁定材料只在私密小节或相应角色上下文展开。手审的 BAAA29 分段见末尾备注，不硬编码进通用导出器。')
  push('')
  push('| 段起点 | 段终点 | 起点秒数 | 时长 | 来源 | 锚点内容 |')
  push('| --- | --- | ---: | ---: | --- | --- |')
  for (const row of timelineRows) {
    const dur = row.end === null ? '—' : seconds(row.end - row.start)
    push(`| ${isoTime(row.start)}（${relative(row.start, firstFrameAt)}） | ${row.end === null ? '—' : `${isoTime(row.end)}（${relative(row.end, firstFrameAt)}）`} | ${relative(row.start, firstFrameAt)} | ${dur} | ${cell(row.kinds, 40)} | ${cell(row.labels, 260)} |`)
  }
  push('')

  push('<a id="public-broadcasts"></a>')
  push('')
  push('## 实际公开广播（按时间、已去重）')
  push('')
  push('> 仅收录在公开主持或按席视图中实际收到的玩家公聊正文和公开主持发言。重复捕获只保留一条，并显示观察到的接收视图数。')
  push('')
  push('| # | 时间（相对 0 秒） | 类型 | 发送者 | 正文 | 捕获视图数 |')
  push('| ---: | --- | --- | --- | --- | ---: |')
  publicSorted.forEach((item, index) => {
    const d = item.value
    const time = d.at ?? item.firstAt
    const kind = d.type === 'chat.public' ? '玩家公聊' : '公开主持'
    const sender = d.type === 'chat.public' ? `${d.from} 号` : '说书人/公开主持'
    push(`| ${index + 1} | ${isoTime(time)}（${relative(time, firstFrameAt)}） | ${kind} | ${cell(sender, 20)} | ${cell(d.text, 1200)} | ${item.observers.size} |`)
  })
  if (!publicSorted.length) push('| — | — | — | — | 本归档未捕获到公开广播 | — |')
  push('')

  push('<a id="private-captured"></a>')
  push('')
  push('## 已捕获的私聊/裁定消息与私密材料（按受众/仅裁定者）')
  push('')
  push('> **仅本机授权复盘。** 下方区分“仅特定玩家本席”与“仅私密裁定者/授权主持”的内容：实际捕获到的规则裁定消息、技能问答与裁定理由不混入上方公开时间线和公开规则摘要。没有到达玩家视图的私聊正文不会出现在这里；没有玩家私聊记录不等于未发生私聊。所有文本已做基础凭据脱敏。')
  push('')
  push('| # | 时间（相对 0 秒） | 受众/范围 | 来源 | 正文 | 窗口 |')
  push('| ---: | --- | --- | --- | --- | --- |')
  privateSorted.forEach((item, index) => {
    const d = item.value
    const audience = d.recipients?.length ? d.recipients.map(n => `${n} 号`).join('、') : `${d.seat} 号`
    const scope = d.from && d.from !== 'moderator' ? `收发双方（${d.from} 号 → ${audience}）` : `仅 ${audience}本席及私密裁定者`
    push(`| ${index + 1} | ${isoTime(d.at)}（${relative(d.at, firstFrameAt)}） | ${cell(scope, 80)} | ${cell(d.source, 40)} | ${cell(d.text, 1200)} | ${cell(d.windowId ?? '—', 60)} |`)
  })
  if (!privateSorted.length) push('| — | — | — | — | 本归档未捕获到私聊/裁定消息 | — |')
  push('')
  push('<details><summary>仅私密裁定者 / 涉及席：技能问答、裁定理由与工具操作（仅本机授权复盘）</summary>')
  push('')
  const privateDetailEffects = effectsSorted.filter(item => ['adjudication-applied', 'ability-question', 'ability-answer', 'rule.choice'].includes(item.value.kind))
  if (!privateDetailEffects.length) push('无。')
  for (const item of privateDetailEffects) {
    const { kind, data } = item.value
    const visibility = visibilityFor(kind, data, item)
    const summary = kind === 'ability-question'
      ? `技能提问（${visibility}）：${redactSensitiveText(data.text ?? '')}`
      : kind === 'ability-answer'
        ? `${data.target ?? '—'} 号技能回答（${visibility}）：${redactSensitiveText(data.answer ?? '')}`
        : kind === 'rule.choice'
          ? `规则选择（${visibility}）：${data.windowId ?? '—'} 窗口选择 ${data.candidateId ?? '—'}（仅本机授权复盘；不进入公开时间线）`
          : `裁定完成 ${data.windowId ?? '—'} · ${data.hook ?? '—'} · ${data.sourceSeat ?? '—'} 号（${visibility}）：${redactSensitiveText(data.reason ?? '')}`
    push(`- **${isoTime(item.firstAt)}（${relative(item.firstAt, firstFrameAt)}）** · ${buildEffectSummary(kind, data)} · ${visibility}`)
    push(`  - ${markdownEscape(summary)}`)
    if (Array.isArray(data.tools) && data.tools.length) {
      const ops = data.tools.map(t => t?.op ?? t?.operation ?? 'unknown').join(', ')
      push(`  - 工具操作：${markdownEscape(ops)}（详细裁定材料仅在私密裁定者上下文与本机授权归档）`)
    }
  }
  push('')
  push('</details>')
  push('')
  push('## 按席与主持：动作、模型调用和耗时')
  push('')
  push(`**总览：** 模型调用请求 ${totalModel.length} 次，已结束 ${completedModel.length} 次，耗时合计 ${seconds(totalModelMs)}（可并行）；提交动作 ${devEvents.filter(x => x.event?.event === 'engine_submit').length} 次。下表按席/主持汇总，详情在各小节中。`)
  push('')
  push('| 角色 | 决策数 | 模型调用 | 模型耗时合计 | 提交动作 | 公开聊天/陈述 | 私聊 | 提名相关 | 投票 | 技能/裁定 | 备注 |')
  push('| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |')
  for (const actor of sortedActors) {
    const state = actorEvents.get(actor)
    const counts = countActions(actor)
    const actorModels = state?.modelCalls ?? []
    const durSum = actorModels.map(modelDuration).filter(v => v !== null).reduce((a, b) => a + b, 0)
    const seen = sessionSeenByActor.get(actor)
    const note = seen ? `上下文会话 ${seen.count} 次${seen.truncated ? `，截断 ${seen.truncated}` : ''}` : ''
    push(`| ${cell(actorMetaLabel(actor), 60)} | ${counts.decisions} | ${counts.modelCalls} | ${seconds(durSum)} | ${counts.submit} | ${counts.publicChat} | ${counts.privateChat} | ${counts.nomination} | ${counts.vote} | ${counts.skill} | ${cell(note, 120)} |`)
  }
  push('')
  push('<a id="skill-nominations-votes"></a>')
  push('')
  push('### 技能、提名与投票的实际规则事件')
  push('')
  push('> 来自视图通道 `rule.effect`，按内容去重；时间为首次捕获时间。“可见范围”区分公开、特定玩家本席和仅私密裁定者；私密理由、技能问答正文和裁定材料集中在下一节，不在此展开。')
  push('')
  push('| 时间（相对 0 秒） | 类型 | 事件内容 | 可见范围 | 捕获视图数 | 捕获视图 |')
  push('| --- | --- | --- | --- | ---: | --- |')
  for (const item of effectsSorted) {
    const { kind, data } = item.value
    const visibility = visibilityFor(kind, data, item)
    if (kind === 'rule.choice') {
      push(`| ${isoTime(item.firstAt)}（${relative(item.firstAt, firstFrameAt)}） | rule.choice | ${cell(`规则选择（选择内容见本席/授权私密小节）；事件时间 ${data.at ? isoTime(data.at) : '—'}`, 700)} | ${cell(visibility, 140)} | ${item.observers.size} | ${cell([...item.observers].join(', '), 120)} |`)
    } else if (!['identity', 'evil-team', 'evil-bluffs', 'adjudication-required', 'clockmaker', 'adjudicated-message'].includes(kind)) {
      push(`| ${isoTime(item.firstAt)}（${relative(item.firstAt, firstFrameAt)}） | ${cell(kind, 40)} | ${cell(buildEffectSummary(kind, data), 1200)} | ${cell(visibility, 140)} | ${item.observers.size} | ${cell([...item.observers].join(', '), 120)} |`)
    }
  }
  if (!effectsSorted.length) push('| — | — | 本归档未捕获到规则事件 | — | — |')
  push('')

  for (const actor of sortedActors) {
    const state = actorEvents.get(actor)
    const counts = countActions(actor)
    const seen = sessionSeenByActor.get(actor)
    push(`<a id="view-${actor === 'moderator' ? 'moderator' : `seat-${actor}`}"></a>`)
    push('')
    push(`### ${actorMetaLabel(actor)}`)
    push('')
    if (!state) {
      push('本归档中没有该角色的开发者事件。')
      push('')
      continue
    }
    push(`- 汇总：决策 ${counts.decisions} 个；模型调用 ${counts.modelCalls} 次；提交 ${counts.submit} 次；工具参数记录 ${state.tools.length} 条。`)
    if (seen) push(`- 已捕获 \`session_input\`：${seen.count} 次（${isoTime(seen.firstAt)} → ${isoTime(seen.lastAt)}）；涉及窗口 ${[...seen.windows].length} 个；截断会话 ${seen.truncated} 次。`)
    push('')

    push('#### 决策与模型调用耗时')
    push('')
    push('| 决策窗口 | 类型/提示 | 决策开始 | 决策结束 | 决策时长 | 模型请求 | 模型开始 | 模型结束 | 起止差 | 服务端 elapsedMs | 结果 | tokens(in/out/total) | 模型级备注 |')
    push('| --- | --- | --- | --- | ---: | --- | --- | --- | ---: | ---: | --- | --- | --- |')
    const decisionRows = state.decisions.length ? state.decisions : []
    const usedRequests = new Set()
    for (const d of decisionRows) {
      // 实际关联以 windowId 的模型调用为主；若无工具事件，则按时间窗口与窗口名兜底仅展示模型调用列表。
      const winModels = state.modelCalls.filter(m => {
        const matchingTool = state.tools.find(t => String(t.modelRequest) === m.request)
        return matchingTool ? matchingTool.windowId === d.windowId : (m.start >= (d.start ?? 0) && (d.end === null || m.start <= d.end))
      })
      if (!winModels.length) {
        push(`| ${cell(d.windowId ?? d.key, 60)} | ${cell(`${d.kind ?? ''} ${d.hook ?? ''}`, 40)} | ${isoTime(d.start)}（${relative(d.start, firstFrameAt)}） | ${d.end === null ? '未见结束' : `${isoTime(d.end)}（${relative(d.end, firstFrameAt)}）`} | ${d.end === null ? '—' : seconds(d.end - d.start)} | — | — | — | — | — | — | — | aborted=${d.aborted ?? '—'} attempted=${d.attemptedSubmission ?? '—'} |`)
      } else {
        for (const m of winModels) {
          usedRequests.add(m.request)
          const endIso = m.end === null ? '未见结束' : `${isoTime(m.end)}（${relative(m.end, firstFrameAt)}）`
          const diff = m.start !== null && m.end !== null ? seconds(m.end - m.start) : '—'
          push(`| ${cell(d.windowId ?? d.key, 60)} | ${cell(`${d.kind ?? ''} ${d.hook ?? ''}`, 40)} | ${isoTime(d.start)}（${relative(d.start, firstFrameAt)}） | ${d.end === null ? '未见结束' : `${isoTime(d.end)}（${relative(d.end, firstFrameAt)}）`} | ${d.end === null ? '—' : seconds(d.end - d.start)} | ${cell(m.request, 70)} | ${isoTime(m.start)}（${relative(m.start, firstFrameAt)}） | ${endIso} | ${diff} | ${m.elapsedMs === null ? '—' : `${m.elapsedMs} ms（${seconds(m.elapsedMs)}）`} | ${cell(`${m.outcome ?? '—'} / ${m.finish ?? '—'}`, 40)} | ${m.inputTokens ?? '—'}/${m.outputTokens ?? '—'}/${m.totalTokens ?? '—'} | turn ${m.turn ?? '—'} step ${m.step ?? '—'} |`)
        }
      }
    }
    if (!decisionRows.length) {
      for (const m of state.modelCalls) {
        push(`| — | — | — | — | — | ${cell(m.request, 70)} | ${isoTime(m.start)}（${relative(m.start, firstFrameAt)}） | ${m.end === null ? '未见结束' : isoTime(m.end)} | ${m.start !== null && m.end !== null ? seconds(m.end - m.start) : '—'} | ${m.elapsedMs === null ? '—' : `${m.elapsedMs} ms`} | ${cell(`${m.outcome ?? '—'} / ${m.finish ?? '—'}`, 40)} | ${m.inputTokens ?? '—'}/${m.outputTokens ?? '—'}/${m.totalTokens ?? '—'} | — |`)
      }
    }
    const missingRequests = state.modelCalls.filter(m => !usedRequests.has(m.request) && decisionRows.length > 0)
    for (const m of missingRequests) {
      push(`| — | — | — | — | — | ${cell(m.request, 70)} | ${isoTime(m.start)}（${relative(m.start, firstFrameAt)}） | ${m.end === null ? '未见结束' : isoTime(m.end)} | ${m.start !== null && m.end !== null ? seconds(m.end - m.start) : '—'} | ${m.elapsedMs === null ? '—' : `${m.elapsedMs} ms（${seconds(m.elapsedMs)}）`} | ${cell(`${m.outcome ?? '—'} / ${m.finish ?? '—'}`, 40)} | ${m.inputTokens ?? '—'}/${m.outputTokens ?? '—'}/${m.totalTokens ?? '—'} | 未能可靠归属窗口 |`)
    }
    if (!state.modelCalls.length && !decisionRows.length) push('| — | — | — | — | — | — | — | — | — | — | — | — | 无模型调用 |')
    push('')

    push('#### 动作、工具参数与提交回执')
    push('')
    push('> 这里仅展示本席/本角色的已捕获动作参数、简短提交说明与引擎回执，属于本机授权复盘材料；标记“仅本席”的提交理由不会出现在公开广播或全局时间线。不展示隐藏思维链、系统提示、凭据或任意工具输出正文。')
    push('')
    const actionItems = []
    for (const d of state.decisions) actionItems.push({ at: d.start, kind: '决策', windowId: d.windowId, text: `决策开始 ${d.decisionId ?? d.key}（${d.kind ?? ''}${d.hook ? `/${d.hook}` : ''}）`, end: d.end, aborted: d.aborted, attempted: d.attemptedSubmission })
    for (const tool of state.tools) actionItems.push({ at: tool.at, kind: '工具', windowId: tool.windowId, text: `${tool.tool} ${JSON.stringify(sanitizeStructured(tool.args, 'tool'))}` })
    for (const submit of state.submits) actionItems.push({ at: submit.at, kind: '提交', windowId: submit.windowId, text: `engine_submit ${submit.action ?? ''}（window ${submit.windowId ?? '—'}）` })
    for (const receipt of state.receipts) actionItems.push({ at: receipt.at, kind: '回执', windowId: receipt.windowId, text: `engine_receipt ok=${receipt.ok} replayed=${receipt.replayed ?? '—'}${receipt.code ? ` code=${receipt.code}` : ''}${receipt.issue ? ` issue=${receipt.issue}` : ''}` })
    for (const reason of state.decisionReasons) actionItems.push({ at: reason.at, kind: '决策说明（仅本席）', windowId: reason.windowId, text: `已记录决定说明${reason.candidateId ? `（选择 ${reason.candidateId}）` : ''}：${redactSensitiveText(reason.text)}` })
    actionItems.sort((a, b) => a.at - b.at)
    if (!actionItems.length) push('无动作记录。')
    for (const item of actionItems) {
      const extra = item.kind === '决策' && item.end !== null ? `；结束 ${isoTime(item.end)}（${relative(item.end, firstFrameAt)}），时长 ${seconds(item.end - item.at)}${item.aborted !== null ? `，aborted=${item.aborted}` : ''}${item.attempted !== null ? `，attemptedSubmission=${item.attempted}` : ''}` : ''
      push(`- **${isoTime(item.at)}（${relative(item.at, firstFrameAt)}）** · ${item.kind}${item.windowId ? ` · 窗口 ${item.windowId}` : ''}：${markdownEscape(item.text)}${extra}`)
    }
    push('')

    push('#### 该角色收到的工具输出（已捕获、去重）')
    push('')
    const actorOutputs = [...(toolOutputs.get(actor)?.values() ?? [])].sort((a, b) => a.firstAt - b.firstAt)
    if (!actorOutputs.length) push('无工具输出记录。')
    for (const item of actorOutputs) {
      const val = item.value
      push(`<details><summary>${cell(val.tool, 40)} · ${val.windowId ?? '—'} · ${isoTime(item.firstAt)}（${relative(item.firstAt, firstFrameAt)}）${val.toolError ? ' · toolError' : ''} · 捕获 ${item.count} 次</summary>`)
      push('')
      push(codeFence(summarizeToolOutput(val.text), 'text'))
      push('')
      push('</details>')
      push('')
    }
  }

  push('<a id="delivered-context"></a>')
  push('')
  push('## 已送达上下文（玩家本席 / 私密裁定者）')
  push('')
  push('> **来源说明：** 该归档中没有名为 `assistant.messages.snapshot` 的独立字段；实际可核对的是 `developer-events.jsonl` 中 `session_input` 携带的已送达材料。这里按角色分节：普通席位是“玩家本席”收到的合法上下文，`moderator` 是“私密裁定者/授权主持”的私密裁定材料（不是玩家视角，也不向玩家公开）。本导出器只提取白名单字段（messages、evidence、publicDialogue、publicHistory、recent、publicVoteHistory、openingKnowledge、skillResults、perceivedIdentity、identity、question、adjudication、window、rules），递归去掉隐藏推理、凭据/授权键和系统/开发者指令，不原样输出工具输出正文或 grimoire 原始状态。由于 `session_input` 在 12000 字处会截断，截断导致无法完整解析的字段不会补造。')
  push('')
  for (const actor of sortedActors) {
    const map = deliveredByActor.get(actor)
    const entries = [...(map?.values() ?? [])].sort((a, b) => a.value.field.localeCompare(b.value.field) || a.firstAt - b.firstAt)
    push(`<a id="context-${actor === 'moderator' ? 'moderator' : `seat-${actor}`}"></a>`)
    push('')
    push(`### ${actorMetaLabel(actor)}（${actor === 'moderator' ? '私密裁定者/授权主持' : '玩家本席'} · 已送达上下文）`)
    const ownPrivate = privateSorted.filter(item => (item.value.recipients ?? [item.value.seat]).map(String).includes(actor))
    if (ownPrivate.length) {
      push('')
      push(`该角色实际捕获到的私聊/裁定消息（${ownPrivate.length} 条）：`)
      push('')
      for (const item of ownPrivate) push(`- ${isoTime(item.value.at)}（${relative(item.value.at, firstFrameAt)}）· ${item.value.source}：${markdownEscape(item.value.text)}`)
    }
    push('')
    if (!entries.length) {
      push('该角色在可解析的 session_input 中没有白名单上下文；若原记录被 12000 字截断，其内容未完整保留。')
      push('')
      continue
    }
    const byField = new Map()
    for (const item of entries) {
      const field = item.value.field
      if (!byField.has(field)) byField.set(field, [])
      byField.get(field).push(item)
    }
    for (const [field, items] of byField) {
      push(`<details><summary>${field}（${items.length} 条去重）</summary>`)
      push('')
      for (const item of items) {
        const val = item.value.value
        const tag = `${isoTime(item.firstAt)}（${relative(item.firstAt, firstFrameAt)}）${item.windows?.size ? ` · 窗口 ${[...item.windows].join(', ')}` : ''}`
        if (field === 'evidence' || field === 'messages') {
          const ref = val.ref ? ` · ${val.ref}` : ''
          const audience = val.audience ? ` · 受众 ${val.audience}` : ''
          const source = val.source ? ` · 来源 ${typeof val.source === 'string' ? val.source : JSON.stringify(val.source)}` : ''
          const status = val.status ? ` · ${val.status}` : ''
          const text = typeof val.text === 'string' ? val.text : stableStringify(val)
          push(`- **${tag}**${ref}${audience}${source}${status}`)
          push('')
          push(codeFence(text, 'text'))
          push('')
        } else if (field === 'publicDialogue') {
          push(`- **${tag}**：${markdownEscape(val)}`)
        } else if (typeof val === 'string') {
          push(`- **${tag}**：${markdownEscape(val)}`)
        } else {
          push(`- **${tag}**：`)
          push('')
          push(codeFence(stableStringify(val), 'json'))
          push('')
        }
      }
      push('</details>')
      push('')
    }
  }

  push('## 手工核对节点（可选备注）')
  push('')
  if (options.notes && existsSync(options.notes)) {
    const notes = (await import('node:fs')).readFileSync(options.notes, 'utf8')
    push(`> 备注文件：\`${options.notes}\`（仅用于人工核对，不是通用导出器硬编码；已做基础脱敏，请勿放凭据/隐藏推理）。`)
    push('')
    push(sanitizeNotes(notes))
  } else {
    push('未提供 `--notes`。如需人工核对说明，显式传入 `--notes <file.md>`，或在本节手工粘贴脱敏说明。')
  }
  push('')

  push('## 归档统计与缺口')
  push('')
  push(`- 公开广播去重后 ${publicSorted.length} 条；其中玩家公聊正文 ${publicSorted.filter(x => x.value.type === 'chat.public').length} 条，公开主持 ${publicSorted.filter(x => x.value.type === 'host.speech').length} 条。`)
  push(`- 已捕获规则效果 ${effectsSorted.filter(x => x.value.kind !== 'rule.choice').length} 条，规则选择（视图侧）${effectsSorted.filter(x => x.value.kind === 'rule.choice').length} 条，私聊裁定消息 ${privateSorted.length} 条。`)
  push(`- 本归档共 ${totalModel.length} 个模型请求（已结束 ${completedModel.length}）；${totalModel.filter(m => m.end === null).length} 个未见结束。`)
  push(`- 公开主持原始模型输入和模型耗时未采集：归档没有 publicHost 的 session_input/model_started 事件，只有公开主持发言文本。`)
  push(`- “已送达上下文”中 moderator 对应私密裁定者/授权主持，不是玩家；普通席位对应玩家本席。`)
  push(`- 已捕获上下文会话 ${sessionCount} 次；其中 ${truncCount} 次在 12000 字处截断；这不代表所有输入都完整可见。`)
  push(`- 没有捕获到直接私聊玩家正文时，不应声称“未发生私聊”或“私聊流程通过”；只能说明本归档未见实际私聊记录。`)
  push('')

  writeFileSync(options.out, out.join('\n'), { encoding: 'utf8', mode: 0o600 })
  chmodSync(options.out, 0o600)
  console.log(`已生成 ${options.out}（${statSync(options.out).size} bytes，权限 0600）`)
}

run().catch(error => {
  console.error(error.stack || error.message)
  process.exit(1)
})
