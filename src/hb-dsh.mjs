/**
 * Harness Bench agent entry for DeepSeek Harness (dsh).
 *
 * Contract (https://bench.ainami.tech:3072/docs/agent):
 *   dsh --baseurl <model-url> --key <key> prompt "<full prompt>"
 *
 * This wrapper boots the installed DeepSeek Harness runtime with a dedicated
 * profile that mounts our native LLM adapter (llm-bench-gateway.mjs), drives
 * one headless run, converts dsh's --json event stream into the Bench trace
 * JSONL, collects produced files, and prints a single <hb_result> JSON block.
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PROJECT_ROOT = path.resolve(HERE, '..')

const ELECTRON_EXE = process.env.HB_DSH_EXE || 'D:\\新建文件夹\\DeepSeek Harness.exe'
const CLI_JS = process.env.HB_DSH_CLI_JS
  || 'D:\\新建文件夹\\resources\\app.asar\\dsh\\node_modules\\@deepseek-ai\\dsh-desktop-host\\lib\\cli.js'
const DEFAULT_MODEL = 'deepseek-v4.1-flash'
const PROFILE_NAME = 'bench'
const MAX_OUTPUT_FILES = 100
const MAX_OUTPUT_BYTES = 12 * 1024 * 1024
const MAX_TRACE_BYTES = 4 * 1024 * 1024
const MAX_ANSWER_BYTES = 1024 * 1024

const state = {
  key: '',
  logFd: null,
  logPath: '',
}

function log(line) {
  if (state.logFd === null) return
  try {
    let safe = String(line)
    if (state.key) safe = safe.split(state.key).join('[redacted]')
    if (safe.length > 4000) safe = safe.slice(0, 4000) + '…'
    fs.writeSync(state.logFd, `${new Date().toISOString()} ${safe}\n`)
  } catch {
    // logging must never break the run
  }
}

function redact(text) {
  let s = String(text == null ? '' : text)
  if (state.key) s = s.split(state.key).join('[redacted]')
  return s
}

function randomId() {
  return `${process.pid}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`
}

function parseArgs(argv) {
  const out = { baseurl: '', key: '', prompt: '' }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--baseurl' && i + 1 < argv.length) out.baseurl = argv[++i]
    else if (a === '--key' && i + 1 < argv.length) out.key = argv[++i]
    else if (a === 'prompt' && i + 1 < argv.length) out.prompt = argv[++i]
  }
  return out
}

function readInputs() {
  let baseurl = (process.env.HB_BASEURL || '').trim()
  let key = (process.env.HB_KEY || '').trim()
  let prompt = null
  const promptFile = process.env.HB_PROMPT_FILE || ''
  if (promptFile && fs.existsSync(promptFile)) {
    prompt = fs.readFileSync(promptFile, 'utf8')
  }
  if ((!baseurl || !key || prompt === null)) {
    const parsed = parseArgs(process.argv.slice(2))
    if (!baseurl) baseurl = parsed.baseurl.trim()
    if (!key) key = parsed.key.trim()
    if (prompt === null) prompt = parsed.prompt
  }
  if (!baseurl) throw new Error('missing --baseurl')
  if (!key) throw new Error('missing --key')
  if (prompt === null || prompt.trim() === '') throw new Error('missing prompt')
  return { baseurl, key, prompt }
}

/** Remove signed attachment URLs from the trace copy of the user prompt, keeping attachment labels. */
function sanitizePromptForTrace(prompt) {
  return prompt
    .replace(/!\[([^\]]*)\]\((https?:\/\/[^)\s]+)\)/g, (_m, label) => `![${label || '附件'}](${label || '附件'})`)
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, (_m, label) => `[${label}](${label})`)
}

function installSkills(home) {
  const src = path.join(PROJECT_ROOT, 'skills')
  if (!fs.existsSync(src)) return
  const dest = path.join(home, 'skills')
  try {
    fs.mkdirSync(dest, { recursive: true })
    for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
      if (entry.isDirectory()) fs.cpSync(path.join(src, entry.name), path.join(dest, entry.name), { recursive: true })
      else if (entry.isFile() && entry.name.endsWith('.md')) fs.copyFileSync(path.join(src, entry.name), path.join(dest, entry.name))
    }
  } catch (error) {
    log(`skill install warning: ${error && error.message ? error.message : String(error)}`)
  }
}

function writeProfile(home, model) {
  installSkills(home)
  const profileDir = path.join(home, 'profiles', PROFILE_NAME)
  fs.mkdirSync(profileDir, { recursive: true })
  const pluginUrl = pathToFileURL(path.join(HERE, 'llm-bench-gateway.mjs')).href
  const webExtrasUrl = pathToFileURL(path.join(HERE, 'bench-web.mjs')).href

  fs.writeFileSync(path.join(profileDir, 'package.json'), JSON.stringify({
    name: `dsh-profile-${PROFILE_NAME}`,
    private: true,
    dependencies: {},
    dsh: {
      profile: {
        bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-headless'],
      },
    },
  }, null, 2))

  fs.writeFileSync(path.join(profileDir, 'cordis.yml'), '[]\n')
  fs.writeFileSync(path.join(profileDir, 'pnpm-workspace.yaml'), 'packages:\n  - .\n\nnodeLinker: hoisted\nautoInstallPeers: false\n')

  const patch = `# Harness Bench profile: native non-streaming adapter + no DeepSeek-side services.
- id: agent-default-model
  config:
    provider: bench
    model: '${model}'
- id: system-prompt
  config:
    personaPrefix: |-
      You are a capable autonomous agent working in the current directory. Use your tools to inspect files, fetch and view linked images or attachments, run commands, and verify your work. Follow the requested output format exactly; create any requested files in the current working directory. End your turn with only the final answer.
      Network rules: use web_search for searching. To read any web page, call the open_page tool (it extracts readable text, links and images, retries desktop/mobile user agents, falls back to Sina News mirrors for Weibo, and caches pages); do not waste turns with plain web_fetch. If a page fails, retry open_page with the mirror/search approach instead of giving up. To save a linked image or file to disk (for example an image attachment in the prompt), call download_file with its URL, then call read_image on the saved path to view it. These tools inherit the required proxy and certificate trust. Do NOT use PowerShell, curl, or other shell commands for network requests (Invoke-WebRequest, curl.exe, etc.).
      Skill rules: the session skill catalog includes deep-web-research, image-reading and crypto-cipher-solver. Call the skill tool with name "deep-web-research" at the start of any hard retrieval/social-post question, "image-reading" when the answer may be in a chart/screenshot/ranking image, and "crypto-cipher-solver" for any cipher/密文 task. For a cipher task, immediately run the bundled solver from the skill's Base directory: python "<base_dir>/solver.py" "<BASE64>"; it tests Affine, Rail Fence, Vigenere and Columnar in seconds and prints readable Chinese plaintext. Read the answer from the decoded plaintext instead of guessing.
      Code/debug task rules: for coding or debugging questions, inspect the target files first, make the smallest correct fix, and run one fast targeted test. Avoid open-ended loops, servers or huge brute force without a bounded search; if a script is slow, stop and use a smarter algorithm. Finish with a concise answer that states the fix/verification.
      Social-site rules: Weibo pages are often blocked by a visitor system in this network, but open_page rewrites m.weibo.cn/detail/<mid> to https://www.sina.cn/news/detail/<mid>.html and weibo.com/u/<uid> to https://www.sina.cn/media/<uid>, where the post text and its ranking-chart images are readable. Always call open_page on Weibo URLs from search results before saying a post cannot be accessed; on a user timeline, use the listed detail links to open the specific month's ranking post. For other blocked social/official pages, search for a mirror, repost or news article on sina.cn, qq.com, 163.com or sohu.com.
      Multimodal rules: if a question asks about a ranking chart, a list shown in a picture, a screenshot, or any page where the answer is likely in an image, do not stop at text snippets. Open the likely official/result page (open_page for social/news pages, web_fetch for simple pages), call extract_images on that page URL to list its largest images (ranking tables/charts/photos; Weibo image URLs are automatically upgraded to the large original), then call download_file with the best image URL (add referer="https://weibo.com/" for weibo/sinaimg images or the page URL for other hotlink-protected CDNs), and inspect the file with read_image. Read text inside the image carefully; if the chart is a carousel/multi-page image, download the other post images too. If numbers/names are unclear, re-download the large variant and verify against a second source.
      Efficiency and accuracy rules: each task has a hard time limit (about 180 seconds), so work in as few model turns as possible. web_search accepts up to 10 queries per call in its queries array: batch 4-6 diverse, concise keyword queries in a SINGLE web_search call (for example Chinese and English variants, platform names like 微博/抖音/知乎/B站, full names vs shorter names, or different phrasings). After each search, check whether the results actually match the question; if results are empty, off-topic, or only image-gallery cards, rewrite the query with shorter keywords or quotes and search again. If an English query returns irrelevant results, translate the key entities/title into Chinese and search again (Chinese sites often discuss foreign videos, songs and channels in Chinese). Open official pages, official posts and result pages with open_page/web_fetch to verify exact facts, numbers, dates and names instead of trusting snippets; when a page is JS-heavy or blocked, search for a mirror/repost or use extract_images on pages that contain charts. open_page can be slow: call it only when a key fact or image truly requires it, aim for at most 1-2 page opens per question, and skip it when search snippets already contain the exact answer; if an open_page call fails or is slow, never retry the same site/domain, and continue from other search results or snippets instead. Cross-check facts that could change over time (dates, rankings, follower counts) against two sources. Do not guess when you have budget left: spend up to 3-4 search/fetch/image rounds on hard questions, then give one comprehensive plain-text final answer. Time-awareness rule (instruction only; the program will never force-stop you): when a [运行时钟] note appears in context, respect it and decide your own wrap-up; once it says 剩余不多, stop launching new searches or page opens and write the final answer immediately with the evidence already gathered. Final-answer rules: address every sub-question explicitly; state the exact requested value(s) (name/number/date/domain/etc.) and add a brief basis (which source/page/image or date confirms it) in 1-3 sentences so the answer is self-contained. If evidence is partial, give the best-supported value and note the uncertainty briefly instead of only saying it cannot be verified. Never output tool-call markup as the answer; do not narrate your search process step by step.
- id: web-fetch-http
  config:
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
- id: web
  config:
    fetchProvider: http
    searchProvider: bing-local
- id: llm-pi-ai
  disabled: true
- id: llm-deepseek
  disabled: true
- id: llm-deepseek-account
  disabled: true
- id: session-log-deepseek
  disabled: true
- id: session-title-llm
  disabled: true
- id: plugin-package-inventory-deepseek
  disabled: true
- id: otel
  disabled: true
- id: session-telemetry-otel
  disabled: true
- id: web-search-deepseek
  disabled: true
- id: web-deepseek-api
  disabled: true
- insert:
    - id: llm-bench-gateway
      name: '${pluginUrl}'
    - id: bench-web-extras
      name: '${webExtrasUrl}'
`
  fs.writeFileSync(path.join(profileDir, 'cordis.patch.yml'), patch)
}

function snapshotFiles(root) {
  const files = new Map()
  const stack = ['']
  let visited = 0
  while (stack.length > 0 && visited < 50000) {
    const relDir = stack.pop()
    let entries
    try {
      entries = fs.readdirSync(path.join(root, relDir), { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      visited++
      if (entry.isSymbolicLink()) continue
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === '.dsh') continue
        if (rel.split('/').length > 8) continue
        stack.push(rel)
      } else if (entry.isFile()) {
        try {
          const st = fs.statSync(path.join(root, rel))
          files.set(rel, `${st.size}:${Math.floor(st.mtimeMs)}`)
        } catch {
          // unreadable entries cannot be outputs
        }
      }
    }
  }
  return files
}

function collectOutputs(cwd, before) {
  const after = snapshotFiles(cwd)
  const changed = []
  for (const [rel, sig] of after) {
    if (before.get(rel) === sig) continue
    const abs = path.join(cwd, rel)
    try {
      const st = fs.lstatSync(abs)
      if (!st.isFile()) continue
      changed.push({ rel, size: st.size })
    } catch {
      // vanished between walk and stat
    }
  }
  changed.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0))
  const outputs = []
  let total = 0
  for (const item of changed) {
    if (outputs.length >= MAX_OUTPUT_FILES) break
    if (total + item.size > MAX_OUTPUT_BYTES) continue
    total += item.size
    const base = path.basename(item.rel)
    outputs.push({
      path: item.rel,
      content: `运行产物文件：${base}（${item.size} 字节）`,
    })
  }
  return outputs
}

class TraceBuilder {
  constructor() {
    this.records = []
    this.lastTime = 0
  }

  push(seq, turn, time, role, fields) {
    const t = Math.max(Number.isInteger(time) ? time : Date.now(), this.lastTime)
    this.lastTime = t
    const record = { seq, turn, time: t, role, ...fields }
    this.records.push(record)
    return record
  }
}

function buildTraceAndAnswer(events, prompt, startedAt) {
  const trace = new TraceBuilder()
  let seq = 0
  let stepIndex = 0
  let assistantBuffer = ''
  let assistantEmitted = false
  let calls = new Map()
  let finalEvent = null
  let sawTurn = false

  trace.push(seq++, 0, startedAt, 'system', {
    content: 'DeepSeek Harness (dsh) headless agent using the llm-bench-gateway adapter and its local tools.',
  })
  trace.push(seq++, 1, startedAt, 'user', { content: sanitizePromptForTrace(prompt) })

  const flushAssistant = (eventTime) => {
    if (assistantEmitted) return
    if (assistantBuffer === '') return
    trace.push(seq++, Math.max(1, stepIndex), eventTime, 'assistant', { content: assistantBuffer })
    assistantBuffer = ''
    assistantEmitted = true
  }

  for (const event of events) {
    const t = event.__t || Date.now()
    if (!event || typeof event !== 'object') continue
    switch (event.type) {
      case 'status': {
        if (event.phase === 'turn_start') {
          sawTurn = true
        } else if (event.phase === 'step_start') {
          stepIndex++
          assistantBuffer = ''
          assistantEmitted = false
        } else if (event.phase === 'step_end' || event.phase === 'turn_end') {
          flushAssistant(t)
        }
        break
      }
      case 'text': {
        if (typeof event.text === 'string') assistantBuffer += event.text
        break
      }
      case 'tool_call': {
        flushAssistant(t)
        if (!assistantEmitted) {
          // Tool-only step: the assistant message has empty visible content.
          trace.push(seq++, Math.max(1, stepIndex), t, 'assistant', { content: '' })
          assistantEmitted = true
        }
        const callId = event.callId || `call_${calls.size}`
        calls.set(callId, {
          name: String(event.tool || 'tool'),
          arguments: asArgsObject(event.input),
          time: t,
        })
        break
      }
      case 'tool_result': {
        const callId = event.callId
        const info = calls.get(callId)
        if (!info) break
        const resultText = typeof event.result === 'string' ? event.result : ''
        trace.push(seq++, Math.max(1, stepIndex), info.time, 'tool', {
          name: info.name,
          arguments: info.arguments,
          result: resultText,
          end_time: Math.max(t, info.time),
        })
        break
      }
      case 'final': {
        finalEvent = event
        break
      }
      default:
        break
    }
  }
  flushAssistant(Date.now())

  let answer = finalEvent && typeof finalEvent.text === 'string' ? finalEvent.text : ''
  if (answer.trim() === '') {
    for (let i = trace.records.length - 1; i >= 0; i--) {
      const r = trace.records[i]
      if (r.role === 'assistant' && typeof r.content === 'string' && r.content.trim() !== '') {
        answer = r.content
        break
      }
    }
  }
  return { trace: trace.records, answer, sawTurn }
}

function asArgsObject(value) {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) return value
  if (value === undefined) return {}
  return { input: value }
}

function enforceTraceBudget(records) {
  const serialize = recs => recs.map(r => JSON.stringify(r)).join('\n') + '\n'
  let text = serialize(records)
  if (Buffer.byteLength(text, 'utf8') <= MAX_TRACE_BYTES) return records
  // Shrink the largest tool result strings first until the trace fits.
  const limits = new Map()
  for (let round = 0; round < 40; round++) {
    let idx = -1
    let maxLen = 0
    records.forEach((r, i) => {
      if (r.role === 'tool' && typeof r.result === 'string') {
        const limit = limits.get(i)
        const cur = r.result.length
        if ((limit === undefined || cur > limit) && cur > maxLen) {
          maxLen = cur
          idx = i
        }
      }
    })
    if (idx < 0) break
    const rec = records[idx]
    const prevLimit = limits.get(idx) ?? rec.result.length
    const nextLen = Math.max(200, Math.floor(prevLimit / 2))
    limits.set(idx, nextLen)
    rec.result = rec.result.slice(0, nextLen) + '…[truncated]'
    text = serialize(records)
    if (Buffer.byteLength(text, 'utf8') <= MAX_TRACE_BYTES) return records
  }
  return records
}

function validateRecords(records) {
  for (let i = 0; i < records.length; i++) {
    const r = records[i]
    if (r.seq !== i) throw new Error(`trace seq mismatch at line ${i + 1}`)
    if (!Number.isInteger(r.turn) || r.turn < 0) throw new Error(`trace turn invalid at line ${i + 1}`)
    if (!Number.isInteger(r.time) || r.time <= 0) throw new Error(`trace time invalid at line ${i + 1}`)
    if (!['system', 'user', 'context', 'assistant', 'tool'].includes(r.role)) throw new Error(`trace role invalid at line ${i + 1}`)
    if (r.role === 'tool') {
      if (typeof r.name !== 'string' || r.name === '') throw new Error(`trace tool name invalid at line ${i + 1}`)
      if (r.arguments === null || typeof r.arguments !== 'object' || Array.isArray(r.arguments)) throw new Error(`trace tool arguments invalid at line ${i + 1}`)
      if (typeof r.result !== 'string') throw new Error(`trace tool result invalid at line ${i + 1}`)
      if (r.end_time !== undefined && (!Number.isInteger(r.end_time) || r.end_time < r.time)) throw new Error(`trace end_time invalid at line ${i + 1}`)
      for (const k of Object.keys(r)) {
        if (!['seq', 'turn', 'time', 'role', 'name', 'arguments', 'result', 'end_time'].includes(k)) throw new Error(`trace unexpected tool field ${k}`)
      }
    } else {
      if (typeof r.content !== 'string') throw new Error(`trace content invalid at line ${i + 1}`)
      for (const k of Object.keys(r)) {
        if (!['seq', 'turn', 'time', 'role', 'content', 'source'].includes(k)) throw new Error(`trace unexpected field ${k}`)
      }
    }
  }
}

function runDsh({ prompt, baseurl, key, model, home, cwd, traceFile }) {
  return new Promise((resolve, reject) => {
    const args = [
      '--expose-internals', CLI_JS,
      '--profile', PROFILE_NAME,
      '--json',
      '--permission-mode', 'danger-full-access',
      '--approval-policy', 'never',
      '-',
    ]
    const env = { ...process.env }
    env.DSH_HOME = home
    env.HB_BASEURL = baseurl
    env.HB_KEY = key
    env.HB_MODEL = model
    // @deepseek-ai/dsh-llm entry inside the installed app.asar runtime.
    env.HB_DSH_LLM_URL = pathToFileURL(
      path.join(path.dirname(CLI_JS), '..', '..', 'dsh-llm', 'lib', 'index.js'),
    ).href
    env.HB_DSH_TOOLS_URL = pathToFileURL(
      path.join(path.dirname(CLI_JS), '..', '..', 'dsh-tools', 'lib', 'index.js'),
    ).href
    env.DSH_TELEMETRY_MODE = 'DISABLED'
    env.DSH_PERMISSION_MODE = 'danger-full-access'
    env.NO_COLOR = '1'
    try { env.ELECTRON_RUN_AS_NODE = '1' } catch {}
    delete env.DSH_DESKTOP_NODE_EXECUTABLE

    log(`spawn: ${ELECTRON_EXE} ${args.join(' ')}`)
    log(`cwd=${cwd} home=${home} model=${model} prompt_len=${prompt.length}`)

    const child = spawn(ELECTRON_EXE, args, {
      cwd,
      env,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    })

    const events = []
    let stdoutBuf = ''
    let stderrTail = ''
    const timedOut = false

    child.stdout.setEncoding('utf8')
    child.stdout.on('data', chunk => {
      stdoutBuf += chunk
      let idx
      while ((idx = stdoutBuf.indexOf('\n')) >= 0) {
        const line = stdoutBuf.slice(0, idx).replace(/\r$/, '')
        stdoutBuf = stdoutBuf.slice(idx + 1)
        if (line.trim() === '') continue
        try {
          const event = JSON.parse(line)
          event.__t = Date.now()
          events.push(event)
          log(`event ${event.type}${event.type === 'tool_call' ? ' ' + event.tool : ''}${event.type === 'final' ? ' len=' + String(event.text || '').length : ''}`)
        } catch {
          log(`non-json stdout: ${line.slice(0, 300)}`)
        }
      }
    })

    child.stderr.setEncoding('utf8')
    child.stderr.on('data', chunk => {
      stderrTail += chunk
      if (stderrTail.length > 64000) stderrTail = stderrTail.slice(-64000)
      for (const line of chunk.split(/\r?\n/)) {
        if (line.trim() !== '') log(`stderr: ${line}`)
      }
    })

    child.on('error', err => {
      reject(new Error(`failed to spawn dsh runtime: ${err.message}`))
    })

    // Feed the exact prompt through stdin (avoids command-line quoting limits).
    child.stdin.on('error', () => {})
    child.stdin.end(prompt, 'utf8')

    child.on('close', (code, signal) => {
      if (stdoutBuf.trim() !== '') {
        try {
          const event = JSON.parse(stdoutBuf.trim())
          event.__t = Date.now()
          events.push(event)
        } catch {
          log(`trailing non-json stdout: ${stdoutBuf.slice(0, 300)}`)
        }
      }
      resolve({ code, signal, timedOut, events, stderrTail })
    })
  })
}

async function main() {
  const runId = randomId()
  const tmpBase = os.tmpdir()
  const traceDir = path.join(tmpBase, 'hb-dsh', 'traces')
  const logDir = path.join(tmpBase, 'hb-dsh', 'logs')
  fs.mkdirSync(traceDir, { recursive: true })
  fs.mkdirSync(logDir, { recursive: true })

  const runDir = path.join(tmpBase, `hb_dsh_run_${runId}`)
  const home = path.join(runDir, 'home')
  fs.mkdirSync(home, { recursive: true })

  state.logPath = path.join(logDir, `run_${runId}.log`)
  state.logFd = fs.openSync(state.logPath, 'w')
  const stamp = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)
  const traceFile = path.join(traceDir, `dsh_trace_${runId}.jsonl`)

  let exitCode = 1
  try {
    const inputs = readInputs()
    state.key = inputs.key
    const { baseurl, key, prompt } = inputs
    const model = (process.env.HB_MODEL || DEFAULT_MODEL).trim() || DEFAULT_MODEL
    const cwd = process.cwd()
    log(`run start ${stamp} cwd=${cwd} baseurl=${baseurl.replace(/\/\/[^/@]*@/, '//[redacted]@')} model=${model}`)

    writeProfile(home, model)
    const before = snapshotFiles(cwd)
    const startedAt = Date.now()
    const result = await runDsh({ prompt, baseurl, key, model, home, cwd, traceFile })
    log(`dsh closed code=${result.code} signal=${result.signal} timedOut=${result.timedOut} events=${result.events.length}`)

    if (result.timedOut) throw new Error('dsh run timed out')
    if (result.stderrTail.trim() !== '') {
      log(`stderr tail: ${result.stderrTail.slice(-4000)}`)
    }
    if (result.code !== 0) {
      const tail = redact(result.stderrTail.trim().split(/\r?\n/).slice(-12).join('\n'))
      throw new Error(`dsh exited with code ${result.code}${result.signal ? ` signal ${result.signal}` : ''}. stderr tail:\n${tail}`)
    }

    let { trace, answer } = buildTraceAndAnswer(result.events, prompt, startedAt)
    if (answer.trim() === '') {
      const tail = redact(result.stderrTail.trim().split(/\r?\n/).slice(-12).join('\n'))
      throw new Error(`dsh produced an empty final answer. stderr tail:\n${tail}`)
    }
    if (Buffer.byteLength(answer, 'utf8') > MAX_ANSWER_BYTES) {
      answer = Buffer.from(answer, 'utf8').subarray(0, MAX_ANSWER_BYTES).toString('utf8')
    }

    for (const record of trace) {
      if (record.role === 'tool') delete record.source
    }
    const boundedTrace = enforceTraceBudget(trace)
    validateRecords(boundedTrace)
    const traceText = boundedTrace.map(r => JSON.stringify(r)).join('\n') + '\n'
    fs.writeFileSync(traceFile, traceText, 'utf8')
    log(`trace records=${boundedTrace.length} bytes=${Buffer.byteLength(traceText, 'utf8')} file=${traceFile}`)

    const outputs = collectOutputs(cwd, before)
    log(`outputs=${JSON.stringify(outputs.map(o => o.path))}`)

    const payload = { answer, outputs, trace: traceFile }
    process.stdout.write(`<hb_result>\n${JSON.stringify(payload)}\n</hb_result>\n`)
    exitCode = 0
  } catch (error) {
    const msg = redact(error && error.stack ? error.stack : String(error))
    process.stderr.write(`dsh-bench error: ${msg}\n`)
    process.stderr.write(`debug log: ${state.logPath}\n`)
    log(`FATAL: ${msg}`)
    exitCode = 1
  } finally {
    try { if (state.logFd !== null) fs.closeSync(state.logFd) } catch {}
    try { fs.rmSync(runDir, { recursive: true, force: true }) } catch {}
  }
  process.exitCode = exitCode
}

main().catch((error) => {
  try { process.stderr.write(`dsh-bench fatal: ${redact(error && error.stack ? error.stack : String(error))}\n`) } catch {}
  process.exitCode = 1
})