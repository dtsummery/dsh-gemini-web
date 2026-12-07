/**
 * Gemini 网页端 LLM 适配器。
 *
 * 把 DSH 的模型调用转发到本机 gemini-web2api-go 内核的 OpenAI 兼容端点
 * （/v1/chat/completions），再把它的 SSE 流翻译成 DSH 的 StreamChunk 协议。
 *
 * 支持文本、思考链（reasoning_content）、工具调用、用量与图片输入。
 * 图片字节由 DSH 附件服务按请求版本投影后取回，再以 data URL 交给内核；
 * 消息侧仍把整段 messages 拼成单个 prompt（网页协议没有原生多轮）。
 */
import { LlmAdapter, LlmError, attributionHeaders } from '@deepseek-ai/dsh-llm'
import {
  DEFAULT_MODELS,
  MODEL_CATALOG,
  buildOpenAIMessages,
  collectRequestImageRefs,
  describeModel,
  imageRequestTarget as buildImageRequestTarget,
  resolveRequestModel
} from './adapter-core.js'

export {
  DEFAULT_MODELS,
  MODEL_CATALOG,
  buildOpenAIMessages,
  collectRequestImageRefs,
  describeModel,
  imageRequestTarget,
  projectImageDimensions,
  reasoningInfoFor,
  resolveRequestModel
} from './adapter-core.js'

/** DSH 工具声明 → OpenAI tools 数组。 */
function buildOpenAITools(tools) {
  if (!Array.isArray(tools) || tools.length === 0) return undefined
  return tools.map((tool) => ({
    type: 'function',
    function: {
      name: tool.name,
      description: tool.description ?? '',
      parameters: tool.parameters ?? { type: 'object', properties: {} }
    }
  }))
}

/**
 * 网页端内核适配器。
 */
export class GeminiWebAdapter extends LlmAdapter {
  /**
   * @param {{
   *   getBaseUrl: () => string,
   *   getApiKey: () => string,
   *   getModels?: () => string[],
   *   getAttachments?: () => { readImageRequest?: Function } | undefined,
   *   log?: (msg: string) => void
   * }} deps
   */
  constructor(deps) {
    super()
    this.deps = deps
  }

  providerInfo(provider) {
    return { id: provider, name: 'Gemini 网页端' }
  }

  /**
   * 暴露给 DSH 的模型清单：**只看设置页勾选了哪些**（配置项 `models`）。
   * 未勾选的模型不会出现在会话窗口的选择器里；同时把内核真实提供的集合记进日志，
   * 便于排查 cookie 是否生效。
   */
  async listModels(provider) {
    try {
      const res = await fetch(`${this.deps.getBaseUrl()}/models`, {
        headers: { ...attributionHeaders(), Authorization: `Bearer ${this.deps.getApiKey()}` },
        signal: AbortSignal.timeout(5000)
      })
      if (res.ok) {
        const json = await res.json()
        const ids = (json.data ?? []).map((model) => model.id).filter((id) => typeof id === 'string')
        this.deps.log?.(`内核当前提供 ${ids.length} 个模型：${ids.join(', ')}`)
      }
    } catch (error) {
      this.deps.log?.(`模型清单读取失败（不影响已选模型的展示）：${String(error)}`)
    }
    return this.selectedIds().map((id) => this.describe(provider, id))
  }

  /** 设置页勾选的模型 id；为空或非法时回退默认两个。保留旧 `-thinking` id。 */
  selectedIds() {
    const picked = this.deps.getModels?.()
    const list = Array.isArray(picked) ? picked.filter((id) => typeof id === 'string' && id.length > 0) : []
    return list.length > 0 ? list : DEFAULT_MODELS
  }

  /** 组装一条模型描述（DSH 侧展示、预算与思考档菜单用）。 */
  describe(provider, id, name, input) {
    return describeModel(provider, id, {
      ...(name === undefined ? {} : { name }),
      ...(input === undefined ? {} : { input })
    })
  }

  /** 解析模型与档位；返回的 id 必须与 DSH 请求的 model 完全一致。 */
  async resolveModel(provider, model, _signal) {
    return this.describe(provider, model)
  }

  /**
   * 覆盖 DSH 的请求图片投影；token 估算与 stream() 必须拿到同一个目标。
   * 0.2.2 的目标字段是 `maxBytes`，后续版本使用 `maxImageBytes`/`imageTargetBytes`，
   * 纯函数会同时给出，运行时各取所需。
   */
  imageRequestTarget(provider, model, image) {
    return buildImageRequestTarget(provider, model, image)
  }

  /**
   * 读取本次请求中所有未 offload 图片的请求版本。
   * 没有附件服务或任一图片读取失败时直接报错，不静默发送 `[图片]` 假内容。
   */
  async loadImageVersions(options) {
    const refs = collectRequestImageRefs(options.messages)
    const versions = new Map()
    if (refs.length === 0) return versions

    const attachments = this.deps.getAttachments?.()
    if (!attachments || typeof attachments.readImageRequest !== 'function') {
      throw new LlmError(
        `当前对话包含 ${refs.length} 张图片，但 DSH 附件服务不可用，无法读取图片字节。请重新附加图片或重启 DSH。`,
        'INVALID_REQUEST'
      )
    }

    for (const ref of refs) {
      try {
        const version = await attachments.readImageRequest(
          ref,
          this.imageRequestTarget(options.provider, options.model, ref),
          options.signal
        )
        versions.set(ref.attachmentId, version)
      } catch (error) {
        if (options.signal?.aborted) throw new LlmError('请求已被取消', 'ABORTED')
        const label = typeof ref.name === 'string' && ref.name.length > 0 ? ref.name : ref.attachmentId
        throw new LlmError(
          `读取图片附件失败（${label}）：${String(error?.message ?? error)}。请重新附加图片或检查 DSH 附件服务。`,
          'INVALID_REQUEST'
        )
      }
    }
    return versions
  }

  /**
   * 流式发起一次调用，把内核的 OpenAI SSE 翻译成 DSH chunk。
   * @param {any} options - DSH 生成选项（messages/model/tools/reasoningEffort/signal/...）。
   */
  async *stream(options) {
    const baseUrl = this.deps.getBaseUrl()
    const apiKey = this.deps.getApiKey()
    const requestModel = resolveRequestModel(options.model, options.reasoningEffort)
    if (requestModel === null) {
      throw new LlmError(
        `模型 ${options.model} 不支持思考档 ${options.reasoningEffort}。请在会话窗口的模型菜单里重新选择档位。`,
        'UNSUPPORTED_REASONING_EFFORT'
      )
    }
    const imageVersions = await this.loadImageVersions(options)
    const messages = buildOpenAIMessages(options.messages, imageVersions)
    const tools = buildOpenAITools(options.tools)
    const body = {
      model: requestModel,
      messages,
      stream: true,
      ...(tools ? { tools } : {}),
      ...(options.temperature === undefined ? {} : { temperature: options.temperature }),
      ...(options.maxTokens === undefined ? {} : { max_tokens: options.maxTokens })
    }

    // 转换状态：open 是当前未关闭的块，closed 记录已关闭的块序号。
    let nextIndex = -1
    let open = null
    const textBuf = new Map()
    const reasoningBuf = new Map()
    const callBySlot = new Map()
    const closed = new Set()
    let sawVisible = false
    let usage = { inputTokens: 0, outputTokens: 0 }
    let finishReason = { kind: 'stop' }

    const blockFor = (type, index) => {
      if (type === 'reasoning') return { type: 'reasoning', text: reasoningBuf.get(index) ?? '' }
      if (type === 'tool-call') {
        for (const rec of callBySlot.values()) {
          if (rec.index === index) {
            return { type: 'tool-call', id: rec.id, name: rec.name, arguments: rec.arguments.length > 0 ? rec.arguments : '{}' }
          }
        }
        return { type: 'tool-call', id: '', name: '', arguments: '{}' }
      }
      return { type: 'text', text: textBuf.get(index) ?? '' }
    }

    /** 关闭当前块（若有）。 */
    const closeOpen = function* () {
      if (open === null) return
      const current = open
      open = null
      closed.add(current.index)
      yield { type: 'block-end', index: current.index, block: blockFor(current.type, current.index) }
    }

    /**
     * 打开一个新块。
     * @param {'text'|'reasoning'|'tool-call'} type
     * @param {boolean} force - true 时即使同类型也另开一块（不同工具调用各占一块）。
     */
    const openBlock = function* (type, force = false) {
      if (!force && open !== null && open.type === type) return
      yield* closeOpen()
      nextIndex += 1
      open = { index: nextIndex, type }
      yield { type: 'block-start', index: nextIndex, blockType: type }
    }

    let res
    try {
      res = await fetch(`${baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          ...attributionHeaders(),
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`
        },
        body: JSON.stringify(body),
        signal: options.signal
      })
    } catch (error) {
      if (options.signal?.aborted) throw new LlmError('请求已被取消', 'ABORTED')
      throw new LlmError(`连接本地 Gemini 反代失败（内核没在跑？）：${String(error)}`, 'SERVER')
    }
    if (!res.ok || !res.body) {
      const text = await res.text().catch(() => '')
      // 内核报「cookie 池不可用 / no SNlM0e / /app 302」＝ 手里这张登录票刚被 Google 轮转掉。
      // 主动催一次保活，把浏览器里的新票回写内核，用户重发就能成功。
      const staleTicket = /cookie 池|no SNlM0e|fetch \/app: HTTP 302/.test(text)
      if (staleTicket) this.deps.onAuthFailure?.(text)
      const code = res.status === 401 || res.status === 403
        ? 'AUTH'
        : res.status === 429 ? 'RATE_LIMIT' : res.status >= 500 ? 'SERVER' : 'INVALID_REQUEST'
      throw new LlmError(
        `Gemini 反代返回 HTTP ${res.status}：${text.slice(0, 500)}${staleTicket ? '（登录票刚被 Google 轮转，已自动刷新，重发一次即可）' : ''}`,
        code
      )
    }

    const decoder = new TextDecoder()
    const reader = res.body.getReader()
    let buffer = ''

    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) {
          buffer += decoder.decode()
        } else {
          buffer += decoder.decode(value, { stream: true })
        }

        // 逐行取 SSE：只认 data: 行，空行与 event: 行直接忽略。
        const payloads = []
        let newlineIndex = buffer.indexOf('\n')
        while (newlineIndex >= 0) {
          const line = buffer.slice(0, newlineIndex).replace(/\r$/, '')
          buffer = buffer.slice(newlineIndex + 1)
          newlineIndex = buffer.indexOf('\n')
          const trimmed = line.trim()
          if (!trimmed.startsWith('data:')) continue
          const payload = trimmed.slice(5).trim()
          if (payload.length > 0 && payload !== '[DONE]') payloads.push(payload)
        }
        if (done && buffer.trim().length > 0) {
          const trimmed = buffer.trim()
          buffer = ''
          if (trimmed.startsWith('data:')) {
            const payload = trimmed.slice(5).trim()
            if (payload.length > 0 && payload !== '[DONE]') payloads.push(payload)
          }
        }

        for (const payload of payloads) {
          let event
          try {
            event = JSON.parse(payload)
          } catch {
            continue
          }
          if (event.usage) {
            const input = event.usage.prompt_tokens ?? 0
            const output = event.usage.completion_tokens ?? 0
            usage = { inputTokens: input, outputTokens: output, totalTokens: input + output }
          }
          const choice = event.choices?.[0]
          if (!choice) continue
          const delta = choice.delta ?? {}

          if (typeof delta.reasoning_content === 'string' && delta.reasoning_content.length > 0) {
            yield* openBlock('reasoning')
            reasoningBuf.set(open.index, (reasoningBuf.get(open.index) ?? '') + delta.reasoning_content)
            yield { type: 'reasoning-delta', index: open.index, text: delta.reasoning_content }
          }
          if (typeof delta.content === 'string' && delta.content.length > 0) {
            yield* openBlock('text')
            sawVisible = true
            textBuf.set(open.index, (textBuf.get(open.index) ?? '') + delta.content)
            yield { type: 'text-delta', index: open.index, text: delta.content }
          }
          for (const call of delta.tool_calls ?? []) {
            const slot = call.index ?? 0
            let record = callBySlot.get(slot)
            if (record === undefined) {
              yield* openBlock('tool-call', true)
              record = { index: open.index, id: call.id ?? '', name: call.function?.name ?? '', arguments: '' }
              callBySlot.set(slot, record)
            } else if (open === null || open.index !== record.index) {
              // 回到先前打开过的工具块：块本身已被关闭，这里不再重复 block-start。
              closed.delete(record.index)
            }
            if (call.id) record.id = call.id
            if (call.function?.name) record.name = call.function.name
            const argsDelta = call.function?.arguments ?? ''
            if (argsDelta.length > 0) record.arguments += argsDelta
            yield {
              type: 'tool-call-delta',
              index: record.index,
              id: record.id,
              ...(record.name.length > 0 ? { name: record.name } : {}),
              argumentsDelta: argsDelta
            }
          }
          if (choice.finish_reason) {
            if (choice.finish_reason === 'length') finishReason = { kind: 'max-tokens' }
            else if (choice.finish_reason === 'tool_calls') finishReason = { kind: 'tool-calls' }
            else finishReason = { kind: 'stop' }
          }
        }

        if (done) break
      }
    } catch (error) {
      if (options.signal?.aborted) {
        yield { type: 'usage', usage }
        yield { type: 'finish', reason: { kind: 'aborted', failure: { message: '请求已被取消', code: 'ABORTED' } } }
        return
      }
      yield { type: 'usage', usage }
      yield { type: 'finish', reason: { kind: 'error', failure: { message: String(error), code: 'SERVER' } } }
      return
    } finally {
      try {
        reader.releaseLock()
      } catch {
        // 释放失败无需处理：流已经结束。
      }
    }

    yield* closeOpen()
    // 交错的工具调用可能留下未关闭的块，补上 block-end。
    for (const record of callBySlot.values()) {
      if (closed.has(record.index)) continue
      closed.add(record.index)
      yield { type: 'block-end', index: record.index, block: blockFor('tool-call', record.index) }
    }

    if (!sawVisible && callBySlot.size === 0) {
      yield { type: 'usage', usage }
      yield {
        type: 'finish',
        reason: { kind: 'error', failure: { message: `模型 ${requestModel} 返回了空响应`, code: 'EMPTY_RESPONSE' } }
      }
      return
    }
    yield { type: 'usage', usage }
    yield { type: 'finish', reason: finishReason }
  }
}
