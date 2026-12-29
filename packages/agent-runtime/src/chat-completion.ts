import type { DemoModel } from './demo-decision.ts'

interface ChatCompletionOptions {
  baseUrl: string
  model: string
  apiKey: string
}

interface Completion {
  choices?: { finish_reason?: string; message?: { content?: string; tool_calls?: unknown[] } }[]
  usage?: { prompt_tokens?: number; completion_tokens?: number }
}

export function createChatCompletionModel({ baseUrl, model, apiKey }: ChatCompletionOptions): DemoModel {
  const url = new URL(baseUrl)
  const localHttp = url.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname)
  if ((!localHttp && url.protocol !== 'https:') || url.username || url.password || url.search || url.hash ||
      url.pathname.replace(/\/$/, '').endsWith('/chat/completions')) {
    throw new Error('BOTC_MODEL_BASE_URL 需为兼容 Chat Completions 的 API 根地址')
  }
  if (!model.trim() || !apiKey.trim()) throw new Error('需要模型名和 API 密钥')
  url.pathname = `${url.pathname.replace(/\/$/, '')}/chat/completions`

  return async ({ instruction, context }, signal) => {
    const timeout = AbortSignal.timeout(45_000)
    let response: Response
    try {
      response = await fetch(url, {
        method: 'POST',
        redirect: 'error',
        headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model,
          messages: [{ role: 'system', content: instruction }, { role: 'user', content: JSON.stringify(context) }],
          stream: false,
          response_format: { type: 'json_object' },
          max_tokens: 4096,
        }),
        signal: AbortSignal.any([signal, timeout]),
      })
    } catch {
      throw new Error(timeout.aborted ? '模型请求超时' : signal.aborted ? '模型请求已取消' : '模型接口连接失败')
    }
    if (!response.ok) {
      await response.body?.cancel()
      throw new Error(`模型请求失败，HTTP ${response.status}`)
    }
    let completion: Completion
    try {
      completion = await response.json() as Completion
    } catch {
      throw new Error('模型接口返回了无效响应')
    }
    const choice = completion?.choices?.[0]
    let proposal: unknown = null
    if (choice?.finish_reason === 'stop' && typeof choice.message?.content === 'string' &&
        !choice.message.tool_calls?.length) {
      try {
        proposal = JSON.parse(choice.message.content) as unknown
      } catch {
        // 未形成完整 JSON 时不根据片段猜测动作。
      }
    }
    const usage = completion?.usage
    return {
      proposal,
      ...(typeof usage?.prompt_tokens === 'number' ? { promptTokens: usage.prompt_tokens } : {}),
      ...(typeof usage?.completion_tokens === 'number' ? { completionTokens: usage.completion_tokens } : {}),
    }
  }
}

export function loadDemoModel(env: NodeJS.ProcessEnv): DemoModel {
  const baseUrl = env.BOTC_MODEL_BASE_URL
  const model = env.BOTC_MODEL
  const apiKey = env.BOTC_MODEL_API_KEY
  if (!baseUrl?.trim() || !model?.trim() || !apiKey?.trim()) {
    throw new Error('需要配置 BOTC_MODEL_BASE_URL、BOTC_MODEL 和 BOTC_MODEL_API_KEY')
  }
  return createChatCompletionModel({ baseUrl, model, apiKey })
}
