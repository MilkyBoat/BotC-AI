import assert from 'node:assert/strict'
import test from 'node:test'
import { modelRecovery, modelRetryState, recoverModelStep } from '../src/dsh-retry.ts'

function fixture(deadline = 10_000) {
  let clock = 0
  const controller = new AbortController()
  const waits: number[] = []
  const traces: { event: string; details?: Record<string, unknown> | undefined }[] = []
  return {
    controller, waits, traces,
    options: {
      state: modelRetryState(), turn: 1, step: 1, signal: controller.signal, deadline,
      now: () => clock,
      retryWait: async (ms: number) => { waits.push(ms); clock += ms },
      isCurrent: () => true,
      emit: (event: string, details?: Record<string, unknown>) => traces.push({ event, details }),
      next: async () => undefined,
    },
  }
}

const temporary = { code: 'TRANSPORT', message: '敏感原文不要记录' }
const generic = { code: 'INVALID_REQUEST', status: 400, message: 'request rejected' }

test('瞬时错误与官方压缩共用两次恢复额度，不叠加且不输出错误原文', async () => {
  const { options, waits, traces } = fixture()
  assert.deepEqual(await recoverModelStep({ ...options, failure: temporary }), { kind: 'retry' })
  let delegated = 0
  const next = async () => { delegated++; return { kind: 'retry' as const } }
  const failure = { code: 'CONTEXT_WINDOW_EXCEEDED', message: '合成超限' }
  assert.deepEqual(await recoverModelStep({ ...options, next, failure }), { kind: 'retry' })
  assert.equal(await recoverModelStep({ ...options, next, failure, step: 2 }), undefined)
  assert.equal(delegated, 1)
  assert.deepEqual(waits, [1_000])
  assert.doesNotMatch(JSON.stringify(traces), /敏感原文|合成超限/)
})

test('通用 400 可补一次，明确协议/配置/鉴权和负载过大不原样重试', async () => {
  for (const failure of [{ ...generic, message: 'missing field reasoning_content' }, { ...generic, status: 413 },
    { code: 'AUTH', message: '私有 URL', status: 401 }, { code: 'INVALID_CONFIG', message: '配置失败' },
    { code: 'INVALID_TOOL_ARGUMENTS', message: '无效的工具参数' }]) assert.equal(modelRecovery(failure), 'permanent')
  const { options, waits } = fixture()
  assert.deepEqual(await recoverModelStep({ ...options, failure: generic }), { kind: 'retry' })
  assert.equal(await recoverModelStep({ ...options, failure: generic }), undefined)
  assert.deepEqual(waits, [1_000])
})

test('不足以完成退避和再次请求、网关要求等太久、退避中关窗或取消时均不重发', async () => {
  const short = fixture(1_999)
  assert.equal(await recoverModelStep({ ...short.options, failure: temporary }), undefined)
  assert.deepEqual(short.waits, [])
  const throttled = fixture()
  assert.equal(await recoverModelStep({ ...throttled.options,
    failure: { ...temporary, code: 'RATE_LIMIT', providerRetryAfterMs: 6_000 } }), undefined)
  assert.deepEqual(throttled.waits, [])
  for (const abort of [false, true]) {
    const closed = fixture()
    let current = true
    assert.equal(await recoverModelStep({ ...closed.options, failure: temporary, isCurrent: () => current,
      retryWait: async () => { current = false; if (abort) closed.controller.abort() } }), undefined)
    assert.equal(closed.options.state.totalRetries, 0)
  }
})
