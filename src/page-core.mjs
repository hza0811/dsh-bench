/**
 * Robust page reader helpers: mirrors for blocked social sites, multi-UA
 * retries, readable-text/link extraction. Pure helpers live here so the
 * bench-web tools stay thin and easy to test.
 */

import { UA_DESKTOP, UA_MOBILE } from './search-core.mjs'

const UA_IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1'

export const PAGE_UAS = [UA_DESKTOP, UA_IPHONE]

// Short-lived in-process cache: open_page is usually followed by extract_images
// on the same URL, so avoid fetching the same blocked page twice.
const PAGE_CACHE = new Map()
const PAGE_CACHE_TTL_MS = 90_000
const PAGE_CACHE_MAX = 24

function decodeEntities(text) {
  return String(text || '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&nbsp;|&ensp;|&emsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, h) => {
      try { return String.fromCodePoint(parseInt(h, 16)) } catch { return ' ' }
    })
    .replace(/&#(\d+);/g, (_m, d) => {
      try { return String.fromCodePoint(parseInt(d, 10)) } catch { return ' ' }
    })
}

/**
 * Alternate URLs that expose the same post/timeline when the primary host is
 * blocked by a visitor system or anti-bot page.
 */
export function mirrorCandidates(rawUrl) {
  const out = []
  try {
    const u = new URL(rawUrl)
    const host = u.hostname.toLowerCase()
    const path = u.pathname.replace(/\/+$/, '')
    // Weibo detail / status -> Sina News mirror (same numeric mid).
    let detailId = ''
    let m
    if ((m = /^\/(?:detail|status)\/([A-Za-z0-9]+)$/.exec(path))) detailId = m[1]
    else if ((m = /^\/\d+\/([A-Za-z0-9]{8,})$/.exec(path))) detailId = m[1]
    if (detailId && /(?:^|\.)(?:weibo\.com|weibo\.cn)$/.test(host)) {
      out.push(`https://www.sina.cn/news/detail/${detailId}.html`)
    }
    // Weibo user timeline -> Sina News media mirror.
    let uid = ''
    if (/^(?:www\.|m\.)?weibo\.(?:com|cn)$/.test(host)) {
      if ((m = /^\/u\/(\d+)$/.exec(path)) || (m = /^\/(\d{6,})$/i.exec(path))) uid = m[1]
      else if (host.startsWith('m.') && (m = /^\/profile\/(\d+)$/.exec(path))) uid = m[1]
    }
    if (uid) out.push(`https://www.sina.cn/media/${uid}`)
  } catch {
    // ignore malformed URL
  }
  return [...new Set(out)]
}

function isBlockedPage(status, html, finalUrl) {
  if (status === 401 || status === 403 || status === 429 || status === 503) return true
  const head = String(html || '').slice(0, 6000)
  if (/Sina Visitor System/i.test(head)) return true
  if (/安全验证|请输入验证码|访问异常|验证码|人机验证|滑动验证/.test(head)) return true
  if (/captcha|antispider/i.test(finalUrl || '') && /<title[^>]*>\s*(?:captcha|验证)/i.test(head)) return true
  if (String(html || '').length < 1200 && /<title[^>]*>\s*(?:403|404|forbidden|error|出错了)/i.test(head)) return true
  return false
}

async function fetchWithUa(url, ua, signal) {
  let referer = ''
  try { referer = new URL(url).origin + '/' } catch {}
  const res = await fetch(url, {
    headers: {
      'user-agent': ua,
      'accept-language': /iPhone|Android/i.test(ua) ? 'zh-CN,zh;q=0.9,en;q=0.8' : 'zh-CN,zh;q=0.9,en;q=0.8',
      accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,application/json;q=0.8,*/*;q=0.7',
      referer,
    },
    redirect: 'follow',
    // Only an explicit caller abort propagates; no internal timeout cuts a request mid-flight.
    signal,
  })
  return res
}

/**
 * Fetch a page with automatic mirror fallback (Weibo -> Sina) and browser UA
 * retries. Returns {res, text, url, mirrored, attempts}.
 */
export async function fetchPageRobust(rawUrl, { signal, maxBytes = 6_000_000 } = {}) {
  const cacheKey = String(rawUrl || '')
  const hit = PAGE_CACHE.get(cacheKey)
  if (hit && Date.now() - hit.at < PAGE_CACHE_TTL_MS) return hit.page
  const tries = [rawUrl, ...mirrorCandidates(rawUrl)]
  const attempts = []
  let lastError = null
  for (let ti = 0; ti < tries.length; ti++) {
    const target = tries[ti]
    const uas = ti === 0 ? PAGE_UAS : [UA_IPHONE]
    for (const ua of uas) {
      let res
      try {
        res = await fetchWithUa(target, ua, signal)
        const text = await res.text()
        attempts.push({ url: target, ua: ua.slice(0, 32), status: res.status, bytes: text.length })
        if (res.status === 404 || res.status === 410) {
          lastError = new Error(`HTTP ${res.status} for ${target}`)
          break
        }
        if (!res.ok || isBlockedPage(res.status, text, res.url || target)) {
          lastError = new Error(`HTTP ${res.status} or block page for ${target}`)
          continue
        }
        const page = {
          res,
          text: text.length > maxBytes ? text.slice(0, maxBytes) : text,
          url: res.url || target,
          mirrored: ti > 0,
          attempts,
        }
        if (PAGE_CACHE.size >= PAGE_CACHE_MAX) {
          const oldest = PAGE_CACHE.keys().next().value
          if (oldest !== undefined) PAGE_CACHE.delete(oldest)
        }
        PAGE_CACHE.set(cacheKey, { at: Date.now(), page })
        return page
      } catch (error) {
        lastError = error
        attempts.push({ url: target, ua: ua.slice(0, 32), error: error && error.message ? error.message : String(error) })
        // A network-level failure on the original will usually repeat across UAs; go to next URL.
        break
      }
    }
  }
  const err = new Error(`page fetch failed for ${rawUrl}: ${lastError ? lastError.message : 'blocked'}`)
  err.attempts = attempts
  throw err
}

function stripNoise(html) {
  return String(html || '')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|svg|canvas|template)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<(header|footer|nav|aside)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
}

/** Extract a readable text version of an HTML page. */
export function extractPageText(html) {
  let s = stripNoise(html)
  s = s.replace(/<(br|\/p|\/div|\/li|\/h[1-6]|\/tr|\/section|\/article|\/blockquote)\b[^>]*>/gi, '\n')
  s = s.replace(/<[^>]+>/g, ' ')
  s = decodeEntities(s)
  const lines = s.split(/\n+/).map(line => line.replace(/[ \t\r\f\v]+/g, ' ').trim()).filter(Boolean)
  // Drop tiny nav/action lines and exact duplicates while preserving order.
  const out = []
  const seen = new Set()
  for (const line of lines) {
    if (line.length < 2) continue
    if (/^(首页|登录|注册|更多|评论|点赞|转发|收藏|分享|返回顶部|上一页|下一页|新浪网|新浪新闻)$/.test(line)) continue
    if (seen.has(line)) continue
    seen.add(line)
    out.push(line)
  }
  return out.join('\n')
}

export function extractPageTitle(html) {
  const m = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(String(html || ''))
  return m ? decodeEntities(m[1]).replace(/\s+/g, ' ').trim() : ''
}

/** Extract visible links (title + absolute URL) from an HTML page. */
export function extractPageLinks(html, baseUrl, max = 24) {
  const seen = new Set()
  const out = []
  const base = (() => { try { return new URL(baseUrl) } catch { return null } })()
  if (!base) return out
  const re = /<a\b[^>]*href\s*=\s*(?:"([^"]+)"|'([^']+)')[^>]*>([\s\S]*?)<\/a>/gi
  let m
  while ((m = re.exec(String(html || ''))) !== null && out.length < max) {
    const raw = decodeEntities(m[1] || m[2] || '').trim()
    if (!raw || /^(?:javascript:|mailto:|tel:|#)/i.test(raw)) continue
    let abs
    try { abs = new URL(raw, base).href } catch { continue }
    if (!/^https?:\/\//i.test(abs)) continue
    const title = decodeEntities(m[3].replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim()
    if (!title || title.length < 2) continue
    if (seen.has(abs)) continue
    seen.add(abs)
    out.push({ url: abs, title: title.slice(0, 120) })
  }
  return out
}

/** If the body is JSON, render a readable truncated preview. */
export function formatJsonPreview(text, limit = 5000) {
  try {
    const obj = JSON.parse(text)
    const pretty = JSON.stringify(obj, null, 1)
    return pretty.length > limit ? pretty.slice(0, limit) + '\n…[truncated]' : pretty
  } catch {
    return ''
  }
}