import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { clean } from './cleaner.mjs'
import { WikiError, asWikiError } from './errors.mjs'
import { createHttpClient } from './http.mjs'
import { buildTitleApiUrl, buildPageUrl, normalizeTitle, parseRevisionApiResponse } from './mediawiki.mjs'

export const WIKI_ORIGIN = 'https://clocktower-wiki.gstonegames.com'

export const requestOptions = {
  userAgent: 'ClocktowerWikiSync/0.1 (+https://github.com/MilkyBoat)',
  minIntervalMs: 1000,
  timeoutMs: 15000,
  retries: 2,
  maxResponseBytes: 4 * 1024 * 1024,
}

const sha256 = (value) => createHash('sha256').update(value).digest('hex')

// 角色名直接作为文件名，只拒绝会跑出输出目录的标题。
export const assertSafeTitle = (title) => {
  const normalized = normalizeTitle(title)
  if (!normalized || normalized === '.' || normalized === '..' || /[\\/]/.test(normalized)) {
    throw new WikiError('invalid-title', `标题不能用作文件名：${title}`)
  }
  return normalized
}

const writeFileAtomic = (target, content) => {
  fs.mkdirSync(path.dirname(target), { recursive: true })
  const temp = path.join(path.dirname(target), `.${path.basename(target)}.${process.pid}.tmp`)
  fs.writeFileSync(temp, content, 'utf8')
  fs.renameSync(temp, target)
}

const existingTitles = (outputDir) => {
  if (!fs.existsSync(outputDir)) return new Set()
  return new Set(
    fs
      .readdirSync(outputDir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith('.md'))
      .map((entry) => entry.name.slice(0, -3).normalize('NFC')),
  )
}

const syncOne = async ({ title, outputDir, origin, httpClient, selectedTitles, knownTitles, signal }) => {
  const apiResponse = await httpClient.getText(buildTitleApiUrl(title, origin), { signal })
  const revision = parseRevisionApiResponse(apiResponse.body)
  const pageUrl = buildPageUrl(title, revision.revision, origin)
  const htmlResponse = await httpClient.getText(pageUrl, { signal })
  const cleaned = clean({
    html: htmlResponse.body,
    sourceUrl: pageUrl,
    allowedOrigins: [origin],
    selectedTitles,
    knownTitles,
  })
  if (cleaned.page.title !== title) {
    throw new WikiError('title-mismatch', `抓到的标题是“${cleaned.page.title}”，不是“${title}”`)
  }
  if (cleaned.page.revision !== revision.revision) {
    throw new WikiError(
      'revision-mismatch',
      `HTML 修订 ${cleaned.page.revision} 与 API 修订 ${revision.revision} 不一致`,
    )
  }
  const filePath = path.join(outputDir, `${title}.md`)
  writeFileAtomic(filePath, cleaned.markdown)
  return {
    title,
    filePath,
    revision: revision.revision,
    revisedAt: revision.revisedAt,
    pageId: revision.pageId,
    sourceUrl: pageUrl,
    hashes: {
      wikitext: sha256(revision.content),
      html: sha256(htmlResponse.body),
      markdown: sha256(cleaned.markdown),
    },
    links: {
      selected: cleaned.links.selected.length,
      known: cleaned.links.known.length,
      candidates: cleaned.links.candidates.length,
      external: cleaned.links.external.length,
      rejected: cleaned.links.rejected.length,
    },
    stats: cleaned.stats,
  }
}

export const synchronize = async ({
  titles,
  outputDir,
  origin = WIKI_ORIGIN,
  request = requestOptions,
  fetchImpl,
  signal,
  missingOnly = false,
  onProgress = () => {},
}) => {
  const absoluteOutputDir = path.resolve(outputDir)
  const httpClient = createHttpClient({ request, allowedOrigins: [origin], fetchImpl })
  const knownTitles = existingTitles(absoluteOutputDir)
  const requestedTitles = titles.map((title) => {
    try {
      return assertSafeTitle(title)
    } catch {
      return null
    }
  }).filter(Boolean)
  const pages = []
  const skipped = []
  const failures = []
  const seen = new Set()
  for (const rawTitle of titles) {
    let title
    try {
      title = assertSafeTitle(rawTitle)
    } catch (error) {
      const failure = { title: rawTitle, code: asWikiError(error).code, message: error.message }
      failures.push(failure)
      onProgress({ title: rawTitle, stage: 'failure', failure })
      continue
    }
    if (seen.has(title)) continue
    seen.add(title)
    if (missingOnly && knownTitles.has(title)) {
      skipped.push(title)
      onProgress({ title, stage: 'skip' })
      continue
    }
    onProgress({ title, stage: 'start' })
    try {
      const page = await syncOne({ title, outputDir: absoluteOutputDir, origin, httpClient, selectedTitles: requestedTitles, knownTitles, signal })
      pages.push(page)
      onProgress({ title, stage: 'success', page })
    } catch (error) {
      if (signal?.aborted) throw signal.reason || error
      const normalized = asWikiError(error)
      const failure = { title, code: normalized.code, message: normalized.message }
      failures.push(failure)
      onProgress({ title, stage: 'failure', failure })
    }
  }
  return { ok: failures.length === 0, outputDir: absoluteOutputDir, pages, skipped, failures }
}
