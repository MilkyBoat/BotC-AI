const columns = '| 会话 | 返回用量 / 已记录请求 | 输入（含缓存） | 缓存读取 | 缓存写入 | 输出 | 总 token | 输入缓存命中率 |'
const divider = '| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |'
const purposeNames = { decision: '对局决策与播报', compaction: '会话压缩', branch: '后台分支' }
const sceneNames = {
  'private-chat': '私聊', 'public-chat-turn': '轮流公聊', 'public-chat-free': '自由公聊', conversation: '对话',
  nomination: '提名选择', 'nomination-reason': '提名陈述', 'nomination-response': '被提名回应',
  'vote-intent': '表决意向', 'vote-confirm': '投票确认', 'skill-private-text': '私密技能文本',
  'skill-public-text': '公开技能文本', 'skill-choice': '技能或规则选择', 'skill-guess': '角色猜测',
  'private-adjudication': '私密裁定', 'public-host': '说书人公开播报',
  compaction: purposeNames.compaction, branch: purposeNames.branch,
}
const outputNames = {
  'private-chat': '私聊', 'public-chat': '公聊', 'player-speech': '玩家陈述', 'public-host-speech': '公开播报',
  'storyteller-question': '技能提问', 'storyteller-private-message': '说书人私密消息', 'storyteller-public-message': '说书人公开消息',
}
const statusNames = {
  completed: '已完成', cancelled: '已取消', error: '失败', incomplete: '未完整结束',
  committed: '已提交', aborted: '已中止',
}
const finishNames = {
  'tool-calls': '调用了工具', stop: '正常结束', incomplete: '未生成完整回复',
  'max-tokens': '达到输出上限', error: '出错', aborted: '被中止',
}
const number = new Intl.NumberFormat('en-US')
const count = n => Number.isSafeInteger(n) && n >= 0
const requestKey = (actor, id) => `${actor}:${id}`
const knownActor = actor => actor === 'moderator' || actor === 'publicHost' || /^[1-9]\d*$/.test(actor)

export function legacyModelUsage(calls, actor, event) {
  if (!['model_started', 'model_usage', 'model_ended'].includes(event.event) || !knownActor(actor)) return
  const { modelRequest, ...details } = event.details ?? {}
  if (typeof modelRequest !== 'string') return
  const key = requestKey(actor, modelRequest)
  const current = calls.get(key) ?? { actor, source: 'decision' }
  const at = Date.parse(event.at)
  if (event.event === 'model_usage') current.usage = details
  else if (event.event === 'model_started') {
    current.startedAt ??= at
    current.windowId ??= event.windowId
  } else {
    current.endedAt = at
    if (Number.isFinite(details.elapsedMs)) current.elapsedMs = details.elapsedMs
    if (typeof details.outcome === 'string') current.status = details.outcome
    if (typeof details.finish === 'string') current.finish = details.finish
    current.windowId ??= event.windowId
  }
  calls.set(key, current)
}

export function archiveModelUsage(calls, record) {
  const { actor, requestId, roomId, phase } = record
  if (typeof roomId !== 'string' || !knownActor(String(actor)) || typeof requestId !== 'string') return
  const key = `${roomId}:${requestKey(actor, requestId)}`
  const previous = calls.get(key)
  const at = Date.parse(record.at)
  // 重复采样或先看到结束记录都不重复计费；开始记录不能覆盖结束记录。
  if (phase === 'ended') {
    calls.set(key, { ...previous, ...record, actor: String(actor),
      usage: record.usage ?? previous?.usage,
      endedAt: Number.isFinite(at) ? at : previous?.endedAt,
      startedAt: previous?.startedAt })
  } else if (phase === 'started' && !previous) {
    calls.set(key, { ...record, actor: String(actor), startedAt: Number.isFinite(at) ? at : undefined })
  }
}

function selected({ archived, legacy, roomId }) {
  const rooms = new Set([...archived.values()].map(call => call.roomId))
  const selectedRoom = roomId ?? (rooms.size === 1 ? rooms.values().next().value : undefined)
  const current = [...archived.values()].filter(call => call.roomId === selectedRoom)
  return { rooms, current, calls: current.length ? current : [...legacy.values()] }
}

function tally(calls) {
  const sum = { calls: 0, replied: 0, input: 0, read: 0, write: 0, output: 0, total: 0 }
  for (const { usage } of calls) {
    sum.calls++
    if (!usage || !count(usage.inputTokens) || !count(usage.outputTokens)) continue
    const read = count(usage.cacheReadTokens) ? usage.cacheReadTokens : 0
    const write = count(usage.cacheWriteTokens) ? usage.cacheWriteTokens : 0
    const input = usage.inputTokens + read + write
    if (input === 0 && usage.outputTokens === 0 && !usage.totalTokens) continue
    sum.replied++
    sum.input += input
    sum.read += read
    sum.write += write
    sum.output += usage.outputTokens
    sum.total += count(usage.totalTokens) ? usage.totalTokens : input + usage.outputTokens
  }
  return sum
}

function row(label, stats) {
  if (!stats.calls) return `| ${label} | 未采集 | — | — | — | — | — | — |`
  const cells = [stats.input, stats.read, stats.write, stats.output, stats.total].map(value => stats.replied ? number.format(value) : '—')
  const rate = stats.input ? `${(100 * stats.read / stats.input).toFixed(1)}%` : '—'
  return `| ${label} | ${number.format(stats.replied)} / ${number.format(stats.calls)} | ${cells.join(' | ')} | ${rate} |`
}

function elapsed(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '—'
  return ms < 1000 ? `${Math.round(ms)} 毫秒` : `${(ms / 1000).toFixed(1)} 秒`
}

function requestStatus(call) {
  const raw = call.status ?? call.outcome
  if (!raw) return call.endedAt != null ? '已结束' : '未记录结束'
  const base = statusNames[raw] ?? raw
  return call.finish && finishNames[call.finish] ? `${base}（${finishNames[call.finish]}）` : base
}

export function renderModelUsage({ archived, legacy, roomId, actorLabel }) {
  const { rooms, current, calls } = selected({ archived, legacy, roomId })
  const lines = ['## 模型用量', '']
  if (!calls.length) return [...lines, rooms.size > 1 && !current.length
    ? '用量文件包含多个房间，当前归档无法确认房间号，未合计。' : '本局未采集到模型用量，不能按零消耗计算。', '']

  lines.push(current.length ? '来源：本局模型请求记录，包含已经接入计量的对局决策、播报、会话压缩和后台分支。'
    : '来源：旧版开发者日志，只能统计留存的模型请求；公开主持、会话压缩和后台分支未单独采集。',
  '命中率 = 已报告的缓存读取 token ÷ 全部输入 token，按 token 加权。未回报的请求不计为零；供应商未提供缓存明细时，命中率也可能偏低。统计不等同于供应商账单。', '')
  const all = tally(calls)
  const seats = [...new Set(calls.map(call => call.actor).filter(actor => /^\d+$/.test(actor)))].sort((a, b) => Number(a) - Number(b))
  lines.push(columns, divider,
    ...[...seats, 'moderator', 'publicHost'].map(actor => row(actorLabel(actor), tally(calls.filter(call => call.actor === actor)))),
    row('**可核实合计**', all), '')
  if (all.replied < all.calls) lines.push(`有 **${number.format(all.calls - all.replied)}** 笔已记录请求没有可核对的用量。`, '')
  const purposes = Object.entries(purposeNames).map(([source, label]) => [label, tally(calls.filter(call => call.source === source))])
  if (current.length && purposes.filter(([, stats]) => stats.calls).length > 1) {
    lines.push('### 按用途拆分', '', columns.replace('会话', '用途'), divider,
      ...purposes.filter(([, stats]) => stats.calls).map(([label, stats]) => row(label, stats)), '')
  }
  return lines
}

export function renderModelRequests({ archived, legacy, roomId, actorLabel, timeLabel, windowLabel }) {
  const { current, calls } = selected({ archived, legacy, roomId })
  if (!calls.length) return []
  const ordered = [...calls].sort((a, b) => (a.startedAt ?? a.endedAt ?? Date.parse(a.at) ?? 0) - (b.startedAt ?? b.endedAt ?? Date.parse(b.at) ?? 0))
  const counts = new Map()
  const lines = ['## 模型请求耗时', '']
  lines.push(current.length
    ? '来源：本局模型请求记录。产品场景按发起请求时的窗口或职责分类；文本产出不等于房间已接受。归档不含窗口编号。'
    : '来源：旧版开发者日志，按每个请求列出已记录耗时和状态；对应窗口只按当时事件明确记录的窗口号显示，旧档未记录首输出耗时。',
  '首 token 可来自推理、文本或工具调用。JSON 正文首 token 只计工具 JSON 参数的第一个非空白片段，不是对话首字。旧口径首输出只作对照。完整耗时是到请求结束或停止的时间；各请求可能并行。', '',
  '| 席位/主持 | 请求 | 时间 | 产品场景 | 文本产出 | 状态 | 首 token | JSON 正文首 token | 完整耗时 | 对应窗口 |',
  '| --- | --- | --- | --- | --- | --- | ---: | ---: | ---: | --- |')
  for (const call of ordered) {
    const seq = (counts.get(call.actor) ?? 0) + 1
    counts.set(call.actor, seq)
    const at = call.startedAt ?? call.endedAt ?? Date.parse(call.at)
    const scene = sceneNames[call.scene] ?? purposeNames[call.source] ?? '未记录'
    const outputs = (call.textOutputs ?? []).map(kind => outputNames[kind]).filter(Boolean).join('、') || '—'
    const first = count(call.firstTokenMs) ? elapsed(call.firstTokenMs)
      : count(call.firstOutputMs) ? `${elapsed(call.firstOutputMs)}（旧口径）` : '—'
    const windowText = current.length ? '未记录' : call.windowId ? windowLabel(call.windowId) : '未记录'
    lines.push(`| ${actorLabel(call.actor)} | #${seq} | ${Number.isFinite(at) ? timeLabel(at) : '不详'} | ${scene} | ${outputs} | ${requestStatus(call)} | ${first} | ${elapsed(call.firstJsonTokenMs)} | ${elapsed(call.elapsedMs)} | ${windowText} |`)
  }
  lines.push('')
  return lines
}
