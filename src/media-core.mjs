/**
 * Pure helpers for the multimodal web tools (image discovery, referers).
 */

function decodeEntities(text) {
  return String(text || '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&amp;/g, '&')
}

function parseAttrs(tag) {
  const attrs = {}
  const re = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/g
  let m
  while ((m = re.exec(tag)) !== null) {
    attrs[m[1].toLowerCase()] = decodeEntities(m[2] ?? m[3] ?? m[4] ?? '')
  }
  return attrs
}

function px(value) {
  if (value === undefined || value === null) return 0
  const m = /(\d+)(?:\.\d+)?\s*(?:px)?/i.exec(String(value))
  return m ? Number(m[1]) : 0
}

function attrSize(attrs) {
  let w = px(attrs.width)
  let h = px(attrs.height)
  if ((!w || !h) && attrs.style) {
    const mw = /(?:^|;)\s*width\s*:\s*([^;]+)/i.exec(attrs.style)
    const mh = /(?:^|;)\s*height\s*:\s*([^;]+)/i.exec(attrs.style)
    if (!w && mw) w = px(mw[1])
    if (!h && mh) h = px(mh[1])
  }
  return [w, h]
}

function firstSrcsetUrl(srcset) {
  if (!srcset) return ''
  const first = String(srcset).split(',')[0].trim()
  return first.split(/\s+/)[0] || ''
}

function looksLikeChrome(url, attrs) {
  const lower = url.toLowerCase()
  if (/\.(?:svg|gif)(?:\?|$)/i.test(lower)) return true
  if (/(?:\/|_|\.|-)(?:logo|icon|favicon|avatar|emoji|emoticon|sprite|spacer|blank|pixel|loading|lazy|placeholder|qrcode|qr_code)(?:[_\-./]|$)/i.test(lower)) return true
  if (/(?:header_bg|footer_bg|banner_bg|page_bg|bg_image|background\.(?:png|jpe?g|webp))/i.test(lower)) return true
  if (/\/default\/[^/]*\.(?:png|jpe?g|webp)$/i.test(lower) && /(?:logo|icon|sina|sohu|weibo)/i.test(lower)) return true
  // Site chrome/static assets that are never answer content.
  if (/\/wap\/project\/|n\.sinaimg\.cn\/default\/|mjs\.sinaimg\.cn\//i.test(lower)) return true
  if (/tvax\d\.sinaimg\.cn\/crop\./i.test(lower)) return true
  if (/(?:logo|icon|头像|表情|二维码)/.test(attrs.alt || '')) return true
  const w = px(attrs.width)
  const h = px(attrs.height)
  if (w > 0 && h > 0 && w < 60 && h < 60) return true
  if (/^data:/i.test(url) || /^javascript:/i.test(url)) return true
  return false
}

/**
 * Ranking charts/Weibo images are often embedded as /thumbnail/ or /middle/
 * variants. Upgrade Sina/Weibo image URLs to the large original so small text
 * (names, numbers) is legible after read_image.
 */
export function upgradeImageUrl(url) {
  const abs = String(url || '')
  try {
    const u = new URL(abs)
    const host = u.hostname.toLowerCase()
    if (/(?:^|\.)sinaimg\.cn$/.test(host) && /\/(?:thumbnail|middle|bmiddle|small|orj360|wap360)\//i.test(u.pathname)) {
      u.protocol = 'https:'
      u.pathname = u.pathname.replace(/\/(?:thumbnail|middle|bmiddle|small|orj360|wap360)\//i, '/large/')
      return u.href
    }
  } catch {}
  return abs
}

/**
 * Extract candidate content images from an HTML page, resolving relative URLs
 * and preferring larger images. Returns up to `max` entries:
 *   { url, alt, width, height }
 */
export function extractImageUrls(html, baseUrl, max = 12) {
  const base = new URL(baseUrl)
  const found = []
  const seen = new Set()

  const add = (raw, alt, width, height, priority = 0) => {
    if (!raw) return
    let cleaned = decodeEntities(String(raw)).trim().replace(/^['"]|['"]$/g, '')
    if (!cleaned || /^data:/i.test(cleaned) || /^javascript:/i.test(cleaned)) return
    let abs
    try {
      abs = new URL(cleaned, base).href
    } catch {
      return
    }
    if (!/^https?:\/\//i.test(abs)) return
    abs = upgradeImageUrl(abs)
    const attrs = { alt: alt || '', width, height }
    if (looksLikeChrome(abs, attrs)) return
    if (seen.has(abs)) return
    seen.add(abs)
    const w = px(width)
    const h = px(height)
    const area = w * h
    const score = area + (alt ? 30_000 : 0) + priority
    found.push({ url: abs, alt: (alt || '').slice(0, 160), width: w, height: h, score })
  }

  const tagRe = /<(img|source|meta)\b[^>]*>/gi
  let m
  while ((m = tagRe.exec(String(html || ''))) !== null) {
    const tagName = m[1].toLowerCase()
    const attrs = parseAttrs(m[0])
    if (tagName === 'meta') {
      const key = (attrs.property || attrs.name || '').toLowerCase()
      if (key === 'og:image' || key === 'og:image:secure_url' || key === 'twitter:image' || key === 'twitter:image:src') {
        add(attrs.content, 'og:image', attrs['og:image:width'], attrs['og:image:height'], 15_000)
      }
      continue
    }
    const alt = attrs.alt || attrs.title || ''
    const [w, h] = attrSize(attrs)
    const candidates = [
      attrs['data-original'],
      attrs['data-src'],
      attrs['data-lazy-src'],
      attrs['data-actualsrc'],
      attrs['data-url'],
      attrs['data-echo'],
      attrs.src,
      firstSrcsetUrl(attrs.srcset),
      firstSrcsetUrl(attrs['data-srcset']),
    ]
    for (const src of candidates) add(src, alt, w, h, 0)
  }

  // Inline background-image URLs (banners/ranking charts are sometimes divs).
  const bgRe = /background(?:-image)?\s*:\s*url\(\s*['"]?([^'")]+)['"]?\s*\)/gi
  while ((m = bgRe.exec(String(html || ''))) !== null) {
    add(m[1], '', 0, 0, -5_000)
  }

  found.sort((a, b) => b.score - a.score)
  return found.slice(0, max).map(({ url, alt, width, height }) => ({ url, alt, width, height }))
}

/** A browser-like Referer for image CDNs that reject hotlinking without one. */
export function imageReferer(url) {
  try {
    const parsed = new URL(url)
    const host = parsed.hostname.toLowerCase()
    if (/(?:sinaimg\.cn|weibo\.com|weibo\.cn|wbimg\.cn)$/.test(host)) return 'https://weibo.com/'
    if (/(?:douyinpic\.com|douyinvod\.com|douyin\.com|bytedance\.com)$/.test(host)) return 'https://www.douyin.com/'
    if (/(?:zhimg\.com|zhihu\.com)$/.test(host)) return 'https://www.zhihu.com/'
    if (/(?:hdslb\.com|bilibili\.com)$/.test(host)) return 'https://www.bilibili.com/'
    if (/(?:xiaohongshu\.com|xhscdn\.com)$/.test(host)) return 'https://www.xiaohongshu.com/'
    if (/(?:qq\.com|qpic\.cn|qlogo\.cn)$/.test(host)) return 'https://www.qq.com/'
    return `${parsed.origin}/`
  } catch {
    return ''
  }
}

export function extensionForContentType(contentType) {
  const ct = String(contentType || '').toLowerCase()
  if (ct.includes('image/jpeg') || ct.includes('image/jpg')) return '.jpg'
  if (ct.includes('image/png')) return '.png'
  if (ct.includes('image/webp')) return '.webp'
  if (ct.includes('image/gif')) return '.gif'
  if (ct.includes('image/avif')) return '.avif'
  if (ct.includes('image/svg')) return '.svg'
  if (ct.includes('application/pdf')) return '.pdf'
  if (ct.includes('text/html')) return '.html'
  return ''
}