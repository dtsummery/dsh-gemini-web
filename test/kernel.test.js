import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  KERNEL_VERSION,
  compareKernelVersion,
  downloadKernel,
  kernelDownloadMarkerPath,
  parseKernelChecksums,
  readKernelDownloadMarker,
  shouldSkipKernelInstall,
  verifyKernelSha256,
  writeKernelDownloadMarker
} from '../lib/kernel.js'

const VERSION = 'v4.37.0'
const ASSET = 'gemini-web2api-go_v4.37.0_windows_amd64.exe'

test('KERNEL_VERSION 回退值对齐 v4.37.0 自编译修复版', () => {
  assert.equal(KERNEL_VERSION, 'v4.37.0')
})

test('shouldSkipKernelInstall 只跳过未显式 force 的同版本覆盖', () => {
  const sameVersion = { installedVersion: 'v4.37.0', targetVersion: 'v4.37.0' }
  assert.equal(shouldSkipKernelInstall(sameVersion), true)
  assert.equal(shouldSkipKernelInstall({ ...sameVersion, force: false }), true)
  assert.equal(shouldSkipKernelInstall({ ...sameVersion, force: 'true' }), true)
  assert.equal(shouldSkipKernelInstall({ ...sameVersion, force: true }), false)
  assert.equal(shouldSkipKernelInstall({ installedVersion: 'v4.34.1', targetVersion: 'v4.37.0' }), false)
  assert.equal(shouldSkipKernelInstall({ installedVersion: 'v4.37.0', targetVersion: 'v4.34.1' }), false)
  assert.equal(shouldSkipKernelInstall({ installedVersion: '', targetVersion: 'v4.37.0' }), false)
  assert.equal(shouldSkipKernelInstall({ installedVersion: 'v4.37.0', targetVersion: '' }), false)
})

test('compareKernelVersion 按数字段比较', () => {
  assert.ok(compareKernelVersion('v4.10.0', 'v4.9.0') > 0)
  assert.ok(compareKernelVersion('v4.32.0', 'v4.37.0') < 0)
  assert.equal(compareKernelVersion('v4.37.0', 'v4.37.0'), 0)
})

test('parseKernelChecksums 解析 SHA256SUMS.txt 的两种格式', () => {
  const hashA = 'a'.repeat(64)
  const hashB = 'B'.repeat(64)
  const checksums = parseKernelChecksums([
    '# generated',
    `${hashA}  ${ASSET}`,
    `${hashB} *gemini-web2api-go_v4.37.0_linux_amd64`
  ].join('\n'))
  assert.equal(checksums.get(ASSET), hashA)
  assert.equal(checksums.get('gemini-web2api-go_v4.37.0_linux_amd64'), hashB.toLowerCase())
  assert.equal(checksums.size, 2)
})

test('verifyKernelSha256 匹配通过，不匹配与非法值报错', () => {
  const hash = 'c'.repeat(64)
  assert.equal(verifyKernelSha256(hash, hash, 'https://example.invalid/kernel'), true)
  assert.throws(() => verifyKernelSha256(hash, 'd'.repeat(64)), /SHA-256 校验失败/)
  assert.throws(() => verifyKernelSha256('', hash), /缺少或非法的预期 SHA-256/)
})

test('readKernelDownloadMarker 不存在返回 null，写入后可读', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-gemini-kernel-marker-'))
  const dest = join(dir, 'gemini-web2api-go.exe')
  try {
    assert.equal(readKernelDownloadMarker(dest), null)
    writeKernelDownloadMarker(dest, {
      version: VERSION,
      startedAt: '2026-12-07T01:00:00.000Z',
      url: 'https://example.invalid/kernel'
    })
    const marker = readKernelDownloadMarker(dest)
    assert.equal(marker.version, VERSION)
    assert.equal(marker.startedAt, '2026-12-07T01:00:00.000Z')
    assert.equal(readFileSync(kernelDownloadMarkerPath(dest), 'utf8').includes(VERSION), true)

    writeFileSync(kernelDownloadMarkerPath(dest), '{bad json', 'utf8')
    assert.equal(readKernelDownloadMarker(dest).corrupt, true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('downloadKernel 校验成功、删除标记并写入版本文件', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-gemini-kernel-ok-'))
  const dest = join(dir, 'gemini-web2api-go.exe')
  const payload = Buffer.from('fake-kernel-binary')
  const sha256 = createHash('sha256').update(payload).digest('hex')
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => new Response(payload, {
    status: 200,
    headers: { 'content-length': String(payload.length) }
  })
  try {
    const result = await downloadKernel(dest, { version: VERSION, expectedSha256: sha256 })
    assert.equal(result.bytes, payload.length)
    assert.equal(result.sha256, sha256)
    assert.deepEqual(readFileSync(dest), payload)
    assert.equal(readKernelDownloadMarker(dest), null)
    assert.equal(readFileSync(`${dest}.version`, 'utf8').trim(), VERSION)
  } finally {
    globalThis.fetch = originalFetch
    rmSync(dir, { recursive: true, force: true })
  }
})

test('downloadKernel 校验失败删除 .part 并保留下载标记', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-gemini-kernel-bad-'))
  const dest = join(dir, 'gemini-web2api-go.exe')
  const payload = Buffer.from('fake-kernel-binary')
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => new Response(payload, {
    status: 200,
    headers: { 'content-length': String(payload.length) }
  })
  try {
    await assert.rejects(
      downloadKernel(dest, { version: VERSION, expectedSha256: '0'.repeat(64) }),
      /SHA-256 校验失败/
    )
    assert.equal(readKernelDownloadMarker(dest).version, VERSION)
    assert.throws(() => readFileSync(`${dest}.part`), /ENOENT/)
    assert.throws(() => readFileSync(dest), /ENOENT/)
  } finally {
    globalThis.fetch = originalFetch
    rmSync(dir, { recursive: true, force: true })
  }
})

test('downloadKernel 下载失败时在标记里记录 error/failedAt 并保留 startedAt', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-gemini-kernel-http-'))
  const dest = join(dir, 'gemini-web2api-go.exe')
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => new Response('server down', { status: 500 })
  try {
    await assert.rejects(
      downloadKernel(dest, { version: VERSION, expectedSha256: 'a'.repeat(64) }),
      /HTTP 500/
    )
    const marker = readKernelDownloadMarker(dest)
    assert.equal(marker.version, VERSION)
    assert.equal(marker.url.includes(VERSION), true)
    assert.match(marker.error, /HTTP 500/)
    assert.match(marker.startedAt, /^\d{4}-\d{2}-\d{2}T/)
    assert.match(marker.failedAt, /^\d{4}-\d{2}-\d{2}T/)
    assert.throws(() => readFileSync(`${dest}.part`), /ENOENT/)
  } finally {
    globalThis.fetch = originalFetch
    rmSync(dir, { recursive: true, force: true })
  }
})

test('downloadKernel 参数非法时不写下载标记', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-gemini-kernel-invalid-'))
  const dest = join(dir, 'gemini-web2api-go.exe')
  try {
    await assert.rejects(
      downloadKernel(dest, { version: VERSION, expectedSha256: '' }),
      /缺少或非法的预期 SHA-256/
    )
    assert.equal(readKernelDownloadMarker(dest), null)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
