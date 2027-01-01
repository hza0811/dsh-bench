/**
 * Search core for the Bench dsh web_search provider.
 *
 * Engines (best-effort, all via global fetch so the Runner proxy/CA apply):
 *   - toutiao      so.toutiao.com SSR results (reliable, strong CN + usable EN)
 *   - baidu-m      m.baidu.com mobile results, needs homepage cookie warmup
 *   - sogou-m      m.sogou.com mobile results (cookie warmup + captcha detection)
 *   - so-m         m.so.com mobile results (cookie warmup + captcha detection)
 *   - bing-rss     cn.bing.com RSS (last resort; results are relevance-filtered)
 *
 * Each engine has its own cookie jar, request queue, cooldown and parser, so a
 * captcha/blocked page on one engine does not poison the whole search.
 */

export const UA_DESKTOP = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'
export const UA_MOBILE = 'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Mobile Safari/537.36'

function decodeEntities(text) {
  return String(text || '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/&nbsp;|&ensp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex) => {
      try { return String.fromCodePoint(parseInt(hex, 16)) } catch { return '' }
    })
    .replace(/&#(\d+);/g, (_m, dec) => {
      try { return String.fromCodePoint(parseInt(dec, 10)) } catch { return '' }
    })
}

function stripTags(html) {
  return decodeEntities(
    String(html || '')
      .replace(/<!--[\s\S]*?-->/g, ' ')
      .replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/gi, ' ')
      .replace(/<[^>]+>/g, ' '),
  ).replace(/\s+/g, ' ').trim()
}

// ---------------------------------------------------------------------------
// Cookies, queues, cooldowns
// ---------------------------------------------------------------------------

class CookieJar {
  constructor() { this.cookies = new Map() }
  header() { return [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ') }
  store(res) {
    let list = []
    try { list = res.headers.getSetCookie ? res.headers.getSetCookie() : [] } catch {}
    if ((!list || list.length === 0) && res.headers.get('set-cookie')) list = [res.headers.get('set-cookie')]
    for (const raw of list || []) {
      const first = String(raw).split(';')[0]
      const eq = first.indexOf('=')
      if (eq <= 0) continue
      const name = first.slice(0, eq).trim()
      const value = first.slice(eq + 1).trim()
      if (name) this.cookies.set(name, value)
    }
  }
}

const JARS = new Map()
const WARMED = new Set()
const HEALTH = new Map()

class EngineBlockedError extends Error {}

class SerialQueue {
  constructor(maxConcurrent, minInterval) {
    this.max = Math.max(1, maxConcurrent)
    this.interval = Math.max(0, minInterval)
    this.active = 0
    this.last = 0
    this.queue = []
  }
  run(fn) {
    return new Promise((resolve, reject) => {
      this.queue.push({ fn, resolve, reject })
      this.pump()
    })
  }
  pump() {
    if (this.active >= this.max || this.queue.length === 0) return
    const item = this.queue.shift()
    const wait = Math.max(0, this.last + this.interval - Date.now())
    this.active++
    setTimeout(async () => {
      this.last = Date.now()
      try { item.resolve(await item.fn()) } catch (error) { item.reject(error) } finally {
        this.active--
        this.pump()
      }
    }, wait)
  }
}

const QUEUES = {
  toutiao: new SerialQueue(2, 150),
  'baidu-m': new SerialQueue(1, 900),
  'sogou-m': new SerialQueue(1, 500),
  'so-m': new SerialQueue(1, 500),
  'bing-rss': new SerialQueue(1, 200),
}

function jarOf(name) {
  if (!JARS.has(name)) JARS.set(name, new CookieJar())
  return JARS.get(name)
}

function healthOf(name) {
  if (!HEALTH.has(name)) HEALTH.set(name, { cooldownUntil: 0, failures: 0 })
  return HEALTH.get(name)
}

function markBlocked(name, ms = 90_000) {
  const h = healthOf(name)
  h.failures++
  h.cooldownUntil = Date.now() + ms
}

function engineReady(name) {
  return Date.now() >= healthOf(name).cooldownUntil
}

async function fetchJar(name, url, headers, signal) {
  const jar = jarOf(name)
  const cookie = jar.header()
  const res = await fetch(url, {
    headers: {
      ...headers,
      ...(cookie ? { cookie } : {}),
    },
    redirect: 'follow',
    // Only an explicit caller abort propagates; no internal timeout cuts a request mid-flight.
    signal,
  })
  jar.store(res)
  return res
}

async function ensureWarm(name, origin, headers, signal) {
  if (WARMED.has(name)) return
  WARMED.add(name)
  try {
    const res = await fetchJar(name, origin, headers, signal)
    await res.text()
  } catch {
    // warmup is best-effort; the search itself will surface real failures
  }
}

// ---------------------------------------------------------------------------
// Parsers
// ---------------------------------------------------------------------------

function cleanTitle(text) {
  return stripTags(text).replace(/\s+/g, ' ').trim()
}

function toutiaoRealUrl(rawHref) {
  try {
    let href = decodeEntities(rawHref)
    if (/^\/\//.test(href)) href = 'https:' + href
    if (href.startsWith('/')) href = new URL(href, 'https://so.toutiao.com').href
    const parsed = new URL(href)
    let target = href
    if (parsed.hostname.endsWith('toutiao.com') && parsed.pathname.includes('/search/jump')) {
      target = parsed.searchParams.get('url') || ''
    }
    if (!target) return ''
    if (target.includes('h5_url=')) {
      try { target = new URL(target).searchParams.get('h5_url') || target } catch {}
    }
    if (!/^https?:\/\//i.test(target)) return ''
    const host = new URL(target).hostname.toLowerCase()
    if (host === 'so.toutiao.com' || host.endsWith('.so.toutiao.com')) return ''
    if (host === 'www.toutiao.com' && /^\/search/.test(new URL(target).pathname)) return ''
    if (host === 'toutiao.com' && /^\/search/.test(new URL(target).pathname)) return ''
    return target
  } catch {
    return ''
  }
}

function toutiaoSnippet(chunk) {
  let sn = ''
  const sum = /class="[^"]*\bl-natural_summary\b[^"]*"[^>]*>([\s\S]*?)<\/div>/i.exec(chunk)
  if (sum) sn = stripTags(sum[1])
  if (!sn) {
    const alt = /class="[^"]*\bline-clamp-(?:1|2|3)\b[^"]*"[^>]*>([\s\S]*?)<\/span>\s*<\/span>/i.exec(chunk)
    if (alt) sn = stripTags(alt[1])
  }
  if (!sn) return ''
  // Drop pure-statistics noise from video cards (e.g. "13.9万6124.8万...").
  if (/^[\d\s.:万wWkK亿+\-]+$/.test(sn)) return ''
  return sn.replace(/^(查看全文|展开全文|摘要[:：]?)\s*/, '').slice(0, 400)
}

export function parseToutiao(html, maxResults) {
  const out = []
  const seen = new Set()
  const headRe = /<a\b[^>]*class="[^"]*\bl-card-title\b[^"]*"[^>]*>([\s\S]*?)<\/a>/gi
  const heads = [...html.matchAll(headRe)]

  for (let i = 0; i < heads.length && out.length < maxResults; i++) {
    const head = heads[i]
    const hrefMatch = /href="([^"]+)"/i.exec(head[0])
    if (!hrefMatch) continue
    const url = toutiaoRealUrl(hrefMatch[1])
    if (!url || seen.has(url)) continue
    const title = cleanTitle(head[1])
    if (!title || /^(\s*图片\s*|查看更多|相关推荐|大家还在搜)/.test(title)) continue
    const nextStart = i + 1 < heads.length ? heads[i + 1].index : Math.min(html.length, head.index + head[0].length + 5000)
    const chunk = html.slice(head.index + head[0].length, nextStart)
    const snippet = toutiaoSnippet(chunk)
    seen.add(url)
    out.push({ url, title: title.slice(0, 200), snippet: snippet || undefined })
  }

  // Image/video/gallery cards do not use l-card-title for each tile. Extract
  // their jump links from any remaining anchors so the model still gets URLs.
  if (out.length < maxResults) {
    const jumpRe = /<a\b[^>]*href="([^"]*\/search\/jump\?[^"]*)"[^>]*>([\s\S]*?)<\/a>/gi
    let m
    while ((m = jumpRe.exec(html)) !== null && out.length < maxResults) {
      const url = toutiaoRealUrl(m[1])
      if (!url || seen.has(url)) continue
      const tag = m[0].slice(0, m[0].indexOf('>') + 1)
      const attrTitle = /\b(?:title|aria-label|alt)="([^"]+)"/i.exec(tag)
      const innerImgAlt = /<img\b[^>]*\balt="([^"]+)"/i.exec(m[2])
      let title = cleanTitle((attrTitle && attrTitle[1]) || (innerImgAlt && innerImgAlt[1]) || '')
      if (!title) {
        const text = cleanTitle(m[2])
        if (text.length >= 4 && text.length <= 160 && !/^查看|^更多|^\d+$/.test(text)) title = text
      }
      if (!title) {
        try { title = new URL(url).hostname.replace(/^www\./, '') + ' · ' + decodeURIComponent(new URL(url).pathname).slice(0, 80) } catch { title = '' }
      }
      if (!title) continue
      const around = html.slice(Math.max(0, m.index - 400), Math.min(html.length, m.index + m[0].length + 400))
      const snippet = stripTags(around).replace(title, '').slice(0, 300)
      seen.add(url)
      out.push({ url, title: title.slice(0, 200), snippet: snippet || undefined })
    }
  }
  return out
}

export function parseBaiduMobile(html, maxResults) {
  const results = []
  const seen = new Set()
  const chunks = html.split(/<div[^>]*class="[^"]*\bc-result\b[^"]*\bresult\b[^"]*"/).slice(1)
  for (const chunk of chunks) {
    if (results.length >= maxResults) break
    const h3 = /<h3[^>]*>([\s\S]*?)<\/h3>/i.exec(chunk)
    if (!h3) continue
    const title = cleanTitle(h3[1])
    if (!title || title.length < 2) continue
    const logMatch = /data-log='([^']+)'/i.exec(chunk) || /data-log="([^"]+)"/i.exec(chunk)
    let url = ''
    if (logMatch) {
      const raw = logMatch[1]
      try {
        const obj = JSON.parse(raw)
        url = String(obj.mu || obj.default_url || obj.dataUrl || '')
      } catch {
        const mu = /"mu"\s*:\s*"([^"]+)"/i.exec(raw)
        if (mu) url = mu[1]
      }
    }
    if (!url) {
      const dataUrl = /\bdata-url="([^"]+)"/i.exec(chunk) || /\bdata-log='[^']*"mu":"([^"]+)"/i.exec(chunk)
      if (dataUrl) url = decodeEntities(dataUrl[1])
    }
    url = decodeEntities(url).replace(/\\\//g, '/')
    if (!/^https?:\/\//i.test(url)) continue
    if (seen.has(url)) continue
    let snippet = ''
    const rest = chunk.slice(h3.index + h3[0].length)
    const pure = /data-module="pure-summary"[^>]*>([\s\S]{0,4000}?)(?:<\/section>|<\/article>|data-module="bottom")/i.exec(rest)
    if (pure) snippet = stripTags(pure[1])
    if (!snippet) snippet = stripTags(rest.slice(0, 1800))
    snippet = snippet.replace(title, '').replace(/^(查看全文|展开|摘要)\s*/, '').slice(0, 400)
    if (/^[\d\s.:万wWkK亿+\-]+$/.test(snippet)) snippet = ''
    seen.add(url)
    results.push({ url, title: title.slice(0, 200), snippet: snippet || undefined })
  }
  return results
}

function parseSoCards(html, maxResults) {
  const results = []
  const seen = new Set()
  const chunks = html.split(/<div[^>]*class="[^"]*g-card res-list/).slice(1)
  for (const chunk of chunks) {
    if (results.length >= maxResults) break
    const titleMatch = /<h3[^>]*>([\s\S]*?)<\/h3>/i.exec(chunk)
    if (!titleMatch) continue
    const title = stripTags(titleMatch[1])
    if (!title) continue
    let link = ''
    const pc = /data-pcurl="([^"]+)"/i.exec(chunk)
    if (pc) link = decodeEntities(pc[1])
    if (!link) {
      const jump = /[?&]u=([^&"']+)/i.exec(chunk)
      if (jump) {
        try { link = decodeURIComponent(decodeEntities(jump[1])) } catch { link = '' }
      }
    }
    if (!/^https?:\/\//i.test(link)) continue
    try {
      const host = new URL(link).hostname.toLowerCase()
      if (host === 'so.com' || host.endsWith('.so.com')) continue
    } catch { continue }
    if (/相关推荐|其他人还搜|相关书籍|其他人还在搜/.test(title)) continue
    if (seen.has(link)) continue
    seen.add(link)
    let snippet = ''
    const sum = /<(?:div|p)[^>]*class="[^"]*(?:summary2|summary|res-expand|res-con)[^"]*"[^>]*>([\s\S]*?)<\/(?:div|p)>/i.exec(chunk)
    if (sum) snippet = stripTags(sum[1])
    if (!snippet) {
      const p = /<p[^>]*>([\s\S]*?)<\/p>/i.exec(chunk)
      if (p) snippet = stripTags(p[1])
    }
    if (!snippet) snippet = stripTags(chunk).slice(0, 220)
    results.push({ url: link, title: title.slice(0, 200), snippet: snippet ? snippet.slice(0, 400) : undefined })
  }
  return results
}

function parseSogou(html, maxResults) {
  const results = []
  const seen = new Set()
  const heads = [...html.matchAll(/<h3[^>]*>([\s\S]*?)<\/h3>/g)]
  for (let k = 0; k < heads.length && results.length < maxResults; k++) {
    const head = heads[k]
    const title = stripTags(head[1])
    if (!title || /大家还在搜|相关搜索|热搜/.test(title)) continue
    const pre = html.slice(Math.max(0, head.index - 4000), head.index)
    const pcs = [...pre.matchAll(/pcurl=([^&"']+)/g)]
    if (pcs.length === 0) continue
    let link = ''
    try { link = decodeURIComponent(pcs[pcs.length - 1][1]) } catch { continue }
    if (!/^https?:\/\//i.test(link)) continue
    try {
      const host = new URL(link).hostname.toLowerCase()
      if (host === 'sogou.com' || host.endsWith('.sogou.com')) continue
    } catch { continue }
    if (seen.has(link)) continue
    seen.add(link)
    const end = k + 1 < heads.length ? heads[k + 1].index : Math.min(html.length, head.index + 4000)
    let chunk = html.slice(head.index + head[0].length, end)
      .replace(/<script[\s\S]*?<\/script>/g, ' ')
      .replace(/<style[\s\S]*?<\/style>/g, ' ')
    let snippet = stripTags(chunk)
    if (snippet.startsWith(title)) snippet = snippet.slice(title.length).trim()
    snippet = snippet.replace(/^(查看全文|快照|百度快照|查看)\s*/, '').slice(0, 400)
    results.push({ url: link, title: title.slice(0, 200), snippet: snippet || undefined })
  }
  return results
}

function parseRssItems(xml) {
  const items = []
  const itemRe = /<item>([\s\S]*?)<\/item>/gi
  let m
  while ((m = itemRe.exec(xml)) !== null) {
    const block = m[1]
    const pick = (tag) => {
      const mm = new RegExp(`<${tag}>([\\s\\S]*?)<\\/${tag}>`, 'i').exec(block)
      return mm ? decodeEntities(mm[1]).trim() : ''
    }
    const link = pick('link')
    if (!link) continue
    items.push({ url: link, title: pick('title') || undefined, snippet: pick('description') || undefined })
  }
  return items
}

// ---------------------------------------------------------------------------
// Engine implementations
// ---------------------------------------------------------------------------

async function searchToutiaoRaw(query, limit, signal) {
  const url = `https://so.toutiao.com/search?keyword=${encodeURIComponent(query)}`
  // Desktop UA currently receives server-rendered result cards; the mobile UA
  // sometimes gets a JS-only shell page with no result text in the HTML.
  const res = await fetchJar('toutiao', url, {
    'user-agent': UA_DESKTOP,
    'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
    accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    referer: 'https://so.toutiao.com/',
  }, signal)
  if (!res.ok) throw new Error(`toutiao HTTP ${res.status}`)
  const html = await res.text()
  if (html.length < 50_000 || /安全验证|请输入验证码/.test(html.slice(0, 20_000))) {
    throw new EngineBlockedError('toutiao returned a block page')
  }
  return parseToutiao(html, limit)
}

async function searchBaiduMobileRaw(query, limit, signal) {
  const headers = {
    'user-agent': UA_MOBILE,
    'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
    accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  }
  await ensureWarm('baidu-m', 'https://m.baidu.com/', headers, signal)
  const res = await fetchJar('baidu-m', `https://m.baidu.com/s?word=${encodeURIComponent(query)}`, {
    ...headers,
    referer: 'https://m.baidu.com/',
  }, signal)
  if (!res.ok) throw new Error(`baidu-m HTTP ${res.status}`)
  const html = await res.text()
  if (html.length < 5000 || /安全验证|验证码/.test(html.slice(0, 3000))) {
    throw new EngineBlockedError('baidu-m returned a captcha page')
  }
  return parseBaiduMobile(html, limit)
}

async function searchSogouRaw(query, limit, signal) {
  const headers = {
    'user-agent': UA_MOBILE,
    'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
    accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  }
  await ensureWarm('sogou-m', 'https://m.sogou.com/', headers, signal)
  const res = await fetchJar('sogou-m', `https://m.sogou.com/web/searchList.jsp?keyword=${encodeURIComponent(query)}`, {
    ...headers,
    referer: 'https://m.sogou.com/',
  }, signal)
  if (!res.ok) throw new Error(`sogou-m HTTP ${res.status}`)
  const html = await res.text()
  if (/captcha|antispider/i.test(res.url || '') || /anticaptcha|验证码/.test(html) || html.length < 8000) {
    throw new EngineBlockedError('sogou-m returned a captcha page')
  }
  return parseSogou(html, limit)
}

async function searchSoRaw(query, limit, signal) {
  const headers = {
    'user-agent': UA_MOBILE,
    'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
    accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  }
  await ensureWarm('so-m', 'https://m.so.com/', headers, signal)
  const res = await fetchJar('so-m', `https://m.so.com/s?q=${encodeURIComponent(query)}`, {
    ...headers,
    referer: 'https://m.so.com/',
  }, signal)
  if (!res.ok) throw new Error(`so-m HTTP ${res.status}`)
  const html = await res.text()
  const title = stripTags(/<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1] || '')
  if (/验证|异常/.test(title) || /qcaptcha|访问异常/.test(html) || html.length < 10_000) {
    throw new EngineBlockedError(`so-m blocked the request: ${title}`)
  }
  return parseSoCards(html, limit)
}

async function searchBingRssRaw(query, limit, signal) {
  const url = `https://cn.bing.com/search?q=${encodeURIComponent(query)}&format=rss&count=${Math.max(10, limit || 10)}`
  const res = await fetchJar('bing-rss', url, {
    'user-agent': UA_DESKTOP,
    'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
    accept: 'application/rss+xml, application/xml, text/xml, */*',
  }, signal)
  if (!res.ok) throw new Error(`bing-rss HTTP ${res.status}`)
  const xml = await res.text()
  return parseRssItems(xml).slice(0, limit)
}

const ENGINES = {
  toutiao: { run: searchToutiaoRaw, strict: false },
  'baidu-m': { run: searchBaiduMobileRaw, strict: true },
  'sogou-m': { run: searchSogouRaw, strict: true },
  'so-m': { run: searchSoRaw, strict: true },
  'bing-rss': { run: searchBingRssRaw, strict: true },
}

// ---------------------------------------------------------------------------
// Relevance scoring & orchestration
// ---------------------------------------------------------------------------

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'what', 'which', 'when', 'where', 'who', 'how', 'why',
  'is', 'are', 'was', 'were', 'be', 'been', 'of', 'in', 'on', 'at', 'to', 'a', 'an', 'or', 'by',
  'song', 'video', 'official', 'feat', 'ft', 'full', 'episode', 'part', 'season',
])

function queryTokens(query) {
  const s = String(query || '').toLowerCase()
  const tokens = new Set()
  for (const w of s.match(/[a-z0-9][a-z0-9'\-]*/g) || []) {
    if (w.length < 2 || STOP_WORDS.has(w)) continue
    tokens.add(w)
  }
  for (const run of s.match(/[\u3400-\u9fff]+/g) || []) {
    const chars = Array.from(run)
    if (chars.length === 1) continue
    for (let i = 0; i + 1 < chars.length; i++) tokens.add(chars[i] + chars[i + 1])
    if (chars.length >= 2 && chars.length <= 3) tokens.add(run)
  }
  return [...tokens]
}

function normalizeText(text) {
  return String(text || '').toLowerCase().replace(/\s+/g, '')
}

export function relevanceScore(item, tokens) {
  if (!tokens || tokens.length === 0) return 1
  const title = normalizeText(item.title)
  const body = normalizeText(`${item.title || ''} ${item.snippet || ''}`)
  let hits = 0
  let titleHits = 0
  for (const token of tokens) {
    if (body.includes(token)) {
      hits++
      if (title.includes(token)) titleHits++
    }
  }
  return (hits + titleHits * 0.5) / (tokens.length * 1.5)
}

export function matchedTokenCount(item, tokens) {
  const body = normalizeText(`${item.title || ''} ${item.snippet || ''}`)
  let hits = 0
  for (const token of tokens) if (body.includes(token)) hits++
  return hits
}

function canonicalUrl(raw) {
  try {
    const u = new URL(decodeEntities(raw))
    if (!/^https?:$/.test(u.protocol)) return ''
    u.hash = ''
    for (const key of [...u.searchParams.keys()]) {
      if (/^(utm_|spm$|from$|share|original_source|traffic_source|in_ogs|in_tfs|upstream_biz|bsource|source$)/i.test(key)) u.searchParams.delete(key)
    }
    let s = u.href
    s = s.replace(/[?&]$/, '')
    return s
  } catch {
    return ''
  }
}

function simplifyQuery(query) {
  return String(query || '')
    .replace(/[《》〈〉“”"'‘’？?！!，,。.；;：:()（）【】\[\]]/g, ' ')
    .replace(/(请问|帮我查一下|帮我查|查一下|是多少|是什么|什么时候|是哪一年|哪一年|在哪里|有哪些|怎么样|怎么)/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function pushUnique(target, seen, items) {
  let added = 0
  for (const item of items) {
    if (!item || !item.url || !item.title) continue
    const url = canonicalUrl(item.url)
    if (!url || seen.has(url)) continue
    if (/\.(?:png|jpe?g|gif|webp|svg|css|js)(?:\?|$)/i.test(new URL(url).pathname)) continue
    seen.add(url)
    target.push({
      url,
      title: cleanTitle(item.title).slice(0, 220) || url,
      snippet: item.snippet ? cleanTitle(item.snippet).slice(0, 480) : undefined,
    })
    added++
  }
  return added
}

// Short-lived result cache: repeated/long-tail queries and batch retries often
// repeat the same terms within one task.
const SEARCH_CACHE = new Map()
const SEARCH_CACHE_TTL_MS = 120_000
const SEARCH_CACHE_MAX = 80

/**
 * Search the live web. Returns an array of {url,title,snippet}, or throws the
 * last engine error when every engine failed with an error.
 */
export async function searchWeb(query, limit = 10, signal) {
  const q = String(query || '').trim()
  if (!q) return []
  const max = Math.max(1, Math.min(20, Number(limit) || 10))
  const cacheKey = `${q.toLowerCase().replace(/\s+/g, ' ').slice(0, 240)}|${max}`
  const cached = SEARCH_CACHE.get(cacheKey)
  if (cached && Date.now() - cached.at < (cached.items.length > 0 ? SEARCH_CACHE_TTL_MS : 20_000)) {
    return cached.items.slice()
  }
  const hasCJK = /[\u3400-\u9fff]/.test(q)
  const tokens = queryTokens(q)
  const variant = simplifyQuery(q)
  const queries = [q]
  if (variant && variant !== q && variant.length >= 2) queries.push(variant)

  const order = hasCJK
    ? ['baidu-m', 'toutiao', 'sogou-m', 'so-m', 'bing-rss']
    : ['baidu-m', 'so-m', 'toutiao', 'sogou-m', 'bing-rss']

  const sources = []
  const seen = new Set()
  const errors = []
  const targetCount = Math.min(max, hasCJK ? 6 : 4)
  let enginesWithHits = 0
  let anyEngineSuccess = false

  // Collect from at least two engines whenever they are healthy: Toutiao alone
  // can return off-topic entries for long-tail/English queries, while another
  // engine may surface the exact official page.  Never give up before trying
  // every healthy engine when earlier ones are blocked or irrelevant.
  const enough = () => (sources.length >= targetCount && enginesWithHits >= 2) || sources.length >= max

  outer: for (const engineName of order) {
    if (enough()) break
    if (!engineReady(engineName)) continue
    const engine = ENGINES[engineName]
    const tries = (engineName === 'toutiao' || engineName === 'baidu-m') ? queries : [q]
    let engineHadSuccess = false
    for (const queryText of tries) {
      if (enough()) break
      try {
        const raw = await QUEUES[engineName].run(() => engine.run(queryText, Math.min(max, 12), signal))
        engineHadSuccess = true
        anyEngineSuccess = true
        healthOf(engineName).failures = 0
        let usable = raw
        const minHits = tokens.length >= 4 ? 2 : 1
        if (engine.strict) {
          usable = raw.filter((item) => relevanceScore(item, tokens) >= 0.25 && matchedTokenCount(item, tokens) >= minHits)
        } else if (tokens.length >= 2) {
          // Lenient filter for the loose engine: drop clearly off-topic hits
          // (e.g. unrelated encyclopedia pages) while keeping broad matches.
          const loose = raw.filter((item) => matchedTokenCount(item, tokens) >= 1 && relevanceScore(item, tokens) >= 0.12)
          if (loose.length > 0) usable = loose
        }
        const added = pushUnique(sources, seen, usable)
        if (added > 0) enginesWithHits++
      } catch (error) {
        errors.push(error)
        if (error instanceof EngineBlockedError) {
          markBlocked(engineName, 120_000)
          break
        }
        if (!engineHadSuccess) markBlocked(engineName, 25_000)
        break
      }
      // If the primary engine already produced enough results, do not spend
      // another request on the simplified variant.
      if (enough()) break outer
    }
  }

  if (sources.length === 0 && errors.length > 0 && !anyEngineSuccess) throw errors[errors.length - 1]
  let ranked = sources
  if (tokens.length >= 2) {
    ranked = sources
      .map((item, idx) => ({ item, idx, score: relevanceScore(item, tokens) }))
      .sort((a, b) => (b.score - a.score) || (a.idx - b.idx))
      .map((x) => x.item)
  }
  const result = ranked.slice(0, max)
  if (SEARCH_CACHE.size >= SEARCH_CACHE_MAX) {
    const oldest = SEARCH_CACHE.keys().next().value
    if (oldest !== undefined) SEARCH_CACHE.delete(oldest)
  }
  SEARCH_CACHE.set(cacheKey, { at: Date.now(), items: result })
  return result.slice()
}

export const __test = { queryTokens, simplifyQuery, parseToutiao, parseBaiduMobile, parseSogou, parseSoCards, canonicalUrl, searchToutiaoRaw, searchBaiduMobileRaw, searchSogouRaw, searchSoRaw, searchBingRssRaw }