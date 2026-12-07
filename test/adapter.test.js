import assert from 'node:assert/strict'
import test from 'node:test'
import {
  MODEL_CATALOG,
  buildOpenAIMessages,
  collectRequestImageRefs,
  describeModel,
  imageRequestTarget,
  reasoningInfoFor,
  resolveRequestModel
} from '../lib/adapter-core.js'

test('describe 使用 DSH 真正读取的字段名', () => {
  const info = describeModel('gemini-web', 'gemini-4-hydrogen')
  assert.equal(info.id, 'gemini-4-hydrogen')
  assert.equal(info.provider, 'gemini-web')
  assert.deepEqual(info.inputModalities, ['text', 'image'])
  assert.deepEqual(info.context, { contextWindow: 40000 })
  assert.equal(info.defaultMaxTokens, 32768)
  assert.equal('input' in info, false)
  assert.equal('contextWindow' in info, false)
  assert.equal('maxTokens' in info, false)
})

test('基础模型的思考档映射到内核真实 id', () => {
  const hydrogen = reasoningInfoFor('gemini-4-hydrogen')
  assert.deepEqual(hydrogen.efforts.map((effort) => effort.id), ['low', 'high'])
  assert.equal(hydrogen.defaultEffort, 'low')
  assert.equal(resolveRequestModel('gemini-4-hydrogen', 'high'), 'gemini-4-hydrogen-thinking')
  assert.equal(resolveRequestModel('gemini-4-hydrogen', 'medium'), null)

  const carbon = reasoningInfoFor('gemini-4-carbon')
  assert.deepEqual(carbon.efforts.map((effort) => effort.id), ['low', 'medium', 'high'])
  assert.equal(resolveRequestModel('gemini-4-carbon', 'low'), 'gemini-4-carbon')
  assert.equal(resolveRequestModel('gemini-4-carbon', 'medium'), 'gemini-4-argon-thinking-medium')
  assert.equal(resolveRequestModel('gemini-4-carbon', 'high'), 'gemini-4-argon-thinking')

  const neon = reasoningInfoFor('gemini-4-neon')
  assert.deepEqual(neon.efforts.map((effort) => effort.id), ['low', 'high'])
  assert.equal(resolveRequestModel('gemini-4-neon', 'high'), 'gemini-4-neon-thinking')
  assert.equal(resolveRequestModel('gemini-4-neon', 'medium'), null)

  const pro = reasoningInfoFor('gemini-3.1-pro')
  assert.deepEqual(pro.efforts.map((effort) => effort.id), ['low', 'high'])
  assert.equal(resolveRequestModel('gemini-3.1-pro', 'high'), 'gemini-3.1-pro-thinking')
})

test('旧 thinking id 无档位时保持原 id，思考变体仍保留在目录中', () => {
  assert.equal(resolveRequestModel('gemini-4-argon-thinking', undefined), 'gemini-4-argon-thinking')
  assert.equal(reasoningInfoFor('gemini-4-argon-thinking'), undefined)
  assert.ok(MODEL_CATALOG.some((model) => model.id === 'gemini-4-argon'))
  assert.ok(MODEL_CATALOG.some((model) => model.id === 'gemini-4-carbon'))
  assert.ok(MODEL_CATALOG.some((model) => model.id === 'gemini-4-argon-thinking-medium'))
})

test('buildOpenAIMessages 把附件请求版本转成 image_url data URL', () => {
  const attachmentId = 'att_123'
  const messages = [
    {
      role: 'user',
      content: [
        { type: 'text', text: '看看这张图' },
        {
          type: 'image',
          attachment: { attachmentId, mediaType: 'image/png', bytes: 3, width: 10, height: 10 }
        },
        { type: 'text', text: '然后描述' }
      ]
    }
  ]
  const versions = new Map([
    [attachmentId, { data: Buffer.from('abc'), mediaType: 'image/png', bytes: 3 }]
  ])
  const out = buildOpenAIMessages(messages, versions)
  assert.equal(out.length, 1)
  assert.equal(out[0].role, 'user')
  assert.deepEqual(out[0].content[0], { type: 'text', text: '看看这张图' })
  assert.deepEqual(out[0].content[1], {
    type: 'image_url',
    image_url: { url: 'data:image/png;base64,YWJj' }
  })
  assert.deepEqual(out[0].content[2], { type: 'text', text: '然后描述' })
})

test('buildOpenAIMessages 支持 data URL Map 与 offloaded 占位', () => {
  const dataUrl = 'data:image/jpeg;base64,eHl6'
  const out = buildOpenAIMessages([
    {
      role: 'user',
      content: [
        { type: 'image', attachment: { attachmentId: 'att_a', mediaType: 'image/jpeg' } },
        { type: 'image', attachment: { attachmentId: 'att_b' }, offloaded: true },
        {
          type: 'tool-result',
          toolCallId: 'call_1',
          content: [{ type: 'image', attachment: { attachmentId: 'att_c' } }]
        }
      ]
    }
  ], new Map([['att_a', dataUrl]]))
  assert.deepEqual(out[0].content, [
    { type: 'image_url', image_url: { url: dataUrl } },
    { type: 'text', text: '[图片]' }
  ])
  assert.equal(out[1].role, 'tool')
  assert.equal(out[1].content, '[图片]')
})

test('imageRequestTarget 等比缩到 4M 像素并限制单图 8MiB', () => {
  const target = imageRequestTarget('gemini-web', 'gemini-4-hydrogen', { width: 8000, height: 4000 })
  assert.ok(target.width * target.height <= 4_000_000)
  assert.ok(Math.abs(target.width / target.height - 2) < 0.01)
  assert.equal(target.maxBytes, 8 * 1024 * 1024)
  assert.equal(target.maxImageBytes, 8 * 1024 * 1024)
  assert.equal(target.imageTargetBytes, 8 * 1024 * 1024)
})

test('collectRequestImageRefs 按 attachmentId 去重并跳过 offloaded', () => {
  const refs = collectRequestImageRefs([
    {
      role: 'user',
      content: [
        { type: 'image', attachment: { attachmentId: 'att_a', mediaType: 'image/png' } },
        { type: 'image', attachment: { attachmentId: 'att_a', mediaType: 'image/png' } },
        { type: 'image', attachment: { attachmentId: 'att_b', mediaType: 'image/jpeg' }, offloaded: true }
      ]
    },
    {
      role: 'user',
      content: [{ type: 'image', attachment: { attachmentId: 'att_c', mediaType: 'image/webp' } }]
    }
  ])
  assert.deepEqual(refs.map((ref) => ref.attachmentId), ['att_a', 'att_c'])
})
