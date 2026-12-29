import assert from 'node:assert/strict'
import fs from 'node:fs'
import { mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { clean } from './cleaner.mjs'
import { parseArguments, collectTitles, readScriptRoles } from './cli.mjs'
import { createHttpClient } from './http.mjs'
import { normalizeWikiLink, buildPageUrl, buildTitleApiUrl, parseRevisionApiResponse } from './mediawiki.mjs'
import { synchronize, requestOptions } from './sync.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const fixture = (name) => fs.readFileSync(path.join(here, name), 'utf8')
const ORIGIN = 'https://clocktower-wiki.gstonegames.com'
const PAGE_URL = `${ORIGIN}/index.php?title=%E7%A4%BA%E4%BE%8B%E9%A1%B5%E9%9D%A2&oldid=42`
const baseContext = {
  baseUrl: `${ORIGIN}/`,
  allowedOrigins: new Set([ORIGIN]),
  selectedTitles: new Set(['目标页面']),
  knownTitles: new Set(['已知页面']),
}
const cleaned = clean({
  html: fixture('page.fixture.html'),
  sourceUrl: PAGE_URL,
  allowedOrigins: [ORIGIN],
  selectedTitles: ['目标页面'],
  knownTitles: ['已知页面'],
})

test('清理固定修订页面，去掉展示节点和危险内容', () => {
  assert.deepEqual(cleaned.page, { title: '示例页面', revision: 42, redirected: false })
  assert.match(cleaned.markdown, /^# 示例页面\n/)
  assert.doesNotMatch(cleaned.markdown, /目录|globalThis|display: block|vector payload|evil\.example|onclick|onerror|Saved in parser cache/)
  assert.ok(cleaned.stats.removedNodes >= 5)
  assert.equal(cleaned.stats.rejectedImages, 1)
  assert.ok(cleaned.stats.rejectedLinks >= 1)
})

test('保留列表、定义、表格、引用、代码和安全图片', () => {
  assert.match(cleaned.markdown, /\*\*重要：\*\*/)
  assert.match(cleaned.markdown, /- 第一项\n\s+1\. 嵌套项/)
  assert.match(cleaned.markdown, /\*\*醉酒\*\*/)
  assert.match(cleaned.markdown, /失去能力但不会得知。/)
  assert.match(cleaned.markdown, /\| 玩家 \| 镇民 \|/)
  assert.match(cleaned.markdown, /> 规则引用不应被压平成普通段落。/)
  assert.match(cleaned.markdown, /!\[规则示意图\]\(https:\/\/clocktower-wiki\.gstonegames\.com\/images\/rule\.png\)/)
  assert.match(cleaned.markdown, /```\nif \(alive\)/)
})

test('链接按本次生成、已有角色页、候选与拒绝分类', () => {
  assert.match(cleaned.markdown, /\[已选择页面\]\(\.\/目标页面\.md#细节\)/)
  assert.match(cleaned.markdown, /\[已知页面\]\(\.\/已知页面\.md\)/)
  assert.deepEqual(cleaned.links.candidates, [expectTitle('待核对页面')])
  assert.deepEqual(cleaned.links.rejected, [expectReason('dangerous-protocol')])
})

const expectTitle = (title) => ({ kind: 'candidate', title, href: `${ORIGIN}/index.php?title=${encodeURIComponent(title).replace(/%20/g, '+')}` })
const expectReason = (reason) => ({ kind: 'rejected', href: 'javascript:alert(document.cookie)', reason, text: '危险链接' })

test('识别重定向标记', () => {
  const result = clean({
    html: fixture('redirect.fixture.html'),
    sourceUrl: `${ORIGIN}/index.php?title=%E7%9B%AE%E6%A0%87%E9%A1%B5%E9%9D%A2&oldid=88`,
    allowedOrigins: [ORIGIN],
  })
  assert.deepEqual(result.page, { title: '目标页面', revision: 88, redirected: true })
})

test('缺少正文或修订号时报错', () => {
  assert.throws(() => clean({ html: '<html><body><h1>无正文</h1></body></html>', sourceUrl: PAGE_URL, allowedOrigins: [ORIGIN] }), /缺少页面标题或修订号/)
  assert.throws(() => clean({ html: fixture('redirect.fixture.html').replace('class="mw-parser-output"', 'class="other"'), sourceUrl: PAGE_URL, allowedOrigins: [ORIGIN] }), /找不到 \.mw-parser-output/)
})

test('两种 Wiki 路径与 Unicode 标题归为同一页面', () => {
  const fromIndex = normalizeWikiLink('/index.php?title=%E7%9B%AE%E6%A0%87%E9%A1%B5%E9%9D%A2#%E7%BB%86%E8%8A%82', baseContext)
  const fromWiki = normalizeWikiLink('/wiki/目标页面#细节', baseContext)
  assert.deepEqual(fromIndex, { kind: 'selected', title: '目标页面', href: './目标页面.md#细节' })
  assert.deepEqual(fromWiki, fromIndex)
})

test('未生成页面成为规范候选，站外链接保留绝对地址', () => {
  assert.deepEqual(normalizeWikiLink('/wiki/未生成_页面', baseContext), {
    kind: 'candidate',
    title: '未生成 页面',
    href: `${ORIGIN}/index.php?title=%E6%9C%AA%E7%94%9F%E6%88%90+%E9%A1%B5%E9%9D%A2`,
  })
  assert.deepEqual(normalizeWikiLink('https://rules.example.test/reference', baseContext), {
    kind: 'external',
    href: 'https://rules.example.test/reference',
  })
})

test('拒绝非正文链接', () => {
  const cases = [
    ['javascript:alert(1)', 'dangerous-protocol'],
    ['data:text/html,boom', 'dangerous-protocol'],
    ['http://rules.example.test/page', 'insecure-protocol'],
    ['/index.php?title=特殊:用户登录', 'blocked-namespace'],
    ['/index.php?title=普通页面&action=edit', 'non-view-action'],
    ['/index.php?title=普通页面&redlink=1', 'red-link'],
  ]
  for (const [href, reason] of cases) {
    assert.deepEqual(normalizeWikiLink(href, baseContext), { kind: 'rejected', href, reason })
  }
})

test('构造固定修订页面地址和 API 地址', () => {
  const api = new URL(buildTitleApiUrl('目标页面', ORIGIN))
  assert.equal(api.pathname, '/api.php')
  assert.equal(api.searchParams.get('titles'), '目标页面')
  assert.equal(api.searchParams.get('rvslots'), 'main')
  assert.equal(api.searchParams.get('formatversion'), '2')
  const page = new URL(buildPageUrl('目标页面', 42, ORIGIN))
  assert.equal(page.searchParams.get('oldid'), '42')
})

test('解析 API 响应并拒绝错误返回', () => {
  const payload = { query: { pages: [{ pageid: 7, title: '目标页面', revisions: [{ revid: 42, parentid: 41, timestamp: '2026-01-01T00:00:00Z', sha1: 'abc', slots: { main: { contentmodel: 'wikitext', content: '正文' } } }] }] } }
  assert.deepEqual(parseRevisionApiResponse(JSON.stringify(payload)), {
    pageId: 7, title: '目标页面', revision: 42, parentRevision: 41, revisedAt: '2026-01-01T00:00:00Z', mediawikiSha1: 'abc', content: '正文',
  })
  assert.throws(() => parseRevisionApiResponse('not json'), /无效 JSON/)
  assert.throws(() => parseRevisionApiResponse(JSON.stringify({ error: { code: 'bad' } })), /MediaWiki API 错误/)
  assert.throws(() => parseRevisionApiResponse(JSON.stringify({ query: { pages: [{ missing: true }] } })), /找不到该页面/)
})

test('HTTP 客户端限制域名、不跟随重定向、重试限流', async () => {
  const calls = []
  const responses = [
    new Response('busy', { status: 429, headers: { 'retry-after': '0' } }),
    new Response('ok', { status: 200, headers: { 'content-length': '2' } }),
  ]
  const client = createHttpClient({
    request: { ...requestOptions, minIntervalMs: 0, retries: 1 },
    allowedOrigins: [ORIGIN],
    sleep: async () => {},
    fetchImpl: async (url, init) => {
      calls.push({ url, init })
      return responses.shift()
    },
  })
  const result = await client.getText(`${ORIGIN}/api.php`, {})
  assert.equal(result.body, 'ok')
  assert.equal(calls.length, 2)
  assert.equal(calls[0].init.redirect, 'error')
  assert.match(calls[0].init.headers['User-Agent'], /ClocktowerWikiSync/)
  await assert.rejects(
    createHttpClient({ request: { ...requestOptions, minIntervalMs: 0, retries: 0 }, allowedOrigins: [ORIGIN], fetchImpl: async () => new Response('no', { status: 404 }) }).getText(`${ORIGIN}/x`),
    /HTTP 请求失败：404/,
  )
  await assert.rejects(
    createHttpClient({ request: { ...requestOptions, minIntervalMs: 0, retries: 0, maxResponseBytes: 5 }, allowedOrigins: [ORIGIN], fetchImpl: async () => new Response('x'.repeat(20), { status: 200 }) }).getText(`${ORIGIN}/x`),
    /响应体超过上限/,
  )
})

test('离线同步写到 角色名.md，已有角色页保留本地链接', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'botc-wiki-'))
  try {
    const html = fixture('page.fixture.html').replaceAll('示例页面', '目标页面').replace('oldid=42', 'oldid=88')
    const wikitext = '目标页面正文'
    const api = { query: { pages: [{ pageid: 7, title: '目标页面', revisions: [{ revid: 88, parentid: 41, timestamp: '2026-01-01T00:00:00Z', sha1: 'abc', slots: { main: { contentmodel: 'wikitext', content: wikitext } } }] }] } }
    const requested = []
    const fetchImpl = async (url) => {
      requested.push(url)
      if (url.includes('/api.php')) return new Response(JSON.stringify(api), { status: 200 })
      return new Response(html, { status: 200 })
    }
    const result = await synchronize({
      titles: ['目标页面', '目标页面'],
      outputDir: dir,
      request: { ...requestOptions, minIntervalMs: 0 },
      fetchImpl,
    })
    assert.equal(result.ok, true)
    assert.equal(result.pages.length, 1)
    const file = path.join(dir, '目标页面.md')
    assert.ok(existsSync(file))
    const markdown = readFileSync(file, 'utf8')
    assert.match(markdown, /^# 目标页面\n/)
    assert.match(markdown, /\[已选择页面\]\(\.\/目标页面\.md#细节\)/)
    assert.equal(requested.length, 2)
    assert.equal(result.pages[0].revision, 88)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('离线 --missing-only 跳过已有页面，只抓缺页并保持默认刷新行为', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'botc-wiki-missing-'))
  try {
    const html = fixture('page.fixture.html')
      .replaceAll('示例页面', '缺页页面')
      .replace('oldid=42', 'oldid=99')
    const api = { query: { pages: [{ pageid: 8, title: '缺页页面', revisions: [{ revid: 99, parentid: 42, timestamp: '2026-01-01T00:00:00Z', sha1: 'abc', slots: { main: { contentmodel: 'wikitext', content: '缺页正文' } } }] }] } }
    const requested = []
    const fetchImpl = async (url) => {
      requested.push(url)
      if (url.includes('/api.php')) return new Response(JSON.stringify(api), { status: 200 })
      return new Response(html, { status: 200 })
    }
    writeFileSync(path.join(dir, '已有页面.md'), '本机旧内容')
    const result = await synchronize({
      titles: ['已有页面', '缺页页面', '../越界'],
      outputDir: dir,
      missingOnly: true,
      request: { ...requestOptions, minIntervalMs: 0 },
      fetchImpl,
    })
    assert.equal(result.ok, false)
    assert.deepEqual(result.skipped, ['已有页面'])
    assert.deepEqual(result.failures.map((item) => item.code), ['invalid-title'])
    assert.equal(result.pages.length, 1)
    assert.equal(result.pages[0].title, '缺页页面')
    assert.ok(requested.length === 2, '只请求缺页，不请求已有页面')
    assert.equal(readFileSync(path.join(dir, '已有页面.md'), 'utf8'), '本机旧内容')
    assert.ok(existsSync(path.join(dir, '缺页页面.md')))
    const options = parseArguments(['--missing-only', '已有页面', '缺页页面'])
    assert.equal(options.missingOnly, true)

    const refreshHtml = fixture('page.fixture.html').replaceAll('示例页面', '已有页面').replace('oldid=42', 'oldid=77')
    const refreshApi = { query: { pages: [{ pageid: 9, title: '已有页面', revisions: [{ revid: 77, parentid: 42, timestamp: '2026-01-01T00:00:00Z', sha1: 'def', slots: { main: { contentmodel: 'wikitext', content: '新正文' } } }] }] } }
    const refresh = await synchronize({
      titles: ['已有页面'],
      outputDir: dir,
      request: { ...requestOptions, minIntervalMs: 0 },
      fetchImpl: async (url) => new Response(url.includes('/api.php') ? JSON.stringify(refreshApi) : refreshHtml, { status: 200 }),
    })
    assert.equal(refresh.ok, true)
    assert.equal(refresh.pages.length, 1)
    assert.notEqual(readFileSync(path.join(dir, '已有页面.md'), 'utf8'), '本机旧内容', '默认行为仍刷新已有页面')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('离线同步遇到失败继续其他页面并返回非零状态', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'botc-wiki-'))
  try {
    const result = await synchronize({
      titles: ['不存在页面', '../越界'],
      outputDir: dir,
      request: { ...requestOptions, minIntervalMs: 0 },
      fetchImpl: async () => new Response(JSON.stringify({ query: { pages: [{ missing: true }] } }), { status: 200 }),
    })
    assert.equal(result.ok, false)
    assert.deepEqual(result.failures.map((item) => item.code), ['page-not-found', 'invalid-title'])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('命令行接受显式标题和可选 --script', () => {
  assert.deepEqual(parseArguments(['钟表匠', '共情者']).titles, ['钟表匠', '共情者'])
  const dir = mkdtempSync(path.join(tmpdir(), 'botc-wiki-script-'))
  try {
    const scriptPath = path.join(dir, 'script.json')
    writeFileSync(scriptPath, JSON.stringify([
      { id: '_meta', name: '剧本' },
      { id: '1', name: '钟表匠' },
      { id: '2', name: '共情者' },
    ]))
    assert.deepEqual(readScriptRoles(scriptPath), ['钟表匠', '共情者'])
    const options = parseArguments(['杂耍艺人', '--script', scriptPath, '--out', dir])
    assert.equal(options.output, dir)
    assert.deepEqual(collectTitles(options), ['杂耍艺人', '钟表匠', '共情者'])
    assert.throws(() => collectTitles(parseArguments([])), /请给出角色名/)
    assert.throws(() => parseArguments(['--bad']), /未知参数/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
