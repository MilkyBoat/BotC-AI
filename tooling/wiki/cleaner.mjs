import * as cheerio from 'cheerio'
import TurndownService from 'turndown'
import { gfm } from 'turndown-plugin-gfm'
import { WikiError } from './errors.mjs'
import { normalizeWikiLink } from './mediawiki.mjs'

const REMOVE_SELECTORS = [
  'script',
  'style',
  'base',
  'link',
  'meta',
  'noscript',
  'iframe',
  'object',
  'embed',
  'form',
  'input',
  'button',
  'textarea',
  'select',
  'option',
  'canvas',
  'svg',
  'template',
  'audio',
  'video',
  'source',
  'track',
  '#toc',
  '.toc',
  '.mw-editsection',
  '.mw-jump-link',
  '.navbox',
  '.metadata',
  '.noprint',
  '.nomobile',
  '.printfooter',
  '.mw-references-wrap',
  '.reference',
]

const dedupe = (items, keyOf) => {
  const seen = new Set()
  return items.filter((item) => {
    const key = keyOf(item)
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

const parsePageIdentity = ($, sourceUrl) => {
  const title = $('h1.title, #firstHeading').first().text().trim().normalize('NFC')
  const permalink = $(
    '.printfooter a[href*="oldid="], #t-permalink a[href*="oldid="], link[rel="canonical"][href*="oldid="]',
  )
    .first()
    .attr('href')
  let revision = null
  if (permalink) {
    try {
      revision = Number(new URL(permalink, sourceUrl).searchParams.get('oldid'))
    } catch {
      revision = null
    }
  }
  if (!title || !Number.isInteger(revision) || revision <= 0) {
    throw new WikiError('missing-html-identity', 'HTML 中缺少页面标题或修订号')
  }
  return { title, revision, redirected: $('.redirectMsg, .redirectText').length > 0 }
}

const createTurndown = () => {
  const turndown = new TurndownService({
    headingStyle: 'atx',
    bulletListMarker: '-',
    codeBlockStyle: 'fenced',
    emDelimiter: '*',
    strongDelimiter: '**',
  })
  turndown.use(gfm)
  turndown.addRule('definition-term', { filter: 'dt', replacement: (content) => `\n\n**${content.trim()}**\n` })
  turndown.addRule('definition-description', { filter: 'dd', replacement: (content) => `: ${content.trim()}\n` })
  turndown.addRule('table-caption', { filter: 'caption', replacement: (content) => `\n\n**${content.trim()}**\n\n` })
  return turndown
}

const toTitleSet = (value) => new Set([...(value || [])].map((title) => String(title).normalize('NFC')))

// 纯函数：把 MediaWiki 固定修订 HTML 清洗成 Markdown，不访问网络、不写文件。
export const clean = ({ html, sourceUrl, allowedOrigins, selectedTitles = [], knownTitles = [] }) => {
  const $ = cheerio.load(html)
  const page = parsePageIdentity($, sourceUrl)
  const content = $('#mw-content-text .mw-parser-output, .mw-parser-output').first()
  if (!content.length) {
    throw new WikiError('missing-content-container', 'HTML 中找不到 .mw-parser-output 正文容器')
  }

  const root = content.clone()
  let removedNodes = 0
  for (const selector of REMOVE_SELECTORS) {
    const matches = root.find(selector)
    removedNodes += matches.length
    matches.remove()
  }
  const comments = root
    .find('*')
    .addBack()
    .contents()
    .filter((_, node) => node.type === 'comment')
  removedNodes += comments.length
  comments.remove()

  const allowedOriginSet = new Set(allowedOrigins.map((value) => new URL(value).origin))
  const linkContext = {
    baseUrl: sourceUrl,
    allowedOrigins: allowedOriginSet,
    selectedTitles: toTitleSet(selectedTitles),
    knownTitles: toTitleSet(knownTitles),
  }
  const links = { selected: [], known: [], candidates: [], external: [], rejected: [] }

  root.find('a').each((_, element) => {
    const anchor = $(element)
    const rawHref = anchor.attr('href') || ''
    const normalized = normalizeWikiLink(rawHref, linkContext)
    if (normalized.kind === 'rejected') {
      links.rejected.push({ ...normalized, text: anchor.text().trim() })
      anchor.replaceWith(anchor.text())
      return
    }
    anchor.attr('href', normalized.href)
    const bucket = { selected: 'selected', known: 'known', candidate: 'candidates', external: 'external' }[normalized.kind]
    if (bucket) links[bucket].push(normalized)
  })

  let rejectedImages = 0
  root.find('img').each((_, element) => {
    const image = $(element)
    const rawSource = image.attr('src') || ''
    let url = null
    try {
      url = new URL(rawSource, sourceUrl)
    } catch {
      url = null
    }
    if (!url || url.protocol !== 'https:' || !allowedOriginSet.has(url.origin) || url.username || url.password) {
      rejectedImages += 1
      image.replaceWith(image.attr('alt') || '')
      return
    }
    const alt = image.attr('alt') || ''
    const title = image.attr('title')
    for (const attribute of Object.keys(element.attribs || {})) image.removeAttr(attribute)
    image.attr('src', url.href).attr('alt', alt)
    if (title) image.attr('title', title)
  })

  let removedAttributes = 0
  root.find('*').each((_, element) => {
    for (const attribute of Object.keys(element.attribs || {})) {
      const safeTableAttribute = ['td', 'th'].includes(element.tagName) && ['colspan', 'rowspan'].includes(attribute)
      const safeLinkAttribute = element.tagName === 'a' && attribute === 'href'
      const safeImageAttribute = element.tagName === 'img' && ['src', 'alt', 'title'].includes(attribute)
      if (!safeTableAttribute && !safeLinkAttribute && !safeImageAttribute) {
        $(element).removeAttr(attribute)
        removedAttributes += 1
      }
    }
  })

  const bodyMarkdown = createTurndown().turndown(root.html() || '')
  const normalizedBody = bodyMarkdown
    .replace(/\r\n?/g, '\n')
    .replace(/^(\s*)([-*+]|\d+\.)\s{2,}/gm, '$1$2 ')
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/g, ''))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  if (!normalizedBody) throw new WikiError('empty-cleaned-content', '正文清洗后为空')
  const markdown = `# ${page.title}\n\n${normalizedBody}\n`

  return {
    page,
    markdown,
    links: {
      selected: dedupe(links.selected, ({ title, href }) => `${title}|${href}`),
      known: dedupe(links.known, ({ title, href }) => `${title}|${href}`),
      candidates: dedupe(links.candidates, ({ title }) => title),
      external: dedupe(links.external, ({ href }) => href),
      rejected: dedupe(links.rejected, ({ href, reason }) => `${href}|${reason}`),
    },
    stats: {
      removedNodes,
      removedAttributes,
      rejectedLinks: links.rejected.length,
      rejectedImages,
      candidateLinks: links.candidates.length,
      selectedLinks: links.selected.length,
      knownLinks: links.known.length,
      sourceHtmlBytes: Buffer.byteLength(html),
      markdownBytes: Buffer.byteLength(markdown),
    },
  }
}
