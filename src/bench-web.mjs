/**
 * Bench-side web capabilities for DeepSeek Harness:
 *  1) A `ctx.web` search provider (id: bing-local, kept for profile config
 *     compatibility) backed by search-core.mjs: Toutiao SSR + Baidu mobile +
 *     Sogou/360 mobile + Bing RSS fallback, with cookies, cooldowns and
 *     relevance filtering.
 *  2) `download_file`: downloads HTTP(S) files/images with browser headers and
 *     CDN-aware Referer so the model can call read_image on the saved path.
 *  3) `extract_images`: fetches an HTML page and lists its largest content
 *     images (handles lazy-load attrs, srcset, og:image, background-image), so
 *     the model can discover ranking charts/photos, download and read them.
 */

import fs from 'node:fs'
import path from 'node:path'
import { searchWeb, UA_DESKTOP, UA_MOBILE } from './search-core.mjs'
import { extractImageUrls, upgradeImageUrl, imageReferer, extensionForContentType } from './media-core.mjs'
import { fetchPageRobust, extractPageText, extractPageTitle, extractPageLinks, formatJsonPreview } from './page-core.mjs'

const toolsSpecifier = process.env.HB_DSH_TOOLS_URL || '@deepseek-ai/dsh-tools'
const { defineTool } = await import(toolsSpecifier)

export const name = 'bench-web-extras'
export const inject = ['web', 'tools']

function installSearchProvider(ctx) {
  ctx.web.registerSearchProvider({
    id: 'bing-local',
    title: 'Web Search (Toutiao + Baidu mobile + Sogou/360/Bing fallback)',
    description: 'Searches the live web through the harness HTTP client (Toutiao SSR and Baidu mobile for Chinese/English queries, with Sogou mobile, 360 mobile and Bing RSS as fallbacks); no API key required.',
    available: () => true,
    async search(request, signal) {
      const query = String(request && request.query ? request.query : '').trim()
      if (!query) return { sources: [], truncated: false }
      const limit = Number.isInteger(request.maxResults) && request.maxResults > 0 ? request.maxResults : 10
      const sources = await searchWeb(query, limit, signal)
      return { sources: sources.slice(0, limit), truncated: sources.length > limit }
    },
  })
}

async function fetchDownload(url, referer, signal, ua = UA_DESKTOP) {
  const headers = {
    'user-agent': ua,
    'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
    accept: 'image/avif,image/webp,image/apng,image/svg+xml,image/*,application/pdf,*/*;q=0.8',
  }
  if (referer) headers.referer = referer
  return fetch(url, { headers, redirect: 'follow', signal })
}

function installDownloadTool(ctx) {
  const tool = defineTool({
    name: 'download_file',
    description: 'Download an HTTP(S) URL (for example an image, ranking chart or attachment) to the local workspace using the harness HTTP client (inherits proxy and CA trust). For CDN images that block hotlinking, pass referer="https://weibo.com/" or the source page URL. After downloading an image, call read_image on the returned path to view it. Use this instead of PowerShell/curl for URLs.',
    parameters: {
      url: { type: 'string', required: true, description: 'The HTTP(S) URL to download.' },
      file_path: { type: 'string', description: 'Optional local path to save to (relative paths resolve against the working directory). Defaults to the URL basename.' },
      referer: { type: 'string', description: 'Optional Referer header (e.g. https://weibo.com/ for weibo/sinaimg images). If omitted a CDN-appropriate referer is guessed.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          path: { type: 'string', required: true },
          bytes: { type: 'integer', required: true },
          contentType: { type: 'string', required: true },
        },
      },
      render(_args, value) {
        const extra = /^text\/html/i.test(value.contentType || '')
          ? ' Warning: the server returned text/html, which may be an anti-bot/error page instead of the real file.'
          : ''
        return [{
          type: 'text',
          text: `Downloaded ${value.bytes} bytes (${value.contentType || 'unknown type'}) to ${value.path}.`
            + ' If this is an image, call read_image with this path to view it.' + extra,
        }]
      },
    },
    async execute(args, exec) {
      const url = String(args && args.url ? args.url : '').trim()
      if (!/^https?:\/\//i.test(url)) throw new Error('url must be an http(s) URL')
      const parsed = new URL(url)
      let target = args && args.file_path ? String(args.file_path).trim() : ''
      const defaultName = !target
      if (!target) {
        let base = ''
        try { base = decodeURIComponent(path.posix.basename(parsed.pathname)) } catch { base = path.posix.basename(parsed.pathname) }
        base = base.replace(/[^\w.\-]+/g, '_') || 'download.bin'
        target = base
      }
      const abs0 = path.isAbsolute(target) ? target : path.resolve(process.cwd(), target)
      fs.mkdirSync(path.dirname(abs0), { recursive: true })
      const signal = exec && exec.signal ? exec.signal : undefined
      const explicitReferer = args && args.referer ? String(args.referer).trim() : ''
      // Upgrade tiny Weibo thumbnails to the large variant; ranking charts are unreadable otherwise.
      const fetchUrl = upgradeImageUrl(url)
      const referers = explicitReferer ? [explicitReferer, ''] : [imageReferer(fetchUrl), '']
      let res = null
      let lastErr = null
      outer: for (const ua of [UA_DESKTOP, UA_MOBILE]) {
        for (const ref of referers) {
          try {
            const attempt = await fetchDownload(fetchUrl, ref, signal, ua)
            if (attempt.ok) { res = attempt; break outer }
            lastErr = new Error(`HTTP ${attempt.status}`)
          } catch (error) {
            if (signal && signal.aborted) throw error
            lastErr = error
          }
        }
      }
      if (!res || !res.ok) throw new Error(`download failed: ${lastErr ? lastErr.message : 'blocked'} for ${fetchUrl}`)
      const contentType = res.headers.get('content-type') || ''
      const buf = Buffer.from(await res.arrayBuffer())
      if (!res.ok) throw new Error(`download failed: HTTP ${res.status} for ${fetchUrl}`)
      let abs = abs0
      if (defaultName && path.extname(abs) === '') {
        const ext = extensionForContentType(contentType)
        if (ext) abs += ext
      }
      fs.writeFileSync(abs, buf)
      return { path: abs, bytes: buf.length, contentType }
    },
  })
  ctx.tools.register(tool)
}

function installExtractImagesTool(ctx) {
  const tool = defineTool({
    name: 'extract_images',
    description: 'Fetch an HTML page and list its largest content images with direct URLs, alt text and dimensions. Use this when a result page (for example a Weibo ranking post, news article or official page) likely contains a chart/table/photo; then download the chosen image with download_file and call read_image to see it.',
    parameters: {
      url: { type: 'string', required: true, description: 'The HTML page URL to inspect for images.' },
      max_results: { type: 'integer', description: 'Maximum number of images to return (default 12, max 20).' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          source: { type: 'string', required: true },
          count: { type: 'integer', required: true },
          images: { type: 'string', required: true },
        },
      },
      render(_args, value) {
        if (value.count === 0) {
          return [{
            type: 'text',
            text: `No content images found on ${value.source}. Try web_fetch on the page, or search for the official post/original image URL directly.`,
          }]
        }
        return [{
          type: 'text',
          text: `Found ${value.count} image(s) on ${value.source}:\n${value.images}\n\nPick the most relevant image (ranking table/chart/photo), call download_file with its URL (pass referer if hotlink-protected), then read_image on the saved path.`,
        }]
      },
    },
    async execute(args, exec) {
      const url = String(args && args.url ? args.url : '').trim()
      if (!/^https?:\/\//i.test(url)) throw new Error('url must be an http(s) URL')
      const max = Math.max(1, Math.min(20, Number(args && args.max_results) || 12))
      const signal = exec && exec.signal ? exec.signal : undefined
      const page = await fetchPageRobust(url, { signal })
      const finalUrl = page.url || url
      const contentType = page.res.headers.get('content-type') || ''
      if (/^image\//i.test(contentType)) {
        return { source: upgradeImageUrl(finalUrl), count: 1, images: `1. (direct image) ${upgradeImageUrl(finalUrl)}` }
      }
      const html = page.text
      const images = extractImageUrls(html, finalUrl, max)
      const lines = images.map((img, i) => {
        const dims = img.width && img.height ? `${img.width}x${img.height}` : 'unknown size'
        return `${i + 1}. ${img.alt ? `[${img.alt}] ` : ''}(${dims}) ${img.url}`
      }).join('\n')
      return { source: page.mirrored ? `${finalUrl} (mirror of ${url})` : finalUrl, count: images.length, images: lines }
    },
  })
  ctx.tools.register(tool)
}

function installOpenPageTool(ctx) {
  const tool = defineTool({
    name: 'open_page',
    description: 'Open and read a web page as readable text plus its images and links. Use this instead of plain web_fetch for social/official pages (Weibo, Douyin, Zhihu, YouTube, news, government, foreign sites), and whenever web_fetch returns 403, a visitor-system, a captcha, or an empty/JS-only page. It automatically retries multiple browser user agents and falls back to Sina News mirrors for Weibo timelines/posts. After reading, if the answer is in a chart/photo, download an image with download_file and call read_image.',
    parameters: {
      url: { type: 'string', required: true, description: 'The HTTP(S) page URL to open.' },
      max_chars: { type: 'integer', description: 'Maximum characters of page text to return (default 8000, max 14000).' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          url: { type: 'string', required: true },
          title: { type: 'string', required: true },
          content: { type: 'string', required: true },
        },
      },
      render(_args, value) { return [{ type: 'text', text: value.content }] },
    },
    async execute(args, exec) {
      const url = String(args && args.url ? args.url : '').trim()
      if (!/^https?:\/\//i.test(url)) throw new Error('url must be an http(s) URL')
      const maxChars = Math.max(1000, Math.min(14000, Number(args && args.max_chars) || 8000))
      const signal = exec && exec.signal ? exec.signal : undefined
      const page = await fetchPageRobust(url, { signal })
      const finalUrl = page.url || url
      const contentType = page.res.headers.get('content-type') || ''
      const note = page.mirrored ? `(opened via Sina mirror: ${finalUrl})\n` : ''
      if (/^image\//i.test(contentType)) {
        const img = upgradeImageUrl(finalUrl)
        return { url: img, title: 'Direct image', content: `${note}This URL is an image. Call download_file with ${img}, then read_image on the saved path.` }
      }
      const jsonPreview = /json/i.test(contentType) ? formatJsonPreview(page.text, Math.min(maxChars, 6000)) : ''
      if (jsonPreview) {
        return { url: finalUrl, title: 'JSON response', content: `${note}URL: ${finalUrl}\n\n${jsonPreview}` }
      }
      const title = extractPageTitle(page.text)
      let text = extractPageText(page.text)
      if (text.length > maxChars) text = text.slice(0, maxChars) + '\n…[text truncated]'
      const images = extractImageUrls(page.text, finalUrl, 12)
      const links = extractPageLinks(page.text, finalUrl, 18)
      const parts = [`${note}URL: ${finalUrl}`, `Title: ${title || '(none)'}`, '', 'PAGE TEXT:', text || '(no readable text; page may be JS-heavy)']
      if (images.length > 0) {
        parts.push('', 'IMAGES ON PAGE:')
        images.forEach((img, i) => parts.push(`${i + 1}. ${img.alt ? `[${img.alt}] ` : ''}${img.url}`))
        parts.push('To inspect an image, call download_file on its URL, then read_image on the saved path.')
      }
      if (links.length > 0) {
        parts.push('', 'LINKS ON PAGE:')
        links.forEach((l, i) => parts.push(`${i + 1}. ${l.title} — ${l.url}`))
      }
      return { url: finalUrl, title: title || '', content: parts.join('\n') }
    },
  })
  ctx.tools.register(tool)
}

export function apply(ctx) {
  installSearchProvider(ctx)
  installDownloadTool(ctx)
  installExtractImagesTool(ctx)
  installOpenPageTool(ctx)
}