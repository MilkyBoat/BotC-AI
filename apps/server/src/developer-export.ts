import { spawn } from 'node:child_process'
import { chmod, mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { DeveloperAgent, DeveloperEvent, DeveloperRoomEventEnvelope, DeveloperRuleEventEnvelope, ModelUsageRecord } from '../../../packages/contracts/src/developer.ts'
import type { Json } from '../../../packages/contracts/src/rules.ts'
import type { TableMember, TableView } from '../../../packages/contracts/src/table.ts'

const replayScript = fileURLToPath(new URL('../../../tooling/replay/replay-markdown.mjs', import.meta.url))

export interface DeveloperExportInput {
  roomId: string
  title: string
  phase: TableView['phase']
  capturedAt: number
  roleNames: Readonly<Record<string, string>>
  members: readonly TableMember[]
  worker: string
  agents: readonly DeveloperAgent[]
  grimoire: Json | null
  roomEvents: readonly DeveloperRoomEventEnvelope[]
  ruleEvents: readonly DeveloperRuleEventEnvelope[]
  modelUsage: readonly ModelUsageRecord[]
  archiveRoot?: string
}

/** 仅用于回放合成：没有记录自带时间时明确标为未知时刻，不用导出时刻冒充事件时刻。 */
type UnknownTime = { kind: 'unknown'; reason: 'missing-event-time' | 'row-captured-not-received' }
interface ReplayRow {
  at: number
  unknownTime?: UnknownTime
  /** 这一帧只表示记录已写入；未证明对应的 viewer 当时收到了它。 */
  receiptBoundary: 'authoritative-write-not-viewer-read'
  viewers: Record<string, unknown[]>
}

export interface DeveloperExportResult {
  ok: true
  directory: string
  replayPath: string
  files: string[]
  counts: { roomEvents: number; ruleEvents: number; developerEvents: number; modelUsage: number }
}

const writePrivate = (path: string, text: string) => writeFile(path, text, { encoding: 'utf8', mode: 0o600 })
const jsonl = (rows: readonly unknown[]) => rows.map(row => JSON.stringify(row)).join('\n') + (rows.length ? '\n' : '')

/**
 * 将房间权威事件和规则事件归组为回放工具可读的帧，只用于本机观察留档。
 * 帧不代表 viewer 当时真的收到该事件；规则效果没有自带时间时集中记为时刻未知，
 * 不把它伪装成已知发生时刻。首末快照单独成帧，保留原有 newEvents。
 */
function replayFrames(input: DeveloperExportInput): unknown[] {
  const writerFor = (audience: 'public' | readonly (number | 'moderator')[]): string[] => audience === 'public'
    ? ['publicHost'] : audience.map(actor => actor === 'moderator' ? 'moderator' : `seat${actor}`)
  const rows: ReplayRow[] = []
  const add = (writers: string[], at: number, channel: 'table' | 'rule', data: unknown, unknownTime?: UnknownTime) => {
    rows.push({
      at, ...(unknownTime ? { unknownTime } : {}), receiptBoundary: 'authoritative-write-not-viewer-read',
      viewers: Object.fromEntries([...new Set(writers)].map(writer => [writer, [{ channel, data }]])),
    })
  }
  for (const event of input.roomEvents) {
    const at = typeof event.at === 'number' && Number.isFinite(event.at) ? event.at : input.capturedAt
    const data = Object.fromEntries(Object.entries(event).filter(([key]) => key !== 'cursor' && key !== 'audience'))
    add(writerFor(event.audience), at, 'table', data, typeof event.at === 'number' && Number.isFinite(event.at) ? undefined : { kind: 'unknown', reason: 'missing-event-time' })
  }
  for (const event of input.ruleEvents) {
    const explicitAt = event.data.type === 'rule.choice' ? event.data.at : undefined
    const phaseStart = event.data.type === 'rule.effect' && event.data.kind === 'phase' && typeof event.data.data === 'object' &&
      event.data.data !== null && !Array.isArray(event.data.data) &&
      'dayStartAt' in event.data.data && typeof event.data.data.dayStartAt === 'number' ? event.data.data.dayStartAt : undefined
    const ownAt = typeof event.at === 'number' && Number.isFinite(event.at) ? event.at
      : typeof explicitAt === 'number' && Number.isFinite(explicitAt) ? explicitAt
        : typeof phaseStart === 'number' && Number.isFinite(phaseStart) ? phaseStart : undefined
    const at = ownAt ?? input.capturedAt
    add(writerFor(event.audience), at, 'rule', event.data, ownAt === undefined ? { kind: 'unknown', reason: 'missing-event-time' } : undefined)
  }
  rows.sort((a, b) => a.at - b.at)
  const baseSnapshot = { roomId: input.roomId, title: input.title, roleNames: input.roleNames, members: input.members }
  const frames: unknown[] = []
  let poll = 0
  if (rows.length === 0) {
    frames.push({ poll: ++poll, capturedAt: input.capturedAt, syntheticBoundary: 'missing-event-time', viewers: {
      moderator: { receivedAt: input.capturedAt, newEvents: [], snapshot: { ...baseSnapshot, grimoire: input.grimoire } },
    } })
    return frames
  }
  const firstAt = rows[0]!.at
  frames.push({ poll: ++poll, capturedAt: firstAt, syntheticBoundary: 'record-write-not-viewer-receipt', viewers: {
    moderator: { receivedAt: firstAt, newEvents: [], snapshot: baseSnapshot },
  } })
  for (const row of rows) {
    const viewers = Object.fromEntries(Object.entries(row.viewers).map(([viewer, newEvents]) => [viewer, {
      receivedAt: row.at, newEvents,
      ...(row.unknownTime ? { timeBoundary: row.unknownTime, receiptBoundary: row.receiptBoundary } : { receiptBoundary: row.receiptBoundary }),
    }]))
    frames.push({
      poll: ++poll, capturedAt: row.at,
      ...(row.unknownTime ? { unknownTime: row.unknownTime } : {}),
      receiptBoundary: row.receiptBoundary,
      viewers,
    })
  }
  const lastAt = rows.at(-1)!.at
  frames.push({ poll: ++poll, capturedAt: lastAt, syntheticBoundary: 'export-snapshot-not-received-events', viewers: {
    moderator: { receivedAt: lastAt, newEvents: [], snapshot: { ...baseSnapshot, grimoire: input.grimoire } },
  } })
  return frames
}
const flattened = (agents: readonly DeveloperAgent[]): { actor: string; event: DeveloperEvent }[] =>
  agents.flatMap(agent => agent.events.map(event => ({ actor: String(event.actor), event })))
    .sort((a, b) => Date.parse(a.event.at) - Date.parse(b.event.at))

function runReplay(dir: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [replayScript, dir], { stdio: ['ignore', 'pipe', 'pipe'] })
    let stderr = ''
    child.stderr.on('data', chunk => { stderr += String(chunk) })
    child.once('error', reject)
    child.once('exit', code => code === 0 ? resolve() : reject(new Error(stderr.trim() || `回放生成失败（${code ?? '未知'}）`)))
  })
}

/** 只把已确认记录和本机已留存的模型用量写到私有归档；不写回对局，不改规则。 */
export async function writeDeveloperExport(input: DeveloperExportInput): Promise<DeveloperExportResult> {
  const root = input.archiveRoot ?? process.env.BOTC_ARCHIVE_DIR?.trim() ?? join(homedir(), 'code', '.botc-archive')
  await mkdir(root, { recursive: true })
  const stamp = new Date(input.capturedAt).toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)
  const directory = await mkdtemp(join(root, `developer-export-${input.roomId}-${stamp}-`))
  await chmod(directory, 0o700)
  const events = flattened(input.agents)
  const summary = {
    roomId: input.roomId, title: input.title, phase: input.phase, exportedAt: input.capturedAt,
    worker: input.worker, roleNames: input.roleNames, members: input.members, grimoire: input.grimoire,
    counts: { roomEvents: input.roomEvents.length, ruleEvents: input.ruleEvents.length, developerEvents: events.length, modelUsage: input.modelUsage.length },
    note: '本机私有归档；仅含房间已确认记录、开发者会话观察与本机模型用量；魔典为导出时快照，历史魔典不在本轮。',
  }
  const files = {
    'summary.json': JSON.stringify(summary, null, 2) + '\n',
    'room-events.jsonl': jsonl(input.roomEvents),
    'rule-events.jsonl': jsonl(input.ruleEvents),
    'developer-events.jsonl': jsonl(events),
    'developer-view.json': JSON.stringify({ ...summary, agents: input.agents, roomEvents: input.roomEvents, ruleEvents: input.ruleEvents, modelUsage: input.modelUsage }, null, 2) + '\n',
    'views-and-events.jsonl': jsonl(replayFrames(input)),
    'model-usage.jsonl': jsonl(input.modelUsage.map(record => ({ ...record, roomId: input.roomId }))),
  }
  for (const [name, text] of Object.entries(files)) await writePrivate(join(directory, name), text)
  const replayPath = join(directory, 'replay.md')
  await runReplay(directory)
  await chmod(replayPath, 0o600)
  return { ok: true, directory, replayPath, files: [...Object.keys(files), 'replay.md'], counts: summary.counts }
}
