import { WikiError } from './errors.mjs'

const abortableSleep = (milliseconds, signal) =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason || new Error('操作已取消'))
      return
    }
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal.reason || new Error('操作已取消'))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, milliseconds)
    signal?.addEventListener('abort', onAbort, { once: true })
  })

const retryDelayMs = (response, attempt) => {
  const retryAfter = response.headers.get('retry-after')
  if (retryAfter) {
    const seconds = Number(retryAfter)
    if (Number.isFinite(seconds)) return Math.min(seconds * 1000, 60000)
    const date = Date.parse(retryAfter)
    if (!Number.isNaN(date)) return Math.max(0, Math.min(date - Date.now(), 60000))
  }
  return Math.min(1000 * 2 ** attempt, 30000)
}

export const createHttpClient = ({
  request,
  allowedOrigins = [],
  fetchImpl = globalThis.fetch,
  sleep = abortableSleep,
  now = () => Date.now(),
}) => {
  const allowedOriginSet = new Set(allowedOrigins.map((value) => new URL(value).origin))
  let lastRequestStartedAt = 0

  const getText = async (url, { signal } = {}) => {
    for (let attempt = 0; attempt <= request.retries; attempt += 1) {
      const waitForInterval = Math.max(0, lastRequestStartedAt + request.minIntervalMs - now())
      if (waitForInterval > 0) await sleep(waitForInterval, signal)
      lastRequestStartedAt = now()

      const controller = new AbortController()
      const onAbort = () => controller.abort(signal.reason)
      if (signal?.aborted) controller.abort(signal.reason)
      else signal?.addEventListener('abort', onAbort, { once: true })
      const timer = setTimeout(() => controller.abort(new Error('请求超时')), request.timeoutMs)

      let response
      try {
        response = await fetchImpl(url, {
          method: 'GET',
          redirect: 'error',
          signal: controller.signal,
          headers: {
            Accept: 'text/html,application/json;q=0.9,text/plain;q=0.8',
            'User-Agent': request.userAgent,
          },
        })
      } catch (error) {
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        if (signal?.aborted) throw signal.reason || error
        if (attempt < request.retries) {
          await sleep(Math.min(1000 * 2 ** attempt, 30000), signal)
          continue
        }
        throw new WikiError('network-error', `请求失败：${error.message}`, { url })
      }

      const finalUrl = response.url || url
      const finalOrigin = new URL(finalUrl).origin
      if (allowedOriginSet.size && !allowedOriginSet.has(finalOrigin)) {
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        throw new WikiError('cross-origin-redirect', `拒绝跨域重定向：${new URL(url).origin} -> ${finalOrigin}`, {
          url,
          finalUrl,
        })
      }
      const status = response.status
      const retryable = status === 429 || status >= 500
      if (status < 200 || status >= 300) {
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        if (retryable && attempt < request.retries) {
          await sleep(retryDelayMs(response, attempt), signal)
          continue
        }
        throw new WikiError(`http-${status}`, `HTTP 请求失败：${status}`, { url, finalUrl, status })
      }
      const declaredLength = Number(response.headers.get('content-length'))
      if (Number.isFinite(declaredLength) && declaredLength > request.maxResponseBytes) {
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        throw new WikiError('response-too-large', `响应体超过上限：${declaredLength} > ${request.maxResponseBytes}`)
      }
      const buffer = Buffer.from(await response.arrayBuffer())
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      if (buffer.byteLength > request.maxResponseBytes) {
        throw new WikiError('response-too-large', `响应体超过上限：${buffer.byteLength} > ${request.maxResponseBytes}`)
      }
      return { status, finalUrl, body: buffer.toString('utf8') }
    }
    throw new WikiError('retry-exhausted', '请求重试次数已用完', { url })
  }

  return { getText }
}
