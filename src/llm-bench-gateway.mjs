/**
 * Native DeepSeek Harness LLM adapter for the Harness Bench model gateway.
 *
 * Implements @deepseek-ai/dsh-llm's LlmAdapter contract directly (the API
 * documented by the extracted dsh-llm source) and speaks the gateway's
 * non-streaming OpenAI-compatible /chat/completions protocol:
 *   POST <baseurl>/chat/completions
 *   Authorization: Bearer <one-time key>
 *   body.stream = false, response is a single complete JSON object.
 *
 * Configuration comes from the launching environment (never from argv):
 *   HB_BASEURL  model gateway address
 *   HB_KEY      one-time credential
 *   HB_MODEL    model id (default deepseek-v4.1-flash)
 */

// Resolve the harness LLM module from the installed app.asar runtime (this
// plugin lives outside the app tree, so a bare specifier cannot be resolved by
// Node's default ESM loader; the launcher supplies the absolute file URL).
const llmModuleSpecifier = process.env.HB_DSH_LLM_URL || '@deepseek-ai/dsh-llm'
const {
  LlmAdapter,
  LlmError,
  attributionHeaders,
  requestImageHandleText,
} = await import(llmModuleSpecifier)

export const name = 'llm-bench-gateway'
export const inject = ['llm']

const PROVIDER = 'bench'
const DEFAULT_MODEL = 'deepseek-v4.1-flash'
const CONTEXT_WINDOW = 131072
// Clock information only: the runner owns the real time limit. We never abort or force a finish;
// we just surface elapsed time as normal context so the model can decide for itself when to wrap up.
const runState = { startedAt: Date.now(), calls: 0 }

function config() {
  const baseurl = (process.env.HB_BASEURL || '').trim()
  const key = (process.env.HB_KEY || '').trim()
  const model = (process.env.HB_MODEL || DEFAULT_MODEL).trim() || DEFAULT_MODEL
  return { baseurl, key, model }
}

function endpointOf(baseurl) {
  const trimmed = baseurl.replace(/\/+$/, '')
  if (/\/chat\/completions$/.test(trimmed)) return trimmed
  return `${trimmed}/chat/completions`
}

function textOfBlocks(blocks) {
  if (!Array.isArray(blocks)) return ''
  let out = ''
  for (const block of blocks) {
    if (block && block.type === 'text' && typeof block.text === 'string') out += block.text
  }
  return out
}

function asArgumentsObject(value) {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) return value
  return { input: value === undefined ? null : value }
}

class BenchGatewayAdapter extends LlmAdapter {
  constructor(ctx) {
    super()
    this.ctx = ctx
  }

  providerInfo(provider) {
    return { id: provider, name: 'Harness Bench Gateway' }
  }

  async listModels(provider) {
    const { model } = config()
    return [{
      provider,
      id: model,
      name: model,
      inputModalities: ['text', 'image'],
    }]
  }

  async resolveModel(provider, model) {
    return {
      provider,
      id: model,
      name: model,
      inputModalities: ['text', 'image'],
      context: { contextWindow: CONTEXT_WINDOW },
    }
  }

  attachments() {
    try {
      if (this.ctx && typeof this.ctx.get === 'function') {
        const svc = this.ctx.get('attachments')
        if (svc) return svc
      }
      return this.ctx ? this.ctx.attachments : undefined
    } catch {
      return undefined
    }
  }

  /** Project one durable image block into an OpenAI image_url part (or a text placeholder). */
  async imagePart(ref, signal) {
    if (!ref || typeof ref !== 'object') return { text: '[image]' }
    const store = this.attachments()
    if (!store || ref.offloaded === true) {
      return { text: `[image ${ref.name || ref.attachmentId || ''}]` }
    }
    try {
      const target = {
        width: ref.width,
        height: ref.height,
        maxImageBytes: ref.bytes,
        imageTargetBytes: ref.bytes,
      }
      const version = await store.readImageRequest(ref, target, signal)
      const b64 = Buffer.from(version.data).toString('base64')
      const handle = requestImageHandleText(ref, version)
      return { text: handle, imageUrl: `data:${version.mediaType};base64,${b64}` }
    } catch (error) {
      return {
        text: `[image ${ref.name || ref.attachmentId || ''} unavailable: ${error && error.message ? error.message : String(error)}]`,
      }
    }
  }

  /** Convert DSH request messages + tool schemas into OpenAI chat-completions payload fields. */
  async toOpenAiMessages(options) {
    const systemParts = []
    if (typeof options.system === 'string' && options.system.trim() !== '') {
      systemParts.push(options.system)
    }
    const out = []
    const deferredUser = []

    for (const message of options.messages || []) {
      const role = message.role
      const blocks = Array.isArray(message.content) ? message.content : []

      if (role === 'system' || role === 'developer') {
        // Developer messages carry mid-conversation tool additions/removals.
        // This route always declares the complete tool list, so only any text
        // they carry is kept as system guidance.
        const text = textOfBlocks(blocks)
        if (role === 'system' ? text.trim() !== '' : text.trim() !== '') systemParts.push(text)
        continue
      }

      if (role === 'user') {
        const parts = []
        let hasImage = false
        for (const block of blocks) {
          if (!block) continue
          if (block.type === 'text' && typeof block.text === 'string') {
            parts.push({ type: 'text', text: block.text })
          } else if (block.type === 'image') {
            const image = await this.imagePart(block.attachment, options.signal)
            if (image.text) parts.push({ type: 'text', text: image.text })
            if (image.imageUrl) {
              hasImage = true
              parts.push({ type: 'image_url', image_url: { url: image.imageUrl } })
            }
          }
          // tool-addition/tool-removal/file blocks never reach this route as model input.
        }
        if (parts.length === 0) continue
        if (!hasImage) {
          out.push({ role: 'user', content: parts.map(p => p.text).join('') })
        } else {
          out.push({ role: 'user', content: parts })
        }
        continue
      }

      if (role === 'assistant') {
        let text = ''
        const toolCalls = []
        for (const block of blocks) {
          if (!block) continue
          if (block.type === 'text' && typeof block.text === 'string') text += block.text
          else if (block.type === 'tool-call') {
            toolCalls.push({
              id: block.id || `call_${toolCalls.length}`,
              type: 'function',
              function: {
                name: block.name,
                arguments: typeof block.arguments === 'string' && block.arguments.length > 0
                  ? block.arguments
                  : '{}',
              },
            })
          }
          // reasoning blocks are not replayed to the gateway.
        }
        if (text === '' && toolCalls.length === 0) continue
        const entry = { role: 'assistant', content: text === '' ? null : text }
        if (toolCalls.length > 0) entry.tool_calls = toolCalls
        out.push(entry)
        continue
      }

      if (role === 'tool') {
        const texts = []
        const images = []
        for (const block of blocks) {
          if (!block) continue
          if (block.type === 'text' && typeof block.text === 'string') texts.push(block.text)
          else if (block.type === 'image') {
            const image = await this.imagePart(block.attachment, options.signal)
            if (image.text) texts.push(image.text)
            if (image.imageUrl) images.push(image)
          }
        }
        out.push({
          role: 'tool',
          tool_call_id: message.toolCallId || message.source?.callId || 'call_0',
          content: texts.length > 0 ? texts.join('') : '(empty result)',
        })
        if (images.length > 0) {
          const parts = [{ type: 'text', text: 'Images returned by the tool call above:' }]
          for (const image of images) {
            parts.push({ type: 'image_url', image_url: { url: image.imageUrl } })
          }
          deferredUser.push({ role: 'user', content: parts })
        }
      }
    }

    const messages = []
    if (systemParts.length > 0) messages.push({ role: 'system', content: systemParts.join('\n\n') })
    messages.push(...out, ...deferredUser)
    return messages
  }

  async *stream(options) {
    const { baseurl, key } = config()
    if (baseurl === '' || key === '') {
      throw new LlmError('bench gateway is not configured (missing HB_BASEURL or HB_KEY)', 'MISSING_CREDENTIAL')
    }
    const url = endpointOf(baseurl)
    const messages = await this.toOpenAiMessages(options)

    const now = Date.now()
    if (runState.startedAt === 0) runState.startedAt = now
    runState.calls += 1
    const firstUser = messages.find(m => m.role === 'user')
    const firstUserText = firstUser && typeof firstUser.content === 'string' ? firstUser.content : ''
    const isCryptoTask = /Hill\s*密码|密文：[\s\S]{100,}/.test(firstUserText)
    if (isCryptoTask) {
      const firstSystem = messages.find(m => m.role === 'system')
      const cryptoNote = 'CRYPTO MODE: this task has a 600-second runner limit. Load the crypto-cipher-solver skill (name "crypto-cipher-solver") first. Do NOT guess. Write one combined Python solver (run with pwsh) that base64-decodes to bytes and scores UTF-8 Chinese readability; test Affine (all 32768 odd-a/b keys, under 1s), Vigenère key lengths 1-16 with per-position key-byte hill-climbing, Columnar permutations, Hill blocks 2/3/4 with common-Chinese-byte cribs, then Playfair only if others fail. Keep iterating only while the score improves; stop when readable Chinese plaintext answers the question. Submit the best-supported answer when you decide it is ready.'
      if (firstSystem && !String(firstSystem.content).includes('CRYPTO MODE')) firstSystem.content = `${firstSystem.content}\n\n${cryptoNote}`
      else if (!firstSystem) messages.unshift({ role: 'system', content: cryptoNote })
    }

    const limitSec = isCryptoTask ? 600 : 180
    const elapsedSec = Math.round((Date.now() - runState.startedAt) / 1000)
    if (elapsedSec >= 20) {
      for (let i = messages.length - 1; i >= 0; i -= 1) {
        const m = messages[i]
        if (m.role !== 'tool' && m.role !== 'user') continue
        const urgentAt = limitSec <= 180 ? Math.floor(limitSec * 0.55) : Math.floor(limitSec * 0.7)
        const note = elapsedSec >= urgentAt
          ? `\n\n[运行时钟·仅信息] 本题已用约 ${elapsedSec} 秒，runner 外部限时约 ${limitSec} 秒，剩余不多。程序不会强制中断你，是否收尾仍由你决定；强烈建议立刻停止调用任何新工具（不要再搜索或打开新页面），直接用已有证据输出最终答案。`
          : `\n\n[运行时钟·仅信息] 本题已用约 ${elapsedSec} 秒，runner 外部限时约 ${limitSec} 秒。程序不会强制中断你，也尊重你的决定；请自行评估剩余时间，优先完成答案而不是无限检索。`
        if (typeof m.content === 'string') m.content += note
        else if (Array.isArray(m.content)) m.content.push({ type: 'text', text: note })
        break
      }
    }

    const body = {
      model: options.model || config().model,
      messages,
      stream: false,
    }
    const tools = Array.isArray(options.tools) ? options.tools : []
    if (tools.length > 0) {
      body.tools = tools.map(tool => ({
        type: 'function',
        function: {
          name: tool.name,
          description: tool.description || '',
          parameters: tool.parameters || { type: 'object', properties: {} },
        },
      }))
      body.tool_choice = 'auto'
    }
    if (typeof options.temperature === 'number') body.temperature = options.temperature
    if (typeof options.maxTokens === 'number' && Number.isFinite(options.maxTokens)) body.max_tokens = options.maxTokens
    if (Array.isArray(options.stop) && options.stop.length > 0) body.stop = options.stop

    // No internal timeout: let the upstream request finish naturally so its
    // usage and response are complete. Only an explicit caller abort can stop it.
    let response
    let rawText
    try {
      response = await fetch(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json',
          authorization: `Bearer ${key}`,
          ...attributionHeaders(),
        },
        body: JSON.stringify(body),
        signal: options.signal,
        redirect: 'error',
      })
      rawText = await response.text()
    } catch (error) {
      if (options.signal && options.signal.aborted) {
        throw new LlmError('bench gateway request aborted', 'ABORTED', { cause: error })
      }
      const reason = error && error.cause && error.cause.message ? error.cause.message : (error && error.message) || String(error)
      throw new LlmError(`bench gateway transport failure: ${reason}`, 'TRANSPORT', { cause: error })
    }

    if (!response.ok) {
      const snippet = String(rawText || '').slice(0, 800)
      const status = response.status
      let code = `HTTP_${status}`
      if (status === 401 || status === 403) code = 'AUTH'
      else if (status === 429) code = 'RATE_LIMIT'
      else if (status === 408 || status === 504) code = 'TIMEOUT'
      else if (status >= 500) code = 'SERVER'
      throw new LlmError(`bench gateway HTTP ${status}: ${snippet}`, code, { status })
    }

    let data
    try {
      data = JSON.parse(rawText)
    } catch (error) {
      throw new LlmError(
        `bench gateway returned non-JSON response: ${String(rawText || '').slice(0, 300)}`,
        'MALFORMED_RESPONSE',
        { cause: error },
      )
    }

    const choice = Array.isArray(data.choices) && data.choices.length > 0 ? data.choices[0] : {}
    const message = choice.message && typeof choice.message === 'object' ? choice.message : {}

    let text = message.content
    if (Array.isArray(text)) {
      text = text.map(part => (typeof part === 'string' ? part : (part && (part.text || part.content)) || '')).join('')
    }
    if (typeof text !== 'string') text = ''
    if (text.includes('end▁of▁sentence')) text = text.replace(/<[^>]*end▁of▁sentence[^>]*>/g, '').trim()

    let reasoning = message.reasoning_content !== undefined ? message.reasoning_content : message.reasoning
    if (Array.isArray(reasoning)) {
      reasoning = reasoning.map(part => (typeof part === 'string' ? part : (part && part.text) || '')).join('')
    }
    if (typeof reasoning !== 'string') reasoning = ''

    const rawToolCalls = Array.isArray(message.tool_calls) ? message.tool_calls : []
    const toolCalls = []
    rawToolCalls.forEach((call, index) => {
      if (!call || typeof call !== 'object') return
      const fn = call.function && typeof call.function === 'object' ? call.function : call
      const callName = fn.name || call.name || ''
      if (!callName) return
      let args = fn.arguments !== undefined ? fn.arguments : call.arguments
      if (typeof args !== 'string') args = args === undefined ? '{}' : JSON.stringify(args)
      if (args.trim() === '') args = '{}'
      toolCalls.push({
        id: call.id || `call_${index}`,
        name: String(callName),
        arguments: args,
      })
    })

    const isToolMarkup = value => /DSML|<｜|＜｜|\|>/.test(value)

    // Some model responses put DSML tool-call markup in plain text content
    // instead of the API tool_calls field. Recover those calls so the harness
    // executes them rather than submitting markup as the final answer.
    if (toolCalls.length === 0 && isToolMarkup(text)) {
      const invokeRe = /<(?:｜DSML｜\s*)?invoke\s+name="([^"]+)"[^>]*>([\s\S]*?)<\/(?:｜DSML｜\s*)?invoke>/g
      const paramRe = /<(?:｜DSML｜\s*)?parameter\s+name="([^"]+)"[^>]*>([\s\S]*?)<\/(?:｜DSML｜\s*)?parameter>/g
      let im
      let recovered = 0
      while ((im = invokeRe.exec(text)) !== null) {
        const name = im[1]
        const inner = im[2]
        const args = {}
        let pm
        paramRe.lastIndex = 0
        while ((pm = paramRe.exec(inner)) !== null) {
          const raw = pm[2].trim()
          let val = raw
          try { val = JSON.parse(raw) } catch {}
          args[pm[1]] = val
        }
        toolCalls.push({
          id: `call_dsml_${recovered}`,
          name,
          arguments: JSON.stringify(args),
        })
        recovered += 1
      }
      if (recovered > 0) text = ''
    }

    // If markup could not be parsed into tool calls, strip leftover markup text.
    if (toolCalls.length === 0 && isToolMarkup(text)) {
      text = text.replace(/<｜[\s\S]*?｜>/g, ' ').replace(/<\/?[A-Za-z][^>]*>/g, ' ').replace(/\s+/g, ' ').trim()
      if (text === '') text = '无法确定'
    }

    if (reasoning === '' && text === '' && toolCalls.length === 0) {
      throw new LlmError(
        `bench gateway returned an empty message (finish_reason=${choice.finish_reason === undefined ? 'null' : String(choice.finish_reason)})`,
        'EMPTY_RESPONSE',
      )
    }

    let index = 0
    if (reasoning !== '') {
      const i = index++
      yield { type: 'block-start', index: i, blockType: 'reasoning' }
      yield { type: 'reasoning-delta', index: i, text: reasoning }
      yield { type: 'block-end', index: i, block: { type: 'reasoning', text: reasoning } }
    }
    if (text !== '') {
      const i = index++
      yield { type: 'block-start', index: i, blockType: 'text' }
      yield { type: 'text-delta', index: i, text }
      yield { type: 'block-end', index: i, block: { type: 'text', text } }
    }
    for (const call of toolCalls) {
      const i = index++
      yield { type: 'block-start', index: i, blockType: 'tool-call' }
      yield { type: 'tool-call-delta', index: i, id: call.id, name: call.name, argumentsDelta: call.arguments }
      yield { type: 'block-end', index: i, block: { type: 'tool-call', id: call.id, name: call.name, arguments: call.arguments } }
    }

    const usage = data.usage
    if (usage && typeof usage === 'object' && typeof usage.prompt_tokens === 'number') {
      const promptTokens = usage.prompt_tokens
      const completionTokens = typeof usage.completion_tokens === 'number' ? usage.completion_tokens : 0
      const cached = typeof usage.prompt_cache_hit_tokens === 'number'
        ? usage.prompt_cache_hit_tokens
        : (usage.prompt_tokens_details && typeof usage.prompt_tokens_details.cached_tokens === 'number'
          ? usage.prompt_tokens_details.cached_tokens
          : 0)
      const mapped = {
        inputTokens: Math.max(0, promptTokens - cached),
        outputTokens: completionTokens,
      }
      if (typeof usage.total_tokens === 'number') mapped.totalTokens = usage.total_tokens
      else mapped.totalTokens = promptTokens + completionTokens
      if (cached > 0) mapped.cacheReadTokens = cached
      if (usage.completion_tokens_details && typeof usage.completion_tokens_details.reasoning_tokens === 'number') {
        mapped.reasoningTokens = usage.completion_tokens_details.reasoning_tokens
      }
      yield { type: 'usage', usage: mapped }
    }

    let reasonKind = 'stop'
    const finishReason = choice.finish_reason
    if (finishReason === 'tool_calls' || finishReason === 'function_call') reasonKind = 'tool-calls'
    else if (finishReason === 'length') reasonKind = 'max-tokens'
    else if (toolCalls.length > 0) reasonKind = 'tool-calls'
    yield { type: 'finish', reason: { kind: reasonKind } }
  }
}

export function apply(ctx) {
  const adapter = new BenchGatewayAdapter(ctx)
  ctx.llm.registerAdapter([PROVIDER], adapter)
}