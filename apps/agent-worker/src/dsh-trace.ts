import { createHash } from 'node:crypto'
import type { LlmFailure } from '@deepseek-ai/dsh-llm'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Context } from '@deepseek-ai/cordis'
import type { DeveloperContent } from '../../../packages/contracts/src/developer.ts'
import type { RuleViewer } from '../../../packages/contracts/src/rules.ts'

export type DshTrace = Record<string, unknown> & {
  event: string
  at: string
  actor: RuleViewer
  roomId?: string
  windowId: string
  decisionId: string
}

type TraceDetails = Record<string, unknown>
export type TraceEmitter = (event: string, details?: TraceDetails, content?: DeveloperContent) => void

export function developerContent(kind: DeveloperContent['kind'], text: string): DeveloperContent {
  const limit = 12_000
  return { kind, text: text.slice(0, limit), truncated: text.length > limit }
}

const knownTools = new Set(['botc_view', 'botc_evidence', 'botc_choose', 'botc_speak', 'botc_guess', 'botc_rule', 'botc_chat', 'botc_role_wiki', 'botc_host_say'])
const argumentFields = new Set(['candidateId', 'choice', 'text', 'ref', 'mode', 'reason', 'tools', 'roleId', 'page'])
const knownOps = new Set([
  'mark', 'effect', 'remove', 'ability', 'role', 'alignment', 'perceived', 'wake',
  'kill', 'revive', 'death', 'vote', 'nomination', 'schedule', 'holdWin', 'win', 'ask', 'message',
])
const knownErrorCodes = new Set([
  'ABORTED', 'ABORTED_BEFORE_DISPATCH', 'AUTH', 'FORBIDDEN', 'INVALID_CONFIG', 'INVALID_REPLAY_STATE',
  'INVALID_ARGS', 'INVALID_REQUEST', 'INVALID_TOOL_ARGUMENTS', 'INVALID_TOOL_OUTPUT', 'MISSING_CREDENTIAL',
  'NO_ADAPTER', 'NETWORK', 'PI_AI_ERROR', 'RATE_LIMIT', 'SERVER', 'STREAM_CLOSED',
  'TIMEOUT', 'TOOL_NOT_STARTED', 'TOOL_OUTCOME_UNKNOWN', 'UNKNOWN_MODEL', 'UNKNOWN_TOOL',
  'UNSUPPORTED_CONTENT', 'UNSUPPORTED_SCHEMA',
  // DSH 官方失败码：保留稳定分类，避免把不同根因混成 OTHER。
  'ACCOUNT_QUOTA', 'CONTEXT_WINDOW_EXCEEDED', 'EMPTY_RESPONSE', 'INVALID_CREDENTIAL',
  'INVALID_MODEL_CONTEXT', 'INVALID_MODEL_INFO', 'INVALID_MODEL_MAX_TOKENS', 'INVALID_MODEL_REASONING',
  'MODEL_SWITCH_COMPACTION_FAILED', 'MODEL_UNSUPPORTED', 'QUOTA', 'TRANSPORT', 'UNSUPPORTED_OPTION',
  'UNSUPPORTED_REASONING_EFFORT', 'MALFORMED_RESPONSE', 'REQUEST_HEADERS', 'UNKNOWN',
])

function errorCode(value: string | undefined): string | undefined {
  return value && (knownErrorCodes.has(value) ? value : 'OTHER')
}

/** 请求标识只留短指纹；未知错误码归 OTHER，不输出网关正文或任意响应头。 */
export function modelFailureMetadata(failure: LlmFailure | undefined) {
  return {
    code: errorCode(failure?.code), httpStatus: failure?.status,
    ...(failure?.requestId ? { providerRequestRef: createHash('sha256').update(failure.requestId).digest('hex').slice(0, 16) } : {}),
  }
}

function toolName(name: string): string {
  return knownTools.has(name) ? name : 'unknown'
}

function valueKind(value: unknown): string {
  return value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value
}

function argumentShape(raw: string): TraceDetails {
  let args: unknown
  try {
    args = JSON.parse(raw)
  } catch {
    return { json: 'invalid' }
  }
  if (!args || typeof args !== 'object' || Array.isArray(args)) return { json: 'non-object' }
  const fields = Object.keys(args)
  return {
    json: 'object',
    fields: fields.filter(field => argumentFields.has(field)),
    fieldKinds: Object.fromEntries(Object.entries(args).filter(([field]) => argumentFields.has(field))
      .map(([field, value]) => [field, valueKind(value)])),
    unknownFieldCount: fields.filter(field => !argumentFields.has(field)).length,
    ...('tools' in args && Array.isArray(args.tools) ? {
      operationCount: args.tools.length,
      operations: args.tools.slice(0, 32).map((item: unknown) => {
        const op = item && typeof item === 'object' && 'op' in item ? item.op : undefined
        return typeof op === 'string' && knownOps.has(op) ? op : 'unknown'
      }),
    } : {}),
  }
}

interface Attempt {
  start: number
  turn: number
  step: number
  toolCalls: number
  finish?: string
}

export function observeDshDecision(scope: Context, expectedAgent: Agent, emit: TraceEmitter, captureContent = false) {
  const attempts = new Map<string, Attempt>()
  const latestByStep = new Map<string, string>()
  const calls = new Map<string, { name: string; index: number }>()
  scope.on('agent/assistant-stream', ({ agent, frame }) => {
    if (agent !== expectedAgent) return
    const modelRequest = frame.attemptId
    if (frame.type === 'start') {
      const { turn, step } = frame
      attempts.set(modelRequest, { start: Date.now(), turn, step, toolCalls: 0 })
      latestByStep.set(turn + ':' + step, modelRequest)
      emit('model_started', { modelRequest, turn, step })
      return
    }
    const attempt = attempts.get(modelRequest)
    if (!attempt) return
    const { turn, step } = attempt
    if (frame.type === 'end') {
      emit('model_ended', {
        modelRequest, turn, step, elapsedMs: Date.now() - attempt.start,
        outcome: frame.outcome.kind, finish: attempt.finish ?? 'incomplete', toolCalls: attempt.toolCalls,
      })
      attempts.delete(modelRequest)
      return
    }
    const { chunk } = frame
    if (chunk.type === 'block-end' && chunk.block.type === 'tool-call') {
      attempt.toolCalls += 1
      const tool = toolName(chunk.block.name)
      emit('model_tool', { modelRequest, turn, step, tool, ...argumentShape(chunk.block.arguments) },
        captureContent && tool !== 'unknown' ? developerContent('arguments', chunk.block.arguments) : undefined)
    } else if (captureContent && chunk.type === 'block-end' && chunk.block.type === 'text') {
      emit('model_text', { modelRequest, turn, step }, developerContent('assistant', chunk.block.text))
    } else if (chunk.type === 'usage') {
      const { inputTokens, outputTokens, totalTokens, cacheReadTokens, cacheWriteTokens } = chunk.usage
      emit('model_usage', { modelRequest, turn, step, inputTokens, outputTokens, totalTokens, cacheReadTokens, cacheWriteTokens })
    } else if (chunk.type === 'finish') {
      const { reason } = chunk
      attempt.finish = reason.kind
      const failure = 'failure' in reason ? reason.failure : undefined
      emit('model_finish', {
        modelRequest, turn, step, reason: reason.kind, toolCalls: attempt.toolCalls,
        ...modelFailureMetadata(failure),
      })
    }
  })
  scope.on('agent/error', ({ agent, turn, step, error }) => {
    if (agent !== expectedAgent) return
    const code = error && typeof error === 'object' && 'code' in error && typeof error.code === 'string' ? error.code : undefined
    emit('agent_error', { modelRequest: latestByStep.get(turn + ':' + step), turn, step, code: errorCode(code) })
  })
  scope.on('session/event', (session, event) => {
    if (session.id !== expectedAgent.session.id) return
    if (event.type === 'tool/call') {
      const { turn, step, name, callId } = event.data
      const call = { name: toolName(name), index: calls.size + 1 }
      calls.set(callId, call)
      emit('tool_dispatched', { modelRequest: latestByStep.get(turn + ':' + step), turn, step, tool: call.name, toolIndex: call.index })
    } else if (event.type === 'compaction/start' || event.type === 'compaction/end' || event.type === 'compaction/summary') {
      emit('compaction', { phase: event.type.slice('compaction/'.length) })
    } else if (event.type === 'tool/result') {
      const { turn, step, message, error } = event.data
      const call = calls.get(message.toolCallId)
      const text = captureContent && call && call.name !== 'unknown' && !message.isError
        ? message.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n') : ''
      emit('tool_result', {
        modelRequest: latestByStep.get(turn + ':' + step), turn, step, tool: call?.name, toolIndex: call?.index,
        toolError: Boolean(message.isError), code: errorCode(error?.code),
      }, text ? developerContent('result', text) : undefined)
    }
  })
}
