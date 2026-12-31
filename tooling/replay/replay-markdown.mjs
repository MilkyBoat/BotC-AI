#!/usr/bin/env node
import { createReadStream, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { archiveModelUsage, legacyModelUsage, renderModelRequests, renderModelUsage } from './replay-model-usage.mjs'

const usage = '用法：pnpm replay:md <对局归档目录> [--out <回放.md>] [--notes <备注.md>]'
const hooks = {
  setup: '开局设置', firstNight: '首夜', night: '夜间', day: '白天', death: '死亡时', dawn: '天亮时', dayEnd: '白天结束',
  beforeDeath: '死亡前', afterDeath: '死亡后', nomination: '提名时', afterVote: '投票后', checkWin: '胜负条件检查',
}
const intents = {
  'open-nominations': '开启提名', 'nomination-turn': '决定是否提名或使用技能',
  'nomination-reason': '陈述提名理由', 'nomination-response': '回应提名',
  'ballot-intent': '决定提前投票意向', 'ballot-confirm': '确认投票',
}
const phases = { 'day.private': '私聊', 'day.poll': '轮询公聊', 'day.free': '自由交流', 'day.nomination': '提名阶段' }
const alignments = { good: '善良', evil: '邪恶' }
const statuses = { poisoned: '中毒', drunken: '醉酒', disabled: '能力失效', protected: '受到保护', suppressed: '能力受压制', abilityAfterDeath: '死后能力仍生效', apparentDead: '被视为死亡' }
const priorities = { period: 0, stage: 1, turn: 2, speech: 3, action: 4, 'after-speech': 5 }
const exposed = new Set(['phase', 'nomination-turn', 'nomination', 'nomination-reason', 'nomination-response', 'nomination-reason-skipped', 'nomination-response-skipped', 'nomination-reason-unsubmitted', 'nomination-response-unsubmitted', 'ballot-intent', 'ballot-opened', 'ballot-confirm', 'ballot-result', 'player-executed', 'player-died', 'player-revived', 'game-over'])
const gameText = { 'adjudicated-message': '说书人给出技能信息', 'opening-information': '开局信息', information: '收到技能信息', privateQuestion: '技能提问', publicClaim: '公开声明', publicGuess: '公开猜测', publicChoice: '公开选择' }
const credential = /^(authorization|cookie|set-cookie|api[_ -]?key|access[_ -]?token|refresh[_ -]?token|password|secret|reasoning(?:_content)?|thinking)\s*[:=]/i

function argumentsFor(args) {
  const [dir, ...rest] = args
  if (!dir || dir === '--help' || dir === '-h') return null
  const options = { dir: resolve(dir), out: join(resolve(dir), 'replay.md') }
  for (let i = 0; i < rest.length; i += 2) {
    const [flag, path] = rest.slice(i, i + 2)
    if (!['--out', '--notes'].includes(flag) || !path) throw new Error(usage)
    options[flag.slice(2)] = resolve(path)
  }
  return options
}

async function readLines(path, visit) {
  if (!existsSync(path)) return
  const lines = createInterface({ input: createReadStream(path), crlfDelay: Infinity })
  for await (const line of lines) if (line.trim()) visit(JSON.parse(line))
}

function readJson(path) {
  return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null
}

// 解析实际留存的完整消息；若末尾被截掉，则只读取完整的顶层字段。
function capturedFields(text) {
  if (typeof text !== 'string') return {}
  const start = text.indexOf('{')
  if (start === -1) return {}
  const json = text.slice(start)
  try { return JSON.parse(json) } catch { /* 只恢复可完整解析的字段 */ }
  let depth = 0, quoted = false, escaped = false
  const fields = {}
  let from = 1
  for (let i = 0; i < json.length; i++) {
    const ch = json[i]
    if (quoted) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') quoted = false
    } else if (ch === '"') quoted = true
    else if (ch === '{' || ch === '[') depth++
    else if (ch === '}' || ch === ']') depth--
    else if (ch === ',' && depth === 1) {
      try { Object.assign(fields, JSON.parse(`{${json.slice(from, i)}}`)) } catch { /* 跳过残缺字段 */ }
      from = i + 1
    }
  }
  try { Object.assign(fields, JSON.parse(`{${json.slice(from)}}`)) } catch { /* 末尾不完整 */ }
  return fields
}

// 正文只接受文本；内嵌对象也只允许少数明确的游戏字段，绝不打印整个对象。
function replaceObjects(source, replace) {
  let output = '', cursor = 0
  for (const marker of source.matchAll(/[\[{]\s*(?=[\[\{"\d-]|true\b|false\b|null\b)/g)) {
    const start = marker.index
    if (start < cursor) continue
    let i = start, depth = 0, quoted = false, escaped = false
    for (; i < source.length; i++) {
      const c = source[i]
      if (quoted) {
        if (escaped) escaped = false
        else if (c === '\\') escaped = true
        else if (c === '"') quoted = false
      } else if (c === '"') quoted = true
      else if (c === '{' || c === '[') depth++
      else if ((c === '}' || c === ']') && --depth === 0) break
    }
    output += source.slice(cursor, start)
    try { output += replace(JSON.parse(source.slice(start, i + 1))) } catch { /* 不显示残缺的结构化内容 */ }
    cursor = i + 1
  }
  return output + source.slice(cursor)
}

function readableText(value, roleNames, depth = 0) {
  if (typeof value !== 'string' || depth > 2) return ''
  const source = value.replace(/<think>[\s\S]*?(?:<\/think>|$)/gi, '').replace(/```[\s\S]*?```|~~~[\s\S]*?~~~/g, '')
    .split(/\r?\n/).filter(line => !credential.test(line.trim())).join(' ')
  return replaceObjects(source, item => {
    if (typeof item.distance === 'number') return `距离为 ${item.distance}`
    return readableText(item.text ?? item.message ?? item.question ?? item.answer, roleNames, depth + 1)
  })
    .replace(/(?:authorization|cookie|set-cookie|api[_-]?key|access[_-]?token|refresh[_-]?token|password|secret|reasoning_content)\s*[:=].*$/i, '')
    .replace(/\bBearer\s+[\w.~+\/=-]+|\bsk-[\w-]{8,}\b/gi, '')
    .replace(/\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/gi, '')
    .replace(/\b(?:ballot|mechanism)-[\w-]+\b|\b\d{13}\b/g, '')
    .replace(/([（(])(\d+_\d+)([）)])/g, (all, left, id, right, at, line) => {
      const name = roleNames[id]
      return name && !line.slice(0, at).endsWith(name) ? `${left}${name}${right}` : ''
    })
    .replace(/\b\d+_\d+\b/g, id => roleNames[id] ?? '')
    .replace(/（\s*）|\(\s*\)/g, '')
    .replace(/\s+/g, ' ').trim()
}

const clock = new Intl.DateTimeFormat('en-GB', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' })
const zone = clock.resolvedOptions().timeZone
function timeParts(at) {
  if (!Number.isFinite(at)) return null
  return Object.fromEntries(clock.formatToParts(at).map(({ type, value }) => [type, value]))
}
function dateTime(at) {
  const t = timeParts(at)
  return t ? `${t.year} 年 ${Number(t.month)} 月 ${Number(t.day)} 日 ${t.hour}:${t.minute}:${t.second}` : '不详'
}
function shortTime(at, base) {
  const t = timeParts(at), b = timeParts(base)
  if (!t) return '—'
  return `${b && t.day === b.day && t.month === b.month && t.year === b.year ? '' : `${t.year}-${t.month}-${t.day} `}${t.hour}:${t.minute}:${t.second}`
}
function duration(start, end, approximate = false) {
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return '—'
  const seconds = Math.round((end - start) / 100) / 10
  if (seconds === 0 && end > start) return '不到 0.1 秒'
  const minutes = Math.floor(seconds / 60)
  const remainder = Math.round((seconds - minutes * 60) * 10) / 10
  return `${approximate ? '约 ' : ''}${minutes ? `${minutes} 分 ` : ''}${remainder} 秒`
}

const seatLabel = n => Number.isInteger(Number(n)) && Number(n) > 0 ? `${Number(n)} 号` : '未知席位'
const stageLabel = d => d.kind === 'day.free' && d.legacy ? '自由交流' : d.kind === 'day.free' ? '自由公聊' : phases[d.kind]
const actorLabel = who => who === 'moderator' ? '说书人（私下裁定）' : who === 'publicHost' ? '说书人（公开主持）' : seatLabel(who)
const knownRole = (names, id) => names[id] ?? '角色不详'
const winnerLabel = winner => alignments[winner] ? `${alignments[winner]}阵营获胜` : ''
const esc = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/[|[\]`]/g, ch => `\\${ch}`).replace(/\n/g, ' ')
const short = (s, max = 180) => s.length > max ? `${s.slice(0, max - 1)}…` : s

async function loadReplay(dir) {
  const views = join(dir, 'views-and-events.jsonl'), dev = join(dir, 'developer-events.jsonl'), usage = join(dir, 'model-usage.jsonl')
  if (![views, dev, usage].some(path => existsSync(path))) throw new Error('找不到该局的回放或模型记录。')
  const summary = readJson(join(dir, 'summary.json')) ?? {}
  const roleNames = {}, members = new Map(), events = new Map(), windows = new Map(), books = []
  const boundaries = new Set()
  let start, end, lastBookKey, lastBookAt, title, roomId = summary.roomId
  // 同一条消息可来自多个视角；重复发生的规则事件不能跨轮合并。
  function record(key, event, viewer) {
    const item = events.get(key)
    if (item) {
      item.audience.add(viewer)
      item.at = Math.min(item.at, event.at)
    } else events.set(key, { ...event, audience: new Set([viewer]) })
  }
  await readLines(views, frame => {
    if (Number.isFinite(frame.capturedAt)) {
      start = Math.min(start ?? frame.capturedAt, frame.capturedAt)
      end = Math.max(end ?? frame.capturedAt, frame.capturedAt)
    }
    if (typeof frame.syntheticBoundary === 'string') boundaries.add(frame.syntheticBoundary)
    if (frame.unknownTime?.reason) boundaries.add(frame.unknownTime.reason)
    if (typeof frame.receiptBoundary === 'string') boundaries.add(frame.receiptBoundary)
    for (const [viewer, view] of Object.entries(frame.viewers ?? {})) {
      const snap = view.snapshot
      const observed = view.receivedAt ?? frame.capturedAt
      if (view.timeBoundary?.reason) boundaries.add(view.timeBoundary.reason)
      if (typeof view.receiptBoundary === 'string') boundaries.add(view.receiptBoundary)
      const timeUnknown = frame.unknownTime?.reason === 'missing-event-time' || view.timeBoundary?.reason === 'missing-event-time'
      if (snap) {
        title ??= snap.title
        roomId ??= snap.roomId
        Object.assign(roleNames, snap.roleNames)
        for (const member of snap.members ?? []) members.set(member.seat, member)
        for (const w of snap.windows ?? snap.rule?.windows ?? []) if (w.id) windows.set(w.id, w)
        const book = viewer === 'moderator' ? (snap.grimoire ?? snap.rule?.grimoire) : null
        if (Array.isArray(book?.players) && book.players.length && Number.isFinite(observed)) {
          const key = JSON.stringify(book.players)
          if (key !== lastBookKey) books.push({ at: observed, players: book.players })
          lastBookKey = key
          lastBookAt = observed
        }
      }
      const seen = new Map()
      for (const { channel, data: d } of view.newEvents ?? []) {
        if (!d) continue
        if (['table', 'table-message', 'host-speech'].includes(channel)) {
          const at = d.at ?? observed
          if (!Number.isFinite(at)) continue
          record(`桌面:${JSON.stringify(d)}`, { kind: d.kind, data: d, at, frame: frame.capturedAt, approximate: d.at == null, ...(timeUnknown ? { unknownTime: true } : {}) }, viewer)
        } else if (channel === 'rule' && d.type === 'rule.effect' && Number.isFinite(observed)) {
          const phaseAt = d.kind === 'phase' && Number.isFinite(d.data?.dayStartAt) ? d.data.dayStartAt : undefined
          const at = phaseAt ?? observed
          const signature = JSON.stringify([d.kind, d.data])
          const occurrence = (seen.get(signature) ?? 0) + 1
          seen.set(signature, occurrence)
          record(`规则:${frame.poll ?? frame.capturedAt}:${signature}:${occurrence}`, { kind: d.kind, data: d.data, at, frame: frame.capturedAt, approximate: phaseAt !== at, ...(timeUnknown ? { unknownTime: true } : {}) }, viewer)
          if (d.kind === 'identity' && d.data?.name && d.data?.roleId) roleNames[d.data.roleId] ??= d.data.name
        } else if (channel === 'rule' && d.type === 'rule.choice' && d.window?.id && Number.isFinite(d.at)) {
          windows.set(d.window.id, d.window)
          record(`选择:${d.window.id}:${d.at}`, { kind: 'choice', data: d, at: d.at, approximate: false }, viewer)
        }
      }
    }
  })
  const decisions = new Map(), contexts = new Map(), current = new Map(), legacy = new Map(), archived = new Map()
  let firstDev, lastDev
  await readLines(dev, ({ event: e, actor }) => {
    if (!e) return
    const at = Date.parse(e.at), who = String(actor ?? e.actor)
    if (!Number.isFinite(at)) return
    legacyModelUsage(legacy, who, e)
    firstDev = Math.min(firstDev ?? at, at)
    lastDev = Math.max(lastDev ?? at, at)
    const detail = e.details ?? {}, activeKey = `${who}:${e.windowId}`
    if (e.event === 'decision_started') {
      const id = e.decisionId ?? `${activeKey}:${at}`
      const decision = { who, windowId: e.windowId, start: at, kind: detail.kind, hook: detail.hook, notes: [], failed: false }
      decisions.set(id, decision)
      current.set(activeKey, decision)
    }
    const decision = decisions.get(e.decisionId) ?? current.get(activeKey)
    if (e.event === 'decision_ended' && decision) decision.end = at
    if (e.event === 'engine_receipt' && decision) {
      if (detail.ok && !detail.replayed) decision.accepted ??= at
      if (detail.ok === false) decision.failed = true
    }
    if (e.event === 'decision_reason' && decision && e.content?.kind === 'assistant') decision.notes.push(e.content.text)
    if (e.event === 'session_input' && e.content?.kind === 'input') {
      const fields = capturedFields(e.content.text)
      if (fields.perceivedIdentity?.roleId && fields.perceivedIdentity.name) roleNames[fields.perceivedIdentity.roleId] ??= fields.perceivedIdentity.name
      for (const card of fields.book?.roleCards ?? []) if (card.roleId && card.name) roleNames[card.roleId] ??= card.name
      if (decision) {
        decision.intent ??= fields.intent
        decision.adjudication ??= fields.adjudication ?? fields.window
        decision.question ??= fields.question
      }
      if (!contexts.has(who)) contexts.set(who, [])
      const { evidence, skillResults, messages } = fields
      contexts.get(who).push({ at, fields: { evidence, skillResults, messages } })
    }
  })
  await readLines(usage, record => archiveModelUsage(archived, record))
  return { summary, roleNames, members, events: [...events.values()].sort((a, b) => a.at - b.at), windows, decisions: [...decisions.values()], contexts, books, lastBookAt, start: start ?? firstDev, end: end ?? lastDev, title, roomId, legacy, archived, boundaries }
}

function viewScope(event) {
  const seen = [...event.audience]
  if (exposed.has(event.kind) || seen.includes('publicHost')) return '全桌'
  const seats = seen.filter(name => /^seat\d+$/.test(name)).map(name => Number(name.slice(4))).sort((a, b) => a - b)
  const parts = [...seats.map(seatLabel), ...(seen.includes('moderator') ? ['说书人'] : [])]
  return parts.length > 1 ? `仅 ${parts.join('、')}` : parts[0] ? `仅${parts[0] === '说书人' ? '' : ' '}${parts[0]}` : '可见范围不详'
}

function renderReplay(replay, notes) {
  const { summary, roleNames, members, events, windows, decisions, contexts, books, lastBookAt, start, end, title } = replay
  const text = s => readableText(s, roleNames)
  const role = id => knownRole(roleNames, id)
  const total = (first, last, approx) => duration(first, last, approx)
  const firstBook = books[0], lastBook = books.at(-1)
  const rows = [], periods = [], stages = [], speechTurns = new Map(), questions = new Map(), publicRounds = new Set()
  const selected = new Map(events.filter(e => e.kind === 'choice').map(e => [e.data.window.id, e]))
  const ruling = new Map(events.filter(e => e.kind === 'adjudication-applied' && e.data?.windowId).map(e => [e.data.windowId, e]))
  const decisionByWindow = new Map(decisions.map(d => [d.windowId, d]))
  const rulingDecisions = new Map(decisions.filter(d => d.kind === 'adjudication').map(d => [d.windowId, d]))
  const choices = [...selected.values()]
  // 优先使用匹配的提交时刻，避免同一份视图里的一串事件被误排在聊天之后。
  const matchChoice = (event, who, intent, candidate) => choices
    .filter(c => c.data.window.actor === who && c.data.window.intent === intent &&
      (candidate === undefined || String(c.data.candidateId) === String(candidate)) && Math.abs(event.at - c.at) <= 1500)
    .sort((a, b) => Math.abs(event.at - a.at) - Math.abs(event.at - b.at))[0]
  const stageEvents = events.filter(e => Object.hasOwn(phases, e.kind))
  const speechBegins = events.filter(e => e.kind === 'speech.turn')
  const stageName = e => stageLabel({ kind: e.kind, legacy: !stageEvents.some(s => s.kind === 'day.poll' && s.data.day === e.data.day) })
  const pending = new Set(rulingDecisions.keys())
  const row = (at, order, scope, what, time = '—', unknownTime = false) => {
    if (Number.isFinite(at) && what) rows.push({ at, order: priorities[order], scope, what, time, ...(unknownTime ? { unknownTime: true } : {}) })
  }
  const quote = s => s ? `：「${s}」` : ''
  const seats = ns => Array.isArray(ns) ? ns.filter(n => Number.isInteger(n)).map(seatLabel).join('、') : ''
  const step = (hook, n, id) => {
    const source = Number(n) > 0 ? `${seatLabel(n)}${id ? `（${role(id)}）` : ''}` : ''
    if (hook === 'checkWin') return `检查胜负条件${source ? `：${source}` : ''}`
    return source ? `处理 ${source}的技能（${hooks[hook] ?? '规则触发'}）` : `处理${hooks[hook] ?? '当次'}裁定`
  }
  function choiceLabel(value, seatChoice = false) {
    if (value == null) return '未作选择'
    if (roleNames[value]) return role(value)
    if (seatChoice && /^\d{1,2}$/.test(String(value))) return seatLabel(value)
    if (typeof value !== 'string') return String(value)
    return /[\p{Script=Han}]/u.test(value) ? text(value) : ''
  }
  function timingOf(d) {
    // 成功提交可能一到就推进；不把随后取消的模型工作算进该动作耗时。
    const stop = d.accepted ?? d.end
    return stop == null ? '未记录结束' : total(d.start, stop)
  }
  function rulingAction(op) {
    const target = seatLabel(op.target)
    switch (op.op) {
      case 'mark': return `给 ${target}放置「${text(op.label) || '技能'}」标记`
      case 'effect': return statuses[op.status] ? `${target}${statuses[op.status]}` : ''
      case 'ability': return op.roleId ? `让 ${target} 获得${role(op.roleId)}的能力` : `移除 ${target} 额外获得的能力`
      case 'role': return `把 ${target} 的角色改为${role(op.roleId)}`
      case 'alignment': return alignments[op.alignment] ? `把 ${target} 改为${alignments[op.alignment]}阵营` : ''
      case 'perceived': return op.roleId ? `让 ${target} 得知自己是${role(op.roleId)}` : ''
      case 'kill': return `令 ${target} 死亡`
      case 'revive': return `让 ${target} 复活`
      case 'death': return op.prevent ? `阻止 ${target} 死亡` : `不阻止 ${target} 死亡`
      case 'vote': return `${target} 的票${op.counts ? '计入' : '不计入'}结果`
      case 'nomination': return op.cancel ? '取消本次提名' : '保留本次提名'
      case 'holdWin': return op.hold ? '暂缓宣告游戏结束' : '解除延迟结算'
      case 'win': return winnerLabel(op.winner)
      case 'ask': return `向 ${target} 提问，等待回答`
      case 'message': return `发送技能信息${seats(op.audience) ? `给 ${seats(op.audience)}` : ''}`
      default: return ''
    }
  }

  const knownConversationText = new Set()
  const allAdjudicatedMessages = events.filter(e => e.kind === 'adjudicated-message')
  let openBallot, pendingNomination
  const answers = events.filter(e => e.kind === 'ability-answer')
  for (const e of events) {
    const { kind, data: d } = e
    let { at } = e
    const { approximate } = e
    let chosen
    let order = 'action', scope = viewScope(e), what = '', elapsed = '—'
    if (kind === 'phase' && d?.day > 0) {
      const name = d.phase === 'night' ? `第 ${d.day} 夜` : d.phase === 'day' ? `第 ${d.day} 天` : ''
      if (d.phase === 'day' && approximate) {
        const first = [...stageEvents, ...speechBegins].filter(s => s.data.day === d.day && s.frame === e.frame).sort((a, b) => a.at - b.at)[0]
        if (first) at = Math.min(at, first.at)
      }
      if (name) periods.push({ at, order: priorities.period, name, approximate, ...(e.unknownTime ? { unknownTime: true } : {}) })
      continue
    }
    if (Object.hasOwn(phases, kind)) {
      stages.push({ at, kind, name: stageName(e), day: d.day, approx: false })
      continue
    }
    if (kind === 'speech.turn') {
      speechTurns.set(d.seat, at)
      if (!publicRounds.has(d.day) && !stageEvents.some(s => s.kind === 'day.poll' && s.data.day === d.day)) stages.push({ at, kind: 'speech-round', name: '轮询公聊', day: d.day })
      publicRounds.add(d.day)
      continue
    }
    if (kind === 'speech.done' || kind === 'identity' || d == null) continue
    if (kind === 'chat.public') {
      what = `${seatLabel(d.from)} 公聊${quote(text(d.text))}`; scope = '全桌'; order = 'speech'
      if (speechTurns.has(d.from)) { elapsed = total(speechTurns.get(d.from), at); speechTurns.delete(d.from) }
    } else if (kind === 'chat.private') {
      what = `${seatLabel(d.from)} 私聊 ${seatLabel(d.to)}${quote(text(d.text))}`; scope = '仅收发双方'; order = 'speech'
    } else if (kind === 'host.speech') {
      what = `说书人公开播报${quote(text(d.text))}`; scope = '全桌'; order = 'speech'
    } else if (kind === 'speech.skip' || kind === 'speech.timeout' || kind === 'speech.unsubmitted') {
      what = `${seatLabel(d.seat)} ${kind === 'speech.skip' ? '跳过本轮公聊' : '本轮未发言'}`; scope = '全桌'
      elapsed = total(speechTurns.get(d.seat), at); speechTurns.delete(d.seat)
    } else if (kind === 'chat.end') {
      what = `${seatLabel(d.seat)} 结束自己的${d.stage === 'private' ? '私聊' : '公聊'}`
    } else if (kind === 'nomination.skip' || kind === 'nomination.timeout' || kind === 'nomination.unsubmitted') {
      if (d.phase && d.phase !== 'nomination') continue // 陈述与回应的公开事件已单独记录。
      what = `${seatLabel(d.seat)} ${kind === 'nomination.skip' ? '放弃提名' : '本轮未提名'}`; scope = '全桌'
      chosen = matchChoice(e, d.seat, 'nomination-turn', '跳过提名')
    } else if (kind === 'nomination-turn') { what = `轮到 ${seatLabel(d.actor)} 提名`; order = 'turn' }
    else if (kind === 'nomination') {
      chosen = matchChoice(e, d.actor, 'nomination-turn', d.target)
      what = `${seatLabel(d.actor)} 提名 ${seatLabel(d.target)}`; pendingNomination = { ...d, at: chosen?.at ?? at }; openBallot = null
    }
    else if (kind.startsWith('nomination-reason') || kind.startsWith('nomination-response')) {
      const response = kind.startsWith('nomination-response')
      const label = response ? '回应提名' : '陈述提名理由'
      chosen = matchChoice(e, d.actor, response ? 'nomination-response' : 'nomination-reason')
      what = `${seatLabel(d.actor)} ${kind.endsWith('skipped') ? '选择不' : kind.endsWith('unsubmitted') ? '未' : ''}${label}${quote(text(d.text))}`
    } else if (kind === 'ballot-intent') {
      chosen = matchChoice(e, d.seat, 'ballot-intent', d.choice)
      what = `${seatLabel(d.seat)} 提前表示${choiceLabel(d.choice)}处决 ${seatLabel(d.target)}（尚未计票）`
    } else if (kind === 'ballot-opened') {
      what = `开始逐席确认是否处决 ${seatLabel(d.player ?? d.target)}`; openBallot = at
    } else if (kind === 'ballot-confirm') {
      chosen = matchChoice(e, d.seat, 'ballot-confirm', d.choice)
      what = `${seatLabel(d.seat)} ${d.choice ? `确认${choiceLabel(d.choice)}处决 ${seatLabel(d.target)}` : '没有提交选票'}`
    } else if (kind === 'ballot-result') {
      const result = { highest: '暂列最高票，成为待处决人选', tied: '最高票打平', lower: '未超过当前最高票', 'below-threshold': '未达处决门槛' }[d.status]
      what = `${seatLabel(d.player)} 获 ${d.votes} 票${Number.isInteger(d.threshold) ? `（门槛 ${d.threshold} 票）` : ''}${result ? `，${result}` : ''}`
      elapsed = openBallot != null ? `计票${total(openBallot, at, true)}` : '—'
      if (pendingNomination?.target === d.player) {
        elapsed = `${elapsed === '—' ? '' : `${elapsed}；`}本次提名${total(pendingNomination.at, at, true)}`
      }
      openBallot = pendingNomination = null
    } else if (kind === 'player-executed') what = `${seatLabel(d.player)} 上处决台`
    else if (kind === 'player-died') {
      const cause = { execution: '处决', night: '夜间', ability: '技能', demon: '恶魔袭击' }[d.cause]
      what = `${seatLabel(d.player)} 死亡${cause ? `（${cause}）` : ''}`
    } else if (kind === 'player-revived') what = `${seatLabel(d.player ?? d.target)} 复活`
    else if (kind === 'game-over') what = winnerLabel(d.winner) || '对局结束'
    else if (kind === 'evil-team') {
      if (scope === '仅说书人' && events.some(other => other !== e && other.kind === kind && other.frame === e.frame && [...other.audience].some(name => /^seat\d+$/.test(name)) && JSON.stringify(other.data) === JSON.stringify(d))) continue
      what = ['说书人告知开局队友', ...(seats(d.demons) ? [`恶魔是 ${seats(d.demons)}`] : []), ...(seats(d.minions) ? [`爪牙是 ${seats(d.minions)}`] : [])].join('；')
    } else if (kind === 'evil-bluffs' && Array.isArray(d)) what = `说书人给出不在场身份：${d.map(role).join('、')}`
    else if (kind === 'clockmaker' && Number.isInteger(d.distance)) what = `说书人给出钟表匠的首夜信息：距离为 ${d.distance}`
    else if (kind === 'ability-question') {
      const target = [...e.audience].find(name => /^seat\d+$/.test(name))?.slice(4)
      if (target) questions.set(Number(target), at)
      order = 'speech'; what = `说书人${target ? `向 ${seatLabel(target)}` : ''}提问${quote(text(d.text))}`
    } else if (kind === 'ability-answer') {
      order = 'speech'; const answer = choiceLabel(d.answer, true)
      what = `${seatLabel(d.target)} ${answer ? `回答说书人${quote(answer)}` : '未作技能回答'}`
      elapsed = total(questions.get(d.target), at, true); questions.delete(d.target)
    } else if (kind === 'adjudication-applied') {
      const decision = rulingDecisions.get(d.windowId)
      at = decision?.accepted ?? at
      pending.delete(d.windowId)
      const actions = (d.tools ?? []).map(rulingAction).filter(Boolean)
      scope = '仅说书人'
      what = `说书人${step(d.hook, d.sourceSeat, d.roleId)}${actions.length ? `：${actions.join('；')}` : '，未追加操作'}`
      elapsed = decision ? timingOf(decision) : '—'
      // 没有收件视角时只说明说书人发出了消息，不冒充已送达；有收件记录则保留原话。
      for (const op of d.tools ?? []) if (op.op === 'message' && text(op.text) && !allAdjudicatedMessages.some(msg =>
        msg.data?.text === op.text && Math.abs(msg.at - at) < 2000 && (op.audience === 'public' ? msg.audience.has('publicHost') : op.audience?.some(n => msg.audience.has(`seat${n}`))))) {
        const recipients = seats(op.audience)
        if (recipients || op.audience === 'public') row(at, 'speech', op.audience === 'public' ? '全桌' : `仅 ${recipients}，未见收件记录`, `说书人发送技能信息${quote(text(op.text))}`)
      }
    } else if (kind === 'choice') {
      const w = d.window
      if (['ballot-intent', 'ballot-confirm', 'nomination-reason', 'nomination-response', 'open-nominations'].includes(w.intent)) continue
      if (d.candidateId === '跳过提名' || (w.intent === 'nomination-turn' && d.candidateId !== '发动技能')) continue
      if (d.candidateId == null) continue
      if (answers.some(a => a.data.target === w.actor && String(a.data.answer) === String(d.candidateId) && a.at >= at && a.at - at <= 1500)) continue
      if (w.actor === 'moderator' && w.candidates?.every(c => /^\d+$/.test(c.id))) continue // 数字信息以实际发给玩家的结果为准。
      const decision = decisionByWindow.get(w.id)
      if (decision) elapsed = timingOf(decision)
      const choice = choiceLabel(w.candidates?.find(c => c.id === d.candidateId)?.label ?? d.candidateId, true)
      if (!choice) continue
      const who = w.actor === 'moderator' ? '说书人' : seatLabel(w.actor)
      const sourceRole = books.findLast(book => book.at <= at)?.players.find(p => p.seat === w.actor)?.roleId
      what = `${who} ${choice === '发动技能' ? `发动${sourceRole ? role(sourceRole) : '自己的'}技能` : `选择「${choice}」`}`
      scope = viewScope(e)
    } else if (kind === 'dreamer') what = `说书人给出筑梦师的信息：${seatLabel(d.player)}可能是${role(d.goodRole)}或${role(d.evilRole)}`
    else if (kind === 'twin-identity') what = `说书人告知对立双子：${seatLabel(d.player)}是${role(d.roleId)}`
    else if (kind === 'mathematician' && Number.isInteger(d.count)) what = `说书人告知数学家：有 ${d.count} 名玩家的能力受到其他能力影响而异常`
    else if (kind === 'oracle' && Number.isInteger(d.evilDead)) what = `说书人告知神谕者：已有 ${d.evilDead} 名邪恶玩家死亡`
    else if (kind === 'flowergirl' && typeof d.demonVoted === 'boolean') what = `说书人告知卖花女孩：恶魔${d.demonVoted ? '投了票' : '没有投票'}`
    else if (kind === 'townCrier' && typeof d.minionNominated === 'boolean') what = `说书人告知城镇公告员：${d.minionNominated ? '有爪牙发起过提名' : '没有爪牙发起提名'}`
    else if (kind === 'jugglerCount' && Number.isInteger(d)) what = `说书人告知杂耍艺人：猜对 ${d} 次`
    else if (kind === 'savant' && Array.isArray(d.statements)) what = `说书人给出博学者的信息${quote(d.statements.map(text).filter(Boolean).join('；'))}`
    else if (kind === 'seamstress' && typeof d.sameAlignment === 'boolean') what = `说书人告知女裁缝：${seats(d.targets)}${d.sameAlignment ? '同阵营' : '不同阵营'}`
    else if (kind === 'artistAnswer') what = `说书人回答艺术家${quote(choiceLabel(d))}`
    else if (kind === 'madness' && d.roleId) what = `受${role(d.source)}影响，需要假装自己是${role(d.roleId)}`
    else if (Object.hasOwn(gameText, kind)) {
      const detail = text(d.text ?? d.message ?? d.question ?? d.answer ?? (typeof d === 'string' ? d : ''))
      if (detail) what = `${gameText[kind]}${quote(detail)}`
    }
    if (chosen) {
      const decision = decisionByWindow.get(chosen.data.window.id)
      if (decision) elapsed = timingOf(decision)
      // 同一个视图包内的其他规则事件没有准确时间，保留归档顺序。
    }
    if (what) {
      for (const value of [d.text, d.message, d.question, d.answer]) if (text(value)) knownConversationText.add(text(value))
      row(at, order, scope, what, elapsed, e.unknownTime === true)
    }
    if (kind === 'game-over') stages.push({ at, kind, name: '' })
  }

  // 用本次裁定的起止记录，而不是两条相邻消息之间的空档作为耗时。
  for (const id of pending) {
    const d = rulingDecisions.get(id)
    const w = windows.get(id)?.adjudication ?? d.adjudication ?? {}
    row(d.start, 'action', '仅说书人', `说书人开始${step(w.hook ?? d.hook, w.seat, w.roleId)}${d.accepted ? '（已提交，未见裁定结果）' : ''}`, timingOf(d))
  }

  for (let i = 0; i < periods.length; i++) {
    const p = periods[i]
    const next = periods[i + 1]
    if (p.unknownTime) { p.name += ' · 发生时刻未知'; continue }
    const finish = next?.at ?? events.find(e => e.kind === 'game-over' && e.at >= p.at)?.at
    p.name += finish != null ? ` · ${total(p.at, finish, p.approximate || next?.approximate)}` :
      Number.isFinite(end) && end > p.at ? ` · 已记录 ${total(p.at, end)}` : ''
  }
  stages.sort((a, b) => a.at - b.at)
  for (const [i, s] of stages.entries()) {
    if (!s.name) continue
    const nextPeriod = periods.find(p => p.at > s.at)?.at
    const next = stages[i + 1]?.at
    const stop = Math.min(nextPeriod ?? Infinity, next ?? Infinity)
    const time = Number.isFinite(stop) ? total(s.at, stop, nextPeriod === stop) :
      Number.isFinite(end) && end > s.at ? `已记录 ${total(s.at, end)}` : '—'
    row(s.at, s.kind === 'day.free' && s.name === '自由交流' ? 'after-speech' : 'stage', '全桌', `进入${s.name}`, time)
  }

  for (let i = 1; i < books.length; i++) {
    const before = new Map(books[i - 1].players.map(p => [p.seat, p]))
    for (const p of books[i].players) {
      const old = before.get(p.seat)
      if (!old) continue
      const changes = []
      if (old.roleId !== p.roleId) changes.push(`真实角色从${role(old.roleId)}变为${role(p.roleId)}`)
      if (old.alignment !== p.alignment && alignments[p.alignment]) changes.push(`阵营变为${alignments[p.alignment]}`)
      if (old.perceived !== p.perceived && p.perceived) changes.push(`获知的身份变为${role(p.perceived)}`)
      if (old.ability !== p.ability) changes.push(p.ability ? `获得${role(p.ability)}的能力` : '失去额外获得的能力')
      if (changes.length) row(books[i].at, 'action', '魔典（说书人）', `${seatLabel(p.seat)} ${changes.join('；')}`)
    }
  }

  const endGame = events.findLast(e => e.kind === 'game-over')?.data ?? summary.gameOver
  const outcome = winnerLabel(endGame?.winner ?? endGame) || (endGame ? '对局已结束，胜方不详' : '记录结束时未见对局结束')
  const script = summary.script && basename(summary.script, '.json').replace(/^#/, '')
  const lines = [`# ${esc(text(title) || text(script) || '对局')} · 对局回顾`, '',
    '> 仅限本机授权复盘。魔典与私聊包含未公开信息，不代表其他玩家当时知道这些内容。', '',
    `- **记录时间：** ${dateTime(start)} 至 ${dateTime(end)}（${zone === 'Asia/Shanghai' ? '北京时间' : zone}）`,
    `- **记录时长：** ${total(start, end)}${summary.players ?? members.size ? ` · **人数：** ${summary.players ?? members.size} 人` : ''}`,
    `- **结果：** ${outcome}`, '',
    ...(replay.boundaries?.size ? [
      '> **记录边界：** 以下归档由已写入记录整理，不代表玩家或主持当时真的收到或读到。' +
      [...replay.boundaries].map(code => ({
        'record-write-not-viewer-receipt': '标为写入时刻的帧只表示服务端写入，未证明对应席位当时已收到。',
        'authoritative-write-not-viewer-read': '权威记录已写入，不等于玩家已读。',
        'missing-event-time': '部分事件没有自带发生时间，按写入或导出记录保留，标为时刻未知，不补成精确时间。',
        'export-snapshot-not-received-events': '导出快照不是某次实际推送，也不代表玩家收到。',
      }[code] ?? `其他边界：${code}`)).join(''), ''
    ] : []),
    '## 魔典', '']
  const push = (...items) => lines.push(...items)
  if (!firstBook) push('没有留存说书人的魔典，无法确认各席的真实身份；不把玩家公开自称当作真实角色。', '')
  else {
    push(`开局一栏使用最早留存的魔典（${shortTime(firstBook.at, start)}）；最后一栏截至 ${shortTime(lastBookAt, start)}。`, '',
      '| 座位 | 玩家 | 开局真实角色 | 开局阵营 | 结束记录时 |', '| --- | --- | --- | --- | --- |')
    const lastBySeat = new Map(lastBook.players.map(p => [p.seat, p]))
    for (const p of [...firstBook.players].sort((a, b) => a.seat - b.seat)) {
      const m = members.get(p.seat), last = lastBySeat.get(p.seat), endState = []
      if (last) {
        endState.push(last.alive === false ? '已死亡' : last.alive === true ? '存活' : '生死不详')
        if (last.roleId !== p.roleId) endState.push(`现为${role(last.roleId)}`)
        if (last.alignment !== p.alignment) endState.push(alignments[last.alignment] ?? '阵营不详')
        if (last.perceived && last.perceived !== last.roleId) endState.push(`本人以为是${role(last.perceived)}`)
        if (last.ability) endState.push(`另有${role(last.ability)}的能力`)
        for (const status of last.statuses ?? []) if (statuses[status]) endState.push(statuses[status])
      }
      const perceived = p.perceived && p.perceived !== p.roleId ? `（本人以为是${role(p.perceived)}）` : ''
      push(`| ${seatLabel(p.seat)} | ${esc(text(m?.name)) || '—'} | ${esc(role(p.roleId) + perceived)} | ${alignments[p.alignment] ?? '不详'} | ${esc(endState.join('；') || '不详')} |`)
    }
    push('')
  }
  push(...renderModelUsage({ archived: replay.archived, legacy: replay.legacy, roomId: replay.roomId, actorLabel }))
  const windowName = id => {
    const decision = decisions.find(d => d.windowId === id)
    const data = ruling.get(id)?.data
    const info = data ?? windows.get(id)?.adjudication ?? decision
    if (!info) return '已记录'
    if (info.kind === 'conversation' || decision?.kind === 'conversation') return '发言或交流'
    if (info.intent) return intents[info.intent] ?? (/^ballot-/.test(id) ? '投票' : '规则选择')
    if (info.hook !== undefined || info.roleId || info.seat !== undefined || info.sourceSeat !== undefined) return step(info.hook ?? decision.hook, info.sourceSeat ?? info.seat, info.roleId)
    if (decision) return '作出技能或规则选择'
    return '已记录'
  }
  push(...renderModelRequests({ archived: replay.archived, legacy: replay.legacy, roomId: replay.roomId, actorLabel,
    timeLabel: at => shortTime(at, start), windowLabel: windowName }))
  push('## 全局时间线', '', '公聊、私聊、技能交流和规则结果按同一时间顺序列出。“记录受众”是写入记录的受众或观察范围，不代表席位当时真的收到或读到；没有送达回执时不能当作已读。“用时”是该动作或阶段自身的时间，可能与其他行重叠；没有可核对的起止就留空。没有精确时间的规则事件记为时刻未知，不补成抓取时间。', '')
  const all = [...periods, ...rows].sort((a, b) => a.at - b.at || a.order - b.order)
  if (rows.length && periods.length && all[0].at < periods[0].at) push('### 开局准备', '')
  let tableOpen = false
  for (const [i, item] of all.entries()) {
    if (item.name) { push(`### ${item.name}`, ''); tableOpen = false; continue }
    if (!tableOpen) {
      push('| 时间 | 记录受众（不证明已收到） | 发生了什么 | 用时 |', '| --- | --- | --- | --- |')
      tableOpen = true
    }
    push(`| ${item.unknownTime ? '时刻未知（记录写入）' : shortTime(item.at, start)} | ${esc(item.scope)} | ${esc(item.what)} | ${item.time} |`)
    if (all[i + 1]?.name) push('')
  }
  if (!rows.length) push('没有留存可展示的对局事件。')
  push('', '## 各席与说书人用时', '', '这里列出留存的作答与裁定耗时。多人可同时行动，不能把各席时间相加当作对局总时长。公开说书人若只有播报记录，不从播报间隔推算用时。', '')
  if (!decisions.length) push('没有留存按席的作答时间。', '')
  const actors = [...new Set([...decisions.map(d => d.who), ...contexts.keys()])].sort((a, b) => (Number(a) || Infinity) - (Number(b) || Infinity))
  const stageAt = at => stages.findLast(s => s.at <= at)?.name
  for (const who of actors) {
    const own = decisions.filter(d => d.who === who).sort((a, b) => a.start - b.start)
    if (!own.length) continue
    push(`### ${actorLabel(who)}`, '', '| 开始时间 | 当时在做什么 | 用时 | 结果 |', '| --- | --- | --- | --- |')
    for (const d of own) {
      const w = windows.get(d.windowId), a = ruling.get(d.windowId)?.data ?? w?.adjudication ?? d.adjudication ?? {}
      const picked = selected.get(d.windowId)?.data
      const label = d.kind === 'conversation' ? (stageAt(d.start) ?? '发言或交流')
        : d.kind === 'adjudication' ? step(a.hook ?? d.hook, a.sourceSeat ?? a.seat, a.roleId)
        : intents[w?.intent ?? d.intent] ?? (/^ballot-.*intent-/.test(d.windowId ?? '') ? '决定提前投票意向' : /^ballot-/.test(d.windowId ?? '') ? '确认投票' : text(d.question) ? `回答「${short(text(d.question), 75)}」` : '作出技能或规则选择')
      const option = w?.candidates?.find(c => c.id === picked?.candidateId)?.label ?? picked?.candidateId
      const numberInfo = who === 'moderator' && w?.candidates?.length && w.candidates.every(c => /^\d+$/.test(c.id))
      const result = numberInfo && /^\d+$/.test(String(picked?.candidateId)) ? `给出数字 ${picked.candidateId}` : option != null ? choiceLabel(option, true) : ''
      push(`| ${shortTime(d.start, start)} | ${esc(label)} | ${timingOf(d)} | ${esc(result || (d.accepted ? '已提交' : d.end == null ? '未记录结束' : d.failed ? '未获通过' : '未见提交'))} |`)
    }
    push('')
  }
  push('## 各视角补充：收到的信息与关键决定', '', '只摘录时间线没有展示的信息和部分决定说明。投票理由不是公屏发言；没有留存的内容不补写。', '')
  for (const who of actors) {
    const seen = new Set(knownConversationText), lines = []
    function add(at, label, value, max) {
      value = text(value)
      if (!value || seen.has(value)) return
      seen.add(value)
      lines.push({ at, text: `${label}${short(value, max)}` })
    }
    const reasons = decisions.filter(d => d.who === who).flatMap(d => d.notes.map(note => [d.accepted ?? d.end ?? d.start, note]))
    const excerpt = reasons.length > 6 ? [...reasons.slice(0, 3), ...reasons.slice(-3)] : reasons
    for (const [at, note] of excerpt) add(at, '决定说明（未公开）：', note, 160)
    let remaining = 8
    for (const { at, fields: f } of contexts.get(who) ?? []) {
      if (remaining <= 0) break
      const addContext = (label, value) => {
        if (remaining <= 0) return
        const prior = lines.length
        add(at, label, value, 220)
        if (lines.length > prior) remaining--
      }
      for (const entry of [...(f.evidence ?? []), ...(f.skillResults ?? [])]) addContext('收到的信息：', entry.text)
      for (const entry of Array.isArray(f.messages) ? f.messages : []) {
        if (!['user', 'assistant'].includes(entry?.role)) continue
        const content = typeof entry.content === 'string' ? entry.content : (Array.isArray(entry.content) ? entry.content.filter(p => ['text', 'input_text', 'output_text'].includes(p?.type)).map(p => p.text).join(' ') : '')
        addContext('对话摘录：', content)
      }
    }
    if (lines.length) {
      push(`### ${actorLabel(who)}`, '')
      for (const line of lines.sort((a, b) => a.at - b.at)) push(`- ${shortTime(line.at, start)} · ${esc(line.text)}`)
      push('')
    }
  }
  if (!events.some(e => e.kind === 'chat.private')) push('本局记录没有收录玩家之间的私聊正文。', '')
  if (notes) {
    const parsed = notes.replace(/```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)/g, '')
      .split(/\r?\n/).filter(line => /^[-*]\s/.test(line)).map(line => short(text(line.slice(2)), 220)).filter(Boolean)
    if (parsed.length) push('## 补充说明', '', ...parsed.slice(0, 20).map(line => `- ${esc(line)}`), '')
  }
  return lines.join('\n') + '\n'
}

async function main() {
  const options = argumentsFor(process.argv.slice(2))
  if (!options) { console.log(usage); return }
  const replay = await loadReplay(options.dir)
  try {
    // 以 wx + 0600 原子创建，既不覆盖已有回放，也不在过程中放宽权限。
    writeFileSync(options.out, renderReplay(replay, options.notes ? readFileSync(options.notes, 'utf8') : null), { flag: 'wx', mode: 0o600 })
  } catch (error) {
    if (error?.code === 'EEXIST') throw new Error(`输出文件已存在，请先确认或改用 --out 指定新路径：${options.out}`)
    throw error
  }
  console.log(`已生成 ${options.out}`)
}

main().catch(error => { console.error(error.message); process.exitCode = 1 })
