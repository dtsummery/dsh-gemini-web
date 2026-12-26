/**
 * gemini-web2api-go 内核托管层。
 *
 * 职责：定位（必要时下载）单文件内核，启动/守护进程，并封装它的 admin REST
 * （Cookie 池、代理池、API key、连通性诊断）。本模块不依赖 DSH 的任何接口，
 * 可以独立测试。
 */
import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync, chmodSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { dirname, join } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'

/**
 * 内核版本解析策略。
 *
 * 这个常量只是**离线回退值**：下载内核时先向 GitHub 查最新 release，查得到就用最新，
 * 查不到（无网络、被墙、API 限流）才回退到这里。当前固定为 v4.37.0，是为了对齐
 * 含上游未合并修复的自编译修复版；同版本覆盖默认由 shouldSkipKernelInstall 拦截。
 */
export const KERNEL_VERSION = 'v4.37.0'

/** 查询最新 release 的 GitHub API（匿名限额 60 次/小时，够设置页按需调用）。 */
const KERNEL_RELEASE_API = 'https://api.github.com/repos/zexadev/gemini-web2api-go/releases/latest'

/** 最新版本探测结果的缓存：设置页反复打开时不必每次都打 GitHub API。 */
const LATEST_TTL_MS = 10 * 60 * 1000
let latestCache = { version: '', at: 0 }

/** 平台对应的 release 资产名。 */
export function kernelAssetName(version = KERNEL_VERSION) {
  const plat = process.platform
  const arch = process.arch
  const suffix = plat === 'win32' ? '.exe' : ''
  const osName = plat === 'win32' ? 'windows' : plat === 'darwin' ? 'darwin' : 'linux'
  const archName = arch === 'arm64' ? 'arm64' : 'amd64'
  return `gemini-web2api-go_${version}_${osName}_${archName}${suffix}`
}

export function kernelDownloadUrl(version = KERNEL_VERSION, asset = kernelAssetName(version)) {
  return `https://github.com/zexadev/gemini-web2api-go/releases/download/${version}/${asset}`
}

/** release 附带的校验和文件名与地址。 */
export const KERNEL_CHECKSUMS_ASSET = 'SHA256SUMS.txt'

export function kernelChecksumsUrl(version = KERNEL_VERSION) {
  return `https://github.com/zexadev/gemini-web2api-go/releases/download/${version}/${KERNEL_CHECKSUMS_ASSET}`
}

/** 解析 `SHA256SUMS.txt`：支持 `hash  file` 与 `hash *file` 两种常见格式。 */
export function parseKernelChecksums(text) {
  const checksums = new Map()
  for (const rawLine of String(text ?? '').split(/\r?\n/)) {
    const line = rawLine.trim()
    if (line.length === 0 || line.startsWith('#')) continue
    const match = /^([a-fA-F0-9]{64})\s+\*?(.+?)\s*$/.exec(line)
    if (match === null) continue
    checksums.set(match[2], match[1].toLowerCase())
  }
  return checksums
}

/**
 * 下载指定版本的 SHA256SUMS.txt，取出当前平台资产的 sha256。
 * 校验和获取失败必须视为安装失败，不能静默跳过校验。
 * @returns {Promise<string>} 小写 64 位 sha256
 */
export async function fetchKernelChecksums(version = KERNEL_VERSION, proxyUrl = '', { signal } = {}) {
  const asset = kernelAssetName(version)
  const url = kernelChecksumsUrl(version)
  const res = await fetchWithOptionalProxy(url, proxyUrl, {
    headers: { 'User-Agent': 'dsh-gemini-web' },
    signal: signal ?? AbortSignal.timeout(30000)
  })
  if (!res.ok) throw new Error(`获取内核校验和失败：HTTP ${res.status}（${url}）`)
  const checksums = parseKernelChecksums(await res.text())
  const sha256 = checksums.get(asset)
  if (typeof sha256 !== 'string') {
    throw new Error(`校验和文件里没有当前平台资产 ${asset}。请手动下载并核对：${kernelDownloadUrl(version, asset)}`)
  }
  return sha256
}

/** 校验预期 sha256 的格式并返回小写值。 */
function normalizedExpectedSha256(expectedSha256, url = '') {
  const expected = String(expectedSha256 ?? '').trim().toLowerCase()
  if (!/^[a-f0-9]{64}$/.test(expected)) {
    throw new Error(`缺少或非法的预期 SHA-256（${expectedSha256 ?? '空'}），已拒绝安装内核${url ? `：${url}` : ''}`)
  }
  return expected
}

/** 校验实际下载的 sha256；不匹配时抛出包含手动下载地址的错误。 */
export function verifyKernelSha256(expectedSha256, actualSha256, url = '') {
  const expected = normalizedExpectedSha256(expectedSha256, url)
  const actual = String(actualSha256 ?? '').trim().toLowerCase()
  if (actual !== expected) {
    throw new Error(
      `内核 SHA-256 校验失败：期望 ${expected}，实际 ${actual}。下载文件已删除，请重试或手动下载：${url || '(无下载地址)'}`
    )
  }
  return true
}

/** 下载标记文件：记录一次尚未成功完成的内核下载。 */
export function kernelDownloadMarkerPath(destPath) {
  return `${destPath}.download.json`
}

/** 读下载标记；不存在返回 null，内容损坏也返回一个标记对象以便设置页告警。 */
export function readKernelDownloadMarker(destPath) {
  const markerPath = kernelDownloadMarkerPath(destPath)
  try {
    const parsed = JSON.parse(readFileSync(markerPath, 'utf8'))
    return parsed !== null && typeof parsed === 'object' ? parsed : { corrupt: true, path: markerPath }
  } catch (error) {
    if (error?.code === 'ENOENT') return null
    return { corrupt: true, path: markerPath }
  }
}

/** 写下载标记（下载开始前调用，成功后由 downloadKernel 删除）。 */
export function writeKernelDownloadMarker(destPath, marker) {
  writeFileSync(kernelDownloadMarkerPath(destPath), `${JSON.stringify(marker, null, 2)}\n`, 'utf8')
}

/**
 * 查内核最新 release 版本（带 10 分钟缓存）。
 * @returns {Promise<string>} 形如 `v4.28.0`；查询失败抛错，由调用方决定回退。
 */
export async function fetchLatestKernelVersion({ proxyUrl = '', signal } = {}) {
  const fresh = latestCache.version !== '' && Date.now() - latestCache.at < LATEST_TTL_MS
  if (fresh) return latestCache.version
  const res = await fetchWithOptionalProxy(KERNEL_RELEASE_API, proxyUrl, {
    headers: { 'User-Agent': 'dsh-gemini-web', Accept: 'application/vnd.github+json' },
    signal: signal ?? AbortSignal.timeout(15000)
  })
  if (!res.ok) throw new Error(`查询内核最新版本失败：HTTP ${res.status}`)
  const data = await res.json()
  const tag = typeof data?.tag_name === 'string' ? data.tag_name.trim() : ''
  if (!/^v\d+\.\d+\.\d+$/.test(tag)) throw new Error(`内核最新版本响应异常：${JSON.stringify(data?.tag_name)}`)
  latestCache = { version: tag, at: Date.now() }
  return tag
}

/**
 * 决定这次要下载哪个版本。
 *
 * 优先级：显式指定（prefer）> GitHub 最新 > 内置回退值。查询失败不视为错误 ——
 * 断网时仍应能用内置版本把内核装起来。
 * @returns {Promise<{version: string, source: 'pinned'|'latest'|'fallback', error?: string}>}
 */
export async function resolveKernelVersion({ proxyUrl = '', prefer = '' } = {}) {
  if (prefer) return { version: prefer, source: 'pinned' }
  try {
    return { version: await fetchLatestKernelVersion({ proxyUrl }), source: 'latest' }
  } catch (error) {
    return { version: KERNEL_VERSION, source: 'fallback', error: error?.message ?? String(error) }
  }
}

/** 版本标记文件：记录上一次成功下载的版本，用于判断本地内核新旧。 */
export function kernelVersionFile(binPath) {
  return `${binPath}.version`
}

/** 读本地已下载内核的版本标记，没有则返回空串。 */
export function readInstalledKernelVersion(binPath) {
  try {
    return readFileSync(kernelVersionFile(binPath), 'utf8').trim()
  } catch {
    return ''
  }
}

/** 比较 `v4.9.0` / `v4.10.0` 这类版本号，a>b 返回正数。 */
export function compareKernelVersion(a, b) {
  const parse = (v) => String(v ?? '').replace(/^v/i, '').split('.').map((n) => Number.parseInt(n, 10) || 0)
  const [x, y] = [parse(a), parse(b)]
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0)
    if (d !== 0) return d
  }
  return 0
}

/**
 * 是否应跳过内核安装，避免同版本官方包覆盖自编译修复版。
 *
 * 只有显式 force === true 才允许同版本重装；已安装版本未知（空串）时也放行，
 * 让首次安装或无法判定版本的旧内核仍能按原流程安装。
 * @param {{ installedVersion?: string, targetVersion?: string, force?: boolean }} options
 * @returns {boolean}
 */
export function shouldSkipKernelInstall({ installedVersion = '', targetVersion = '', force = false } = {}) {
  if (force === true) return false
  const installed = String(installedVersion ?? '').trim()
  const target = String(targetVersion ?? '').trim()
  if (installed === '' || target === '') return false
  return compareKernelVersion(installed, target) === 0
}

/** 选一个空闲的本地端口（避免与手工起的实例或其他软件撞车）。 */
export function findFreePort(preferred) {
  return new Promise((resolve) => {
    const srv = createServer()
    srv.once('error', () => {
      const srv2 = createServer()
      srv2.once('error', () => resolve(0))
      srv2.listen(0, '127.0.0.1', () => {
        const p = srv2.address().port
        srv2.close(() => resolve(p))
      })
    })
    srv.once('listening', () => {
      const p = srv.address().port
      srv.close(() => resolve(p))
    })
    srv.listen(preferred ?? 0, '127.0.0.1')
  })
}

/**
 * 带可选出口代理的 fetch。`init` 会原样透传给 fetch（headers / signal 等）。
 * 没装 undici 时静默退回直连，失败由调用方报告。
 */
async function fetchWithOptionalProxy(url, proxyUrl, init = {}) {
  if (!proxyUrl) return fetch(url, init)
  try {
    const { ProxyAgent } = await import('undici')
    return fetch(url, { ...init, dispatcher: new ProxyAgent(proxyUrl) })
  } catch {
    // 没有 undici 时退回直连，失败由调用方报告
    return fetch(url, init)
  }
}

/**
 * 下载内核二进制到目标路径（先写 .part 再改名，避免半成品被当成可用内核）。
 *
 * 下载开始前写 `.download.json` 崩溃标记；成功替换并写版本文件后删除标记。
 * 失败或进程崩溃时标记与 `.part` 会保留，设置页据此提示上次下载未完成。
 * 必须提供 `expectedSha256`，缺失或校验失败都拒绝安装。
 * @returns {Promise<{path: string, bytes: number, expected: number, version: string, sha256: string}>}
 */
export async function downloadKernel(destPath, {
  version = KERNEL_VERSION,
  proxyUrl = '',
  expectedSha256 = '',
  signal
} = {}) {
  const url = kernelDownloadUrl(version)
  const partPath = `${destPath}.part`
  // 参数非法时不应创建目录或留下标记，否则设置页会误报“系统异常中断”。
  const expected = normalizedExpectedSha256(expectedSha256, url)
  mkdirSync(dirname(destPath), { recursive: true })
  const marker = {
    version,
    startedAt: new Date().toISOString(),
    url,
    asset: kernelAssetName(version),
    sha256: expected
  }
  writeKernelDownloadMarker(destPath, marker)

  try {
    const res = await fetchWithOptionalProxy(url, proxyUrl, {
      headers: { 'User-Agent': 'dsh-gemini-web' },
      signal: signal ?? AbortSignal.timeout(10 * 60 * 1000)
    })
    if (!res.ok) throw new Error(`下载内核失败：HTTP ${res.status}（${url}）`)
    if (!res.body) throw new Error(`下载内核失败：响应没有内容（${url}）`)

    const total = Number(res.headers.get('content-length') ?? 0)
    const hash = createHash('sha256')
    let bytes = 0
    const meter = new Transform({
      transform(chunk, _encoding, callback) {
        hash.update(chunk)
        bytes += chunk.length
        callback(null, chunk)
      }
    })
    // pipeline 会处理背压、读取错误和写盘错误，并在任一端失败时销毁整条链。
    await pipeline(Readable.fromWeb(res.body), meter, createWriteStream(partPath))
    if (total > 0 && bytes !== total) {
      throw new Error(`下载内核不完整：期望 ${total} 字节，实际 ${bytes} 字节（${url}）`)
    }
    const actualSha256 = hash.digest('hex')
    verifyKernelSha256(expected, actualSha256, url)

    try {
      rmSync(destPath, { force: true })
      renameSync(partPath, destPath)
    } catch (error) {
      // 目标 exe 被正在运行的内核占用时，Windows 会直接拒绝删除/覆盖（EPERM）。
      throw new Error(`替换内核失败（${error?.code ?? '未知错误'}）：目标文件正被占用。请先点「重启内核」停掉内核，或确认没有别处运行着 gemini-web2api-go`)
    }
    try { chmodSync(destPath, 0o755) } catch {}
    try { writeFileSync(kernelVersionFile(destPath), `${version}\n`, 'utf8') } catch { /* 版本标记写失败不影响内核可用 */ }
    try { rmSync(kernelDownloadMarkerPath(destPath), { force: true }) } catch { /* 清理失败时保留标记，但内核已可用 */ }
    return { path: destPath, bytes, expected: total, version, sha256: actualSha256 }
  } catch (error) {
    // 失败/中止都清理半成品，但保留标记，供设置页提示“上次下载未完成”。
    try {
      writeKernelDownloadMarker(destPath, {
        ...marker,
        error: String(error),
        failedAt: new Date().toISOString()
      })
    } catch {
      // 标记写失败不应覆盖原始下载错误。
    }
    try { rmSync(partPath, { force: true }) } catch {}
    throw error
  }
}

/** 内核进程 + admin REST 客户端。 */
export class Kernel {
  /**
   * @param {{binPath: string, port: number, dbPath: string, adminToken: string, apiKey: string, proxyUrl?: string, extraArgs?: string[], onLog?: (line: string) => void}} opts
   */
  constructor(opts) {
    this.opts = opts
    this.child = null
    /** 端口上是别人（如上次退出后残留）起的实例：本对象不持有子进程，但内核确实可用。 */
    this.adopted = false
    this.base = `http://127.0.0.1:${opts.port}`
  }

  get apiBaseUrl() {
    return `${this.base}/v1`
  }

  async health() {
    try {
      const res = await fetch(`${this.base}/`, { signal: AbortSignal.timeout(3000) })
      if (!res.ok) return undefined
      return await res.json()
    } catch {
      return undefined
    }
  }

  /** 启动内核；若端口上已经有健康实例则直接复用，不重复起进程。 */
  async start() {
    const alive = await this.health()
    if (alive) {
      // 复用不持有子进程，但 running 必须为 true：否则 Cookie 自愈守护会整段失效。
      this.adopted = true
      return { reused: true, banner: alive }
    }
    this.adopted = false

    const { binPath, port, dbPath, adminToken, apiKey, proxyUrl, extraArgs = [], onLog } = this.opts
    if (!binPath || !existsSync(binPath)) throw new Error(`内核不存在：${binPath}`)
    mkdirSync(join(dbPath, '..'), { recursive: true })

    const args = [
      '--port', String(port),
      '--db', dbPath,
      '--admin-token', adminToken,
      '--api-key', apiKey,
      ...(proxyUrl ? ['--proxy', proxyUrl] : []),
      ...extraArgs
    ]
    this.child = spawn(binPath, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    const pipe = (stream, tag) => {
      let buf = ''
      stream?.on('data', (d) => {
        buf += d.toString()
        const lines = buf.split(/\r?\n/)
        buf = lines.pop() ?? ''
        for (const line of lines) if (line.trim()) onLog?.(`[${tag}] ${line}`)
      })
    }
    pipe(this.child.stdout, 'kernel')
    pipe(this.child.stderr, 'kernel:err')
    this.child.on('exit', (code) => onLog?.(`[kernel] exited code=${code}`))

    const deadline = Date.now() + 20000
    while (Date.now() < deadline) {
      const h = await this.health()
      if (h) return { reused: false, banner: h }
      await new Promise((r) => setTimeout(r, 400))
    }
    throw new Error('内核启动超时（20s 内 / 未就绪）')
  }

  async stop() {
    this.adopted = false
    if (!this.child) return false
    try { this.child.kill() } catch {}
    this.child = null
    return true
  }

  /**
   * 结束实例：托管实例直接结束子进程；复用来的残留实例按监听端口反查 PID 再结束。
   *
   * 更新内核二进制之前必须先调它 —— Windows 下正在运行的 exe 被进程占用，
   * 覆盖或删除都会 EPERM。
   * @returns {Promise<boolean>}
   */
  async shutdown() {
    if (this.child) {
      try { this.child.kill() } catch {}
      const deadline = Date.now() + 5000
      while (Date.now() < deadline && this.child && this.child.exitCode === null) {
        await new Promise((resolve) => setTimeout(resolve, 200))
      }
      this.child = null
    } else if (this.adopted) {
      await this.killByPort()
    }
    this.adopted = false
    return true
  }

  /**
   * 重启内核：先结束实例，再重新拉起。
   * @returns {Promise<{reused: boolean, banner: any}>}
   */
  async restart() {
    await this.shutdown()
    return this.start()
  }

  /** 按监听端口反查 PID 并结束进程（只用于接管残留内核）。 */
  async killByPort() {
    if (process.platform !== 'win32') return false
    const stdout = await new Promise((resolve) => {
      execFile('netstat', ['-ano', '-p', 'tcp'], { windowsHide: true, timeout: 15000 }, (_error, out) => resolve(String(out ?? '')))
    })
    const pattern = new RegExp(`[:.]${this.opts.port}\\s`)
    const line = stdout.split(/\r?\n/).find((row) => /LISTENING/i.test(row) && pattern.test(row))
    const pid = line?.trim().split(/\s+/).pop()
    if (!pid || !/^\d+$/.test(pid)) return false
    await new Promise((resolve) => {
      execFile('taskkill', ['/PID', pid, '/T', '/F'], { windowsHide: true, timeout: 15000 }, () => resolve(undefined))
    })
    await new Promise((resolve) => setTimeout(resolve, 1200))
    return true
  }

  get running() {
    return Boolean(this.child && this.child.exitCode === null) || this.adopted === true
  }

  /** admin REST 调用（Bearer adminToken）。 */
  async admin(path, { method = 'GET', body } = {}) {
    const res = await fetch(`${this.base}/admin/api${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${this.opts.adminToken}`,
        ...(body ? { 'Content-Type': 'application/json' } : {})
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(30000)
    })
    const text = await res.text()
    let json
    try { json = JSON.parse(text) } catch { json = { raw: text } }
    if (!res.ok) throw new Error(`admin ${path} → HTTP ${res.status}: ${text.slice(0, 300)}`)
    return json
  }

  listCookies() { return this.admin('/cookies') }
  addCookie(label, cookie, note = '') { return this.admin('/cookies', { method: 'POST', body: { label, cookie, note } }) }
  deleteCookie(id) { return this.admin(`/cookies/${id}`, { method: 'DELETE' }) }
  checkCookie(id) { return this.admin(`/cookies/${id}/check`, { method: 'POST' }) }
  rotateCookie(id) { return this.admin(`/cookies/${id}/rotate`, { method: 'POST' }) }
  toggleCookie(id) { return this.admin(`/cookies/${id}/toggle`, { method: 'POST' }) }
  listProxies() { return this.admin('/proxies') }
  addProxy(name, url) { return this.admin('/proxies', { method: 'POST', body: { name, url } }) }
  availableModels() { return this.admin('/config') }
  test(prompt = 'Reply with one short word.', proxyId) {
    const q = new URLSearchParams({ prompt })
    if (proxyId !== undefined) q.set('proxy_id', String(proxyId))
    return this.admin(`/test?${q.toString()}`)
  }

  /** 读取内核当前模型清单（用于 DSH 侧模型开关默认值）。 */
  async models() {
    const res = await fetch(`${this.base}/v1/models`, {
      headers: { Authorization: `Bearer ${this.opts.apiKey}` },
      signal: AbortSignal.timeout(5000)
    })
    if (!res.ok) return []
    const json = await res.json()
    return (json.data ?? []).map((m) => m.id)
  }
}

/** 读取 .env.local 风格的键值文件。 */
export function readKeyValueFile(path) {
  if (!existsSync(path)) return {}
  const out = {}
  for (const line of readFileSync(path, 'utf8').split(/\r?\n/)) {
    const m = /^([A-Z_]+)=(.*)$/.exec(line.trim())
    if (m) out[m[1]] = m[2]
  }
  return out
}

/** 覆写 .env.local 风格的键值文件。 */
export function writeKeyValueFile(path, kv) {
  mkdirSync(join(path, '..'), { recursive: true })
  const body = Object.entries(kv).map(([k, v]) => `${k}=${v}`).join('\n') + '\n'
  writeFileSync(path, body, 'utf8')
}
