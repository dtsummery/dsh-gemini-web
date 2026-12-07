/**
 * Gemini 网页端适配器核心：模型目录、消息转换与图片请求投影。
 *
 * 这里刻意不 import `@deepseek-ai/dsh-llm`，这样 `node --test` 可以直接验证
 * 纯函数，而不用启动 DSH。`adapter.js` 负责把这些定义接进 LlmAdapter。
 */
import { randomUUID } from 'node:crypto'

/** 上下文硬墙：内核单请求约 13 万 UTF-8 字节，折算成保守 token 数（中文约 3 字节/字）。 */
export const DEFAULT_CONTEXT_WINDOW = 40000
/** 输出上限：网页端没有这个旋钮，值只用于 DSH 侧预算。 */
export const DEFAULT_MAX_TOKENS = 32768
/** 图片请求投影：总像素与单张编码字节上限（内核单图 12MB，这里留出 base64 膨胀余量）。 */
export const IMAGE_REQUEST_MAX_PIXELS = 4_000_000
export const IMAGE_REQUEST_MAX_BYTES = 8 * 1024 * 1024

/** 思考档展示名与说明（按 low → medium → high 选择）。 */
const REASONING_EFFORTS = {
  low: { name: 'Low', description: '普通回复，速度优先' },
  medium: { name: 'Medium', description: '中等思考深度' },
  high: { name: 'High', description: '扩展思考，质量优先' }
}

/**
 * 内核真实提供的模型目录（与 gemini-web2api-go v4.34.1 的 `/v1/models` 对齐）。
 *
 * 4 Argon 是 4 Carbon 的旧名，4 Neon 是 3.1 Pro 的新名字。基础模型上的
 * `reasoning` 把 DSH 的档位映射到内核真实存在的独立模型 id：
 * - Hydrogen / Neon / 3.1 Pro / 旧 Flash：只有 low / high；
 * - Carbon：low / medium / high（medium 只有 `gemini-4-argon-thinking-medium` 一个）。
 * 不存在的档位不编造。`thinkingVariant: true` 的条目只用于旧配置兼容，
 * 不再单独显示在设置页，思考档改为在会话窗口的模型菜单里选择。
 */
export const MODEL_CATALOG = [
  {
    id: 'gemini-4-carbon',
    name: 'Gemini 4 Carbon（付费/Ultra，原 4 Argon）',
    input: ['text', 'image'],
    reasoning: {
      low: 'gemini-4-carbon',
      medium: 'gemini-4-argon-thinking-medium',
      high: 'gemini-4-argon-thinking'
    }
  },
  {
    id: 'gemini-4-argon',
    name: 'Gemini 4 Carbon · 旧名 Argon（同一路由）',
    input: ['text', 'image'],
    reasoning: {
      low: 'gemini-4-argon',
      medium: 'gemini-4-argon-thinking-medium',
      high: 'gemini-4-argon-thinking'
    }
  },
  {
    id: 'gemini-4-argon-thinking',
    name: 'Gemini 4 Carbon · 扩展思考（旧名，实测只给普通档）',
    input: ['text', 'image'],
    thinkingVariant: true
  },
  {
    id: 'gemini-4-argon-thinking-medium',
    name: 'Gemini 4 Carbon · 扩展思考（中档）',
    input: ['text', 'image'],
    thinkingVariant: true
  },
  {
    id: 'gemini-4-hydrogen',
    name: 'Gemini 4 Hydrogen（任意登录号）',
    input: ['text', 'image'],
    reasoning: {
      low: 'gemini-4-hydrogen',
      high: 'gemini-4-hydrogen-thinking'
    }
  },
  {
    id: 'gemini-4-hydrogen-thinking',
    name: 'Gemini 4 Hydrogen · 扩展思考',
    input: ['text', 'image'],
    thinkingVariant: true
  },
  {
    id: 'gemini-4-neon',
    name: 'Gemini 4 Neon（付费/Ultra，深度分析）',
    input: ['text', 'image'],
    reasoning: {
      low: 'gemini-4-neon',
      high: 'gemini-4-neon-thinking'
    }
  },
  {
    id: 'gemini-4-neon-thinking',
    name: 'Gemini 4 Neon · 扩展思考（High 档）',
    input: ['text', 'image'],
    thinkingVariant: true
  },
  {
    id: 'gemini-3.1-pro',
    name: 'Gemini 3.1 Pro · 旧名，现为 4 Neon',
    input: ['text', 'image'],
    reasoning: {
      low: 'gemini-3.1-pro',
      high: 'gemini-3.1-pro-thinking'
    }
  },
  {
    id: 'gemini-3.1-pro-thinking',
    name: 'Gemini 3.1 Pro · 扩展思考（旧名，现为 4 Neon）',
    input: ['text', 'image'],
    thinkingVariant: true
  },
  {
    id: 'gemini-3.8-flash',
    name: 'Gemini 3.8 Flash（旧名，实为 4 Hydrogen）',
    input: ['text', 'image'],
    reasoning: {
      low: 'gemini-3.8-flash',
      high: 'gemini-3.8-flash-thinking'
    }
  },
  {
    id: 'gemini-3.8-flash-thinking',
    name: 'Gemini 3.8 Flash · 扩展思考（旧名，实为 4 Hydrogen）',
    input: ['text', 'image'],
    thinkingVariant: true
  },
  {
    id: 'gemini-3.7-flash',
    name: 'Gemini 3.7 Flash（3.8 的别名）',
    input: ['text', 'image'],
    reasoning: {
      low: 'gemini-3.7-flash',
      high: 'gemini-3.7-flash-thinking'
    }
  },
  {
    id: 'gemini-3.7-flash-thinking',
    name: 'Gemini 3.7 Flash · 扩展思考（3.8 的别名）',
    input: ['text', 'image'],
    thinkingVariant: true
  },
  {
    id: 'gemini-3.6-flash',
    name: 'Gemini 3.6 Flash（登录号实际落到 4 Hydrogen）',
    input: ['text', 'image'],
    reasoning: {
      low: 'gemini-3.6-flash',
      high: 'gemini-3.6-flash-thinking'
    }
  },
  {
    id: 'gemini-3.6-flash-thinking',
    name: 'Gemini 3.6 Flash · 扩展思考',
    input: ['text', 'image'],
    thinkingVariant: true
  },
  {
    id: 'gemini-3.5-flash-lite',
    name: 'Gemini 3.5 Flash Lite',
    input: ['text', 'image'],
    reasoning: {
      low: 'gemini-3.5-flash-lite',
      high: 'gemini-3.5-flash-lite-thinking'
    }
  },
  {
    id: 'gemini-3.5-flash-lite-thinking',
    name: 'Gemini 3.5 Flash Lite · 扩展思考',
    input: ['text', 'image'],
    thinkingVariant: true
  },
  { id: 'gemini-image', name: 'Gemini 生图（Nano Banana）', input: ['text'] },
  { id: 'gemini-music', name: 'Gemini 音乐（Lyria）', input: ['text'] },
  { id: 'gemini-canvas', name: 'Gemini 画布', input: ['text'] },
  { id: 'gemini-video', name: 'Gemini 视频（Veo，需 Pro 号）', input: ['text'] }
]

/** 默认暴露给 DSH 的模型（设置页可改，改完保存即写回配置）。 */
export const DEFAULT_MODELS = ['gemini-4-hydrogen', 'gemini-4-carbon']

/** 某个模型 id 的目录项。 */
export function catalogEntry(modelId) {
  return MODEL_CATALOG.find((model) => model.id === modelId)
}

/** 把目录项的 reasoning 映射翻译成 DSH 的 `LlmModelReasoningInfo`。 */
export function reasoningInfoFor(modelId) {
  const mapping = catalogEntry(modelId)?.reasoning
  if (!mapping) return undefined
  const efforts = []
  for (const id of ['low', 'medium', 'high']) {
    const target = mapping[id]
    if (typeof target !== 'string' || target.length === 0) continue
    efforts.push({ id, ...REASONING_EFFORTS[id] })
  }
  if (efforts.length === 0) return undefined
  return { efforts, defaultEffort: 'low' }
}

/**
 * 生成一条 `LlmResolvedModelInfo`。
 *
 * 注意字段名：DSH 读取的是 `inputModalities` / `context.contextWindow` /
 * `defaultMaxTokens`；顶层 `input` / `contextWindow` / `maxTokens` 会被忽略。
 */
export function buildModelInfo(provider, definition) {
  const model = definition ?? {}
  const id = typeof model.id === 'string' && model.id.length > 0 ? model.id : 'unknown'
  const info = {
    provider,
    id,
    name: typeof model.name === 'string' && model.name.length > 0 ? model.name : id,
    inputModalities: Array.isArray(model.input) && model.input.length > 0 ? [...model.input] : ['text'],
    context: { contextWindow: DEFAULT_CONTEXT_WINDOW },
    defaultMaxTokens: DEFAULT_MAX_TOKENS
  }
  const reasoning = reasoningInfoFor(id)
  if (reasoning !== undefined) info.reasoning = reasoning
  return info
}

/** 按目录解析模型描述；未收录的旧 id 仍然可用。 */
export function describeModel(provider, modelId, overrides = {}) {
  const known = catalogEntry(modelId)
  return buildModelInfo(provider, {
    id: modelId,
    name: overrides.name ?? known?.name ?? modelId,
    input: overrides.input ?? known?.input
  })
}

/**
 * 把 DSH 的档位映射成真正发给内核的模型 id。
 * 旧 `-thinking` id 没带 effort 时保持原 id；不支持的档位返回 null。
 */
export function resolveRequestModel(model, reasoningEffort) {
  if (reasoningEffort === undefined || reasoningEffort === null || reasoningEffort === '') return model
  const mapping = catalogEntry(model)?.reasoning
  const target = mapping?.[reasoningEffort]
  return typeof target === 'string' && target.length > 0 ? target : null
}

/** 取消息里的文本块。 */
function textOfBlocks(blocks) {
  if (!Array.isArray(blocks)) return ''
  return blocks
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('')
}

/** 把 tool-result 的内容块压成纯文本（工具消息里图片仍用占位）。 */
function stringifyToolResult(block) {
  const parts = []
  if (Array.isArray(block.content)) {
    for (const inner of block.content) {
      if (inner && inner.type === 'text' && typeof inner.text === 'string') parts.push(inner.text)
      else if (inner && inner.type === 'image') parts.push('[图片]')
      else if (inner && inner.type === 'file') parts.push('[文件]')
      else if (inner) parts.push(`[${inner.type ?? '内容'}]`)
    }
  }
  if (parts.length === 0 && typeof block.content === 'string') parts.push(block.content)
  const body = parts.join('\n')
  return block.isError === true ? `工具执行失败：\n${body}` : body
}

/** 从 Map 或普通对象里取某个 attachmentId 的请求版本。 */
function imageVersionOf(versions, attachmentId) {
  if (versions instanceof Map) return versions.get(attachmentId)
  if (versions !== null && typeof versions === 'object') return versions[attachmentId]
  return undefined
}

/** 把附件请求版本或 data URL 转成 OpenAI 的 image_url 片段。 */
function imageUrlPart(value, fallbackMime) {
  if (typeof value === 'string' && value.length > 0) {
    return {
      type: 'image_url',
      image_url: { url: value.startsWith('data:') ? value : `data:${fallbackMime};base64,${value}` }
    }
  }
  if (value !== null && typeof value === 'object' && value.data !== undefined && value.data !== null) {
    const base64 = typeof value.data === 'string'
      ? value.data
      : Buffer.from(value.data).toString('base64')
    if (base64.length === 0) return undefined
    const mime = typeof value.mediaType === 'string' && value.mediaType.length > 0 ? value.mediaType : fallbackMime
    return { type: 'image_url', image_url: { url: `data:${mime};base64,${base64}` } }
  }
  return undefined
}

/** 把一个 DSH image 块转成 OpenAI 片段；拿不到真实字节时退化为占位文本。 */
function imagePartOf(block, imageVersions) {
  if (block?.offloaded === true) return { type: 'text', text: '[图片]' }
  const attachment = block?.attachment
  const attachmentId = typeof attachment?.attachmentId === 'string' ? attachment.attachmentId : ''
  const fallbackMime = attachment?.mediaType ?? block?.mimeType ?? block?.mime ?? 'image/png'
  if (attachmentId.length > 0) {
    const version = imageVersionOf(imageVersions, attachmentId)
    const part = imageUrlPart(version, fallbackMime)
    if (part !== undefined) return part
    return { type: 'text', text: '[图片]' }
  }
  // 兼容旧调用方直接传内联 base64 的块；新 DSH 请求走上面的 attachment 分支。
  const legacy = block?.data ?? block?.base64
  const part = imageUrlPart(legacy, fallbackMime)
  return part ?? { type: 'text', text: '[图片]' }
}

/**
 * 收集所有未 offload 的顶层图片附件，按 attachmentId 去重，保持消息顺序。
 * tool-result 内的图片不会在这里被取出，仍按文本占位发送。
 */
export function collectRequestImageRefs(messages) {
  const refs = new Map()
  for (const message of messages ?? []) {
    if (!message || !Array.isArray(message.content)) continue
    for (const block of message.content) {
      if (!block || block.type !== 'image' || block.offloaded === true) continue
      const attachment = block.attachment
      const attachmentId = typeof attachment?.attachmentId === 'string' ? attachment.attachmentId : ''
      if (attachmentId.length > 0 && !refs.has(attachmentId)) refs.set(attachmentId, attachment)
    }
  }
  return [...refs.values()]
}

/** 等比缩到像素上限内，且从不放大。 */
export function projectImageDimensions(width, height, maxPixels = IMAGE_REQUEST_MAX_PIXELS) {
  const sourceWidth = Number.isFinite(width) && width > 0 ? width : 2048
  const sourceHeight = Number.isFinite(height) && height > 0 ? height : 2048
  const pixelLimit = Number.isFinite(maxPixels) && maxPixels > 0 ? maxPixels : IMAGE_REQUEST_MAX_PIXELS
  const scale = Math.min(1, Math.sqrt(pixelLimit / (sourceWidth * sourceHeight)))
  if (scale === 1) return { width: Math.round(sourceWidth), height: Math.round(sourceHeight) }
  if (sourceWidth >= sourceHeight) {
    let projectedWidth = Math.max(1, Math.floor(sourceWidth * scale))
    let projectedHeight = Math.max(1, Math.round(projectedWidth * sourceHeight / sourceWidth))
    while (projectedWidth * projectedHeight > pixelLimit && projectedWidth > 1) {
      projectedWidth -= 1
      projectedHeight = Math.max(1, Math.round(projectedWidth * sourceHeight / sourceWidth))
    }
    return { width: projectedWidth, height: projectedHeight }
  }
  let projectedHeight = Math.max(1, Math.floor(sourceHeight * scale))
  let projectedWidth = Math.max(1, Math.round(projectedHeight * sourceWidth / sourceHeight))
  while (projectedWidth * projectedHeight > pixelLimit && projectedHeight > 1) {
    projectedHeight -= 1
    projectedWidth = Math.max(1, Math.round(projectedHeight * sourceWidth / sourceHeight))
  }
  return { width: projectedWidth, height: projectedHeight }
}

/**
 * 一条图片路由的请求投影目标。stream() 与 token 估算必须调用同一个函数，
 * 避免两边算出不同的缩放尺寸。
 */
export function imageRequestTarget(provider, model, image) {
  void provider
  void model
  const dimensions = projectImageDimensions(image?.width, image?.height)
  return {
    width: dimensions.width,
    height: dimensions.height,
    // DSH 0.2.2-rc.5 的 ImageRequestTarget 只有 maxBytes。
    maxBytes: IMAGE_REQUEST_MAX_BYTES,
    // 0.2.3 起拆成硬上限与偏好目标；同时带上以兼容后续版本。
    maxImageBytes: IMAGE_REQUEST_MAX_BYTES,
    imageTargetBytes: IMAGE_REQUEST_MAX_BYTES
  }
}

/**
 * DSH 消息序列 → OpenAI chat messages。
 * @param {ReadonlyArray<any>} messages - 请求携带的消息（已深度冻结）。
 * @param {Map<string, any>|object} [imageVersions] - attachmentId → 请求版本或 data URL。
 * @returns {Array<any>} OpenAI 兼容的 messages 数组。
 */
export function buildOpenAIMessages(messages, imageVersions = new Map()) {
  const out = []
  for (const message of messages ?? []) {
    if (!message || typeof message !== 'object') continue
    const role = message.role
    const blocks = Array.isArray(message.content) ? message.content : []

    if (role === 'system') {
      const text = typeof message.content === 'string' ? message.content : textOfBlocks(blocks)
      if (text.length > 0) out.push({ role: 'system', content: text })
      continue
    }

    if (role === 'assistant') {
      const toolCalls = blocks
        .filter((block) => block && block.type === 'tool-call')
        .map((block) => ({
          id: block.id ?? randomUUID(),
          type: 'function',
          function: {
            name: block.name ?? 'unknown',
            arguments: typeof block.arguments === 'string' ? block.arguments : JSON.stringify(block.arguments ?? {})
          }
        }))
      const text = textOfBlocks(blocks)
      if (toolCalls.length > 0) {
        out.push({ role: 'assistant', content: text.length > 0 ? text : null, tool_calls: toolCalls })
      } else if (text.length > 0) {
        out.push({ role: 'assistant', content: text })
      }
      continue
    }

    // user 角色：文本/图片进 user message，tool-result 拆成独立的 tool message。
    const parts = []
    const toolMessages = []
    for (const block of blocks) {
      if (!block || typeof block !== 'object') continue
      if (block.type === 'text') parts.push({ type: 'text', text: block.text ?? '' })
      else if (block.type === 'tool-result') {
        toolMessages.push({
          role: 'tool',
          tool_call_id: block.toolCallId ?? 'unknown',
          content: stringifyToolResult(block)
        })
      } else if (block.type === 'image') parts.push(imagePartOf(block, imageVersions))
      else if (block.type === 'file') parts.push({ type: 'text', text: '[文件内容见附件]' })
    }
    const visible = parts.filter((part) => part.type !== 'text' || part.text.length > 0)
    if (visible.length > 0) {
      const onlyText = visible.every((part) => part.type === 'text')
      out.push({ role: 'user', content: onlyText ? visible.map((part) => part.text).join('') : visible })
    }
    out.push(...toolMessages)
  }
  return out
}
