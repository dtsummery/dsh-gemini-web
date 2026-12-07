/**
 * dsh-gemini-web — host 侧插件。
 *
 * 把 Google Gemini 网页端（gemini.google.com）接进 DSH：
 * 1. 托管单文件反代内核 gemini-web2api-go（启动、健康检查、退出时回收）；
 * 2. 在设置里点「登录」时拉起一个插件专属 profile 的 Chrome/Edge，用户正常登录后
 *    直接读取浏览器里的 Google cookie 并写入内核的 Cookie 池（免复制粘贴）；
 * 3. 用 {@link GeminiWebAdapter} 把 `gemini-web` 这个 provider 注册进 DSH 的 LLM 服务。
 *
 * 配置就是本插件条目的 {@link Config}（设置 → Gemini 网页端 独立分区），
 * 设置变更经 settings 文档事件推回运行态，改动即时生效。
 *
 * @module dsh-gemini-web
 */
import z from '@deepseek-ai/schemastery'
import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import {
  Kernel,
  KERNEL_VERSION,
  compareKernelVersion,
  downloadKernel,
  fetchKernelChecksums,
  findFreePort,
  kernelDownloadUrl,
  readInstalledKernelVersion,
  readKernelDownloadMarker,
  readKeyValueFile,
  resolveKernelVersion,
  writeKeyValueFile
} from './kernel.js'
import {
  LoginBrowser,
  REQUIRED_COOKIES,
  browserProcessName,
  cookieHeaderFrom,
  detectBrowser,
  systemUserDataDir
} from './edge-login.js'
import { KeepAliveBrowser, rotationFingerprint } from './keepalive.js'
import { GeminiWebAdapter, DEFAULT_MODELS, MODEL_CATALOG } from './adapter.js'

/** Cordis 插件名。 */
export const name = 'dsh-gemini-web'

/** 需要就绪的服务：LLM 注册表与设置服务。 */
export const inject = ['llm', 'settings']

/** 注册给 DSH 的 provider 路由名。 */
const PROVIDER_ID = 'gemini-web'

/**
 * 插件设置命名空间。
 *
 * DSH 0.2.x 起设置命名空间就是插件**条目的 id**（见 `cordis.patch.yml` 的 `id:`），
 * 宿主按它把 {@link Config} 投影成设置项，浏览器侧也用同一个 id 调
 * `ctx.configForms.get(NS)` 读写这份配置 —— 两边必须字面一致。
 */
export const NS = 'gemini-web'

/**
 * 组合行配置（同时是设置 schema）。
 *
 * 每个可编辑字段都要 `.volatile()`：0.2.x 的 Loader 会把**实时引用**交给 `apply()`，
 * 设置页的改动就地提交、不重新挂载插件 —— 于是读取时必须用 {@link resolveConfig}
 * 拆引用，直接当值合并会拿到引用对象而不是配置值。
 */
const Config = z.object({
  /** 总开关：关闭时不启动内核、不注册 provider。 */
  enabled: z.boolean().default(true).volatile(),
  /** 反代内核可执行文件路径；留空使用 ~/.dsh/gemini-web/bin/ 下的自动路径。 */
  kernelPath: z.string().default('').volatile(),
  /** 内核监听端口；0 = 首次启动时自动选一个空闲端口并记住。 */
  port: z.number().default(0).volatile(),
  /** 内核出口代理，留空时沿用 DSH 进程里的 HTTPS_PROXY/HTTP_PROXY。 */
  proxyUrl: z.string().default('').volatile(),
  /** 受控浏览器可执行文件路径；留空自动探测 Chrome/Edge。 */
  browserPath: z.string().default('').volatile(),
  /** 允许 DSH 把「网页端模型不支持真正的工具调用」这一限制写进系统提示。 */
  exposeLimitationNotice: z.boolean().default(true).volatile(),
  /** Cookie 保活：常驻无窗口 headless 浏览器维持 Google 的 DBSC 轮转，把新 cookie 回写内核。 */
  keepAliveEnabled: z.boolean().default(true).volatile(),
  /** 保活检查间隔（分钟）：每次检查读一次浏览器 cookie（很轻），票变了才回写内核。
   *  默认 0.25 分钟（15 秒）——Google 轮转后旧票立即失效，间隔直接等于失败窗口（浏览器实测 9–18 分钟轮转一次）。 */
  keepAliveIntervalMinutes: z.number().default(0.25).volatile(),
  /** 暴露给 DSH 的模型 id 列表：只把这些模型放进会话窗口的模型选择器。 */
  models: z.array(z.string()).default([...DEFAULT_MODELS]).volatile()
})

/**
 * 把 `apply()` 收到的配置拆成普通键值对象。
 *
 * `.volatile()` 字段的值是带 `.get()` 的实时引用（每次读都是当前生效值），
 * 其余字段本身就是值。**每次读配置都重新拆一遍**，否则拿到的是启动时的旧快照。
 * @param {object} config - `apply()` 的第二个参数。
 * @returns {object} 普通配置对象。
 */
function resolveConfig(config) {
  if (config === null || typeof config !== 'object') return {}
  const out = {}
  for (const [key, value] of Object.entries(config)) {
    out[key] = value !== null && typeof value === 'object' && typeof value.get === 'function' ? value.get() : value
  }
  return out
}

/** 设置 schema：Loader 读它把本条目配置投影成设置项（可编辑字段须 `.volatile()`）。 */
export { Config }

/** 状态目录：内核、凭据、浏览器 profile 都落在这里。 */
function stateDir() {
  return join(homedir(), '.dsh', 'gemini-web')
}

/**
 * 把若干配置来源合并成一份完整配置。
 *
 * 条目配置可能是空对象（用户从没在设置界面里改过，或被显式清空），
 * 这时必须回退到组合行配置的默认值 —— 否则 `enabled` 会变成 `undefined`，
 * 被误判成"插件已停用"，连内核对都拿不到。
 * @param {...object} sources - 从低优先级到高优先级的配置来源。
 * @returns {{enabled: boolean, kernelPath: string, port: number, proxyUrl: string, browserPath: string, exposeLimitationNotice: boolean, keepAliveEnabled: boolean, keepAliveIntervalMinutes: number, models: string[]}}
 */
function normalizeConfig(...sources) {
  const merged = Object.assign({}, ...sources.filter((source) => source && typeof source === 'object'))
  const port = Number(merged.port)
  const keepAliveMinutes = Number(merged.keepAliveIntervalMinutes)
  const models = Array.isArray(merged.models)
    ? merged.models.filter((id) => typeof id === 'string' && id.length > 0)
    : []
  return {
    enabled: merged.enabled !== false,
    kernelPath: typeof merged.kernelPath === 'string' ? merged.kernelPath : '',
    port: Number.isFinite(port) && port > 0 ? Math.floor(port) : 0,
    proxyUrl: typeof merged.proxyUrl === 'string' ? merged.proxyUrl : '',
    browserPath: typeof merged.browserPath === 'string' ? merged.browserPath : '',
    exposeLimitationNotice: merged.exposeLimitationNotice !== false,
    keepAliveEnabled: merged.keepAliveEnabled !== false,
    keepAliveIntervalMinutes: Number.isFinite(keepAliveMinutes) ? Math.min(120, Math.max(0.1, keepAliveMinutes)) : 0.25,
    // 空列表回退默认：一个模型都不暴露会让 provider 在选择器里消失。
    models: models.length > 0 ? models : DEFAULT_MODELS
  }
}

/** 生成一次性的随机凭据。 */
function randomSecret(prefix = '') {
  return prefix + randomBytes(16).toString('hex')
}

/**
 * Cordis 插件入口。
 * @param ctx - host 插件上下文。
 * @param entryConfig - 本条目在 profile 里的配置；`.volatile()` 字段是实时引用，
 *   一律经 {@link resolveConfig} 读取。
 */
export function apply(ctx, entryConfig = {}) {
  const tag = '[dsh-gemini-web] '
  const log = (msg) => ctx.logger?.info?.(tag + msg)
  const warn = (msg) => ctx.logger?.warn?.(tag + msg)

  const dir = stateDir()
  mkdirSync(dir, { recursive: true })

  /** 内核凭据（admin token / API key / 端口）持久化在 kernel.env。 */
  const envPath = join(dir, 'kernel.env')
  const stored = readKeyValueFile(envPath)
  const adminToken = stored.ADMIN_TOKEN || randomSecret()
  const apiKey = stored.API_KEY || randomSecret('sk-gemini-')
  let kernelPort = Number(stored.PORT || 0)

  let config = normalizeConfig(resolveConfig(entryConfig))
  /** 探测到的系统出口代理：内核访问 Google 必须走它，直连会超时。 */
  let detectedProxy = ''
  let proxyProbed = false
  let kernel = null
  let starting = null
  let loginState = { phase: 'idle', message: '未登录', at: Date.now() }
  let browser = null
  let disposed = false

  /** Cookie 保活：常驻 headless 浏览器 + 它的运行状态。 */
  let keepAlive = null
  let keepAliveTimer = null
  let kernelWatchdog = null
  /** 登录票超过这么久没变化，就重启保活浏览器催一次轮转（实测浏览器 9–18 分钟换发一次）。 */
  const STALE_ROTATE_MS = 25 * 60 * 1000
  const keepAliveState = {
    busy: false,
    lastCheckAt: 0,
    lastPushAt: 0,
    lastVerifyAt: 0,
    // 内核报过「登录票不可用」时置位：若浏览器也没换票，就重启浏览器催票。
    forceRotate: false,
    lastForceRotateAt: 0,
    // 登录票最后一次变化的时刻。长时间不动说明浏览器侧也没在轮转，需要催一次。
    lastRotateAt: Date.now(),
    pushes: 0,
    fingerprint: '',
    lastError: ''
  }

  const currentConfig = () => config

  /** 内核二进制路径：显式配置 > 状态目录下的默认位置。 */
  const kernelPath = () => {
    const configured = currentConfig().kernelPath
    if (typeof configured === 'string' && configured.length > 0) return configured
    const exe = process.platform === 'win32' ? 'gemini-web2api-go.exe' : 'gemini-web2api-go'
    return join(dir, 'bin', exe)
  }

  /** 出口代理：显式配置 > 探测到的系统代理 > DSH 进程环境里的代理。 */
  const proxyUrl = () => {
    const configured = currentConfig().proxyUrl
    if (typeof configured === 'string' && configured.length > 0) return configured
    if (detectedProxy.length > 0) return detectedProxy
    return process.env.HTTPS_PROXY || process.env.HTTP_PROXY || ''
  }

  const baseUrl = () => `http://127.0.0.1:${kernelPort}/v1`

  /** 确保内核在跑；并发调用共享同一次启动。 */
  const ensureKernel = async () => {
    if (!currentConfig().enabled) throw new Error('插件已在设置里停用：请到「设置 → 插件 → Gemini 网页端」勾选「启用 Gemini 网页端 provider」')
    if (!proxyProbed) {
      detectedProxy = await resolveProxy()
      proxyProbed = true
      log(`内核出口代理：${detectedProxy.length > 0 ? detectedProxy : '(未探测到，内核将直连 Google)'}`)
    }
    if (kernel !== null && kernel.running) return kernel
    if (starting !== null) return starting
    starting = (async () => {
      const binPath = kernelPath()
      if (!existsSync(binPath)) {
        throw new Error(`反代内核不存在：${binPath}（在设置里点「下载内核」，或手动指定路径）`)
      }
      if (!kernelPort) {
        kernelPort = Number(currentConfig().port) || (await findFreePort(8083))
        writeKeyValueFile(envPath, { ADMIN_TOKEN: adminToken, API_KEY: apiKey, PORT: String(kernelPort) })
      }
      const instance = new Kernel({
        binPath,
        port: kernelPort,
        dbPath: join(dir, 'kernel.db'),
        adminToken,
        apiKey,
        proxyUrl: proxyUrl(),
        onLog: (line) => log(line)
      })
      const started = await instance.start()
      kernel = instance
      log(`内核已就绪（端口 ${kernelPort}${started.reused ? '，复用现有实例' : ''}）`)
      return instance
    })().finally(() => {
      starting = null
    })
    return starting
  }

  /** 执行一个短命令并收下输出（用于检测/关闭系统浏览器）。 */
  const runCommand = (file, args) =>
    new Promise((resolve) => {
      execFile(file, args, { windowsHide: true, timeout: 20000 }, (error, stdout, stderr) => {
        resolve({ ok: error === null, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') })
      })
    })

  /**
   * 探测内核的出口代理：显式配置 > Windows 系统代理（Internet Settings） > 进程环境变量。
   *
   * 内核在带 cookie 的请求前要先去 gemini.google.com 取 XSRF token，那一步走的是同一个出口；
   * 探测不到就会直连 Google（本机直连不通），表现为"cookie 池里的账号都不可用"。
   * @returns {Promise<string>} 代理 URL；空串表示直连。
   */
  const resolveProxy = async () => {
    const configured = currentConfig().proxyUrl
    if (typeof configured === 'string' && configured.length > 0) return configured
    if (process.platform === 'win32') {
      const base = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'
      const enabled = await runCommand('reg', ['query', base, '/v', 'ProxyEnable'])
      if (/0x1\b/.test(enabled.stdout)) {
        const server = await runCommand('reg', ['query', base, '/v', 'ProxyServer'])
        const match = /ProxyServer\s+REG_SZ\s+(\S+)/.exec(server.stdout)
        if (match) {
          const perProtocol = /(?:^|;)https?=([^;]+)/.exec(match[1])
          const candidate = (perProtocol ? perProtocol[1] : match[1]).trim()
          if (candidate.length > 0) return /^https?:\/\//.test(candidate) ? candidate : `http://${candidate}`
        }
      }
    }
    return process.env.HTTPS_PROXY || process.env.HTTP_PROXY || ''
  }

  /** 系统浏览器当前是否在运行（它占用 profile 时无法读取 cookie）。 */
  const isBrowserRunning = async (bin) => {
    if (process.platform !== 'win32') return false
    const name = browserProcessName(bin)
    const result = await runCommand('tasklist', ['/FI', `IMAGENAME eq ${name}`, '/NH'])
    return result.stdout.toLowerCase().includes(name.toLowerCase())
  }

  /** 关闭系统浏览器的全部进程（读它的 profile 之前必须先做）。 */
  const killBrowserProcesses = async (bin) => {
    if (process.platform !== 'win32') return
    await runCommand('taskkill', ['/IM', browserProcessName(bin), '/F', '/T'])
    await new Promise((resolve) => setTimeout(resolve, 2500))
  }

  /**
   * 把一份 cookie 串写入内核 Cookie 池，并清掉本插件先前写入的旧账号。
   *
   * 顺序是**先加新号、再删旧号**：保活会周期性回写，反过来的话替换瞬间内核池里没有
   * 可用账号，正在进行的请求会被打断。
   * @param {string} cookie - Cookie 请求头串。
   * @param {string} note - 账号备注（区分「登录写入」与「保活回写」）。
   */
  const pushCookieToKernel = async (cookie, note = 'DSH 设置页免粘贴登录') => {
    const instance = await ensureKernel()
    const existing = await instance.listCookies().catch(() => ({ items: [] }))
    const stale = (existing.items ?? []).filter((item) => typeof item.label === 'string' && item.label.startsWith('dsh-gemini-web'))
    const created = await instance.addCookie(`dsh-gemini-web ${new Date().toISOString().slice(0, 16)}`, cookie, note)
    for (const item of stale) {
      if (item.id !== created.id) await instance.deleteCookie(item.id).catch(() => {})
    }
    const check = await instance.checkCookie(created.id).catch(() => undefined)
    if (check && check.ok === false) {
      warn(`写入的 cookie 检测未通过：${check.detail ?? check.error ?? '未知原因'}`)
    }
    return { id: created.id, check }
  }

  /** 一组 cookie 是否包含全部登录态关键项。 */
  const hasRequiredCookies = (cookies) => {
    const names = new Set(cookies.map((c) => c.name))
    return REQUIRED_COOKIES.every((name) => names.has(name))
  }

  /**
   * 清掉占着插件 profile 的残留 headless 保活实例（不动可见的登录窗口）。
   * 登录前必须做这一步：profile 被 headless 占着时，新的登录窗口会被 Edge 的单实例
   * 机制顶掉 —— 表现就是「点登录、窗口一闪就没了」。
   */
  const killStaleHeadlessBrowsers = async () => {
    const probe = new KeepAliveBrowser({
      browserPath: currentConfig().browserPath,
      profileDir: join(dir, 'browser-profile')
    })
    await probe.killStaleProfileProcesses().catch(() => {})
  }

  /**
   * 设置页第一步：打开一个**不带任何自动化参数**的浏览器窗口，
   * 用户在里面正常登录 Google。带 --remote-debugging-port 的窗口会被
   * Google 登录页判定为"不安全的浏览器/应用"，所以这一步必须干净。
   */
  const startLogin = async () => {
    if (loginState.phase === 'awaiting-confirm' && browser?.loginWindowOpen === true) return loginState
    if (loginState.phase === 'opening') return loginState
    // 先占住「登录中」这个状态，再让保活退场：保活 tick 是 15 秒一轮，
    // 顺序反了它就会在窗口打开前把 profile 抢回去，登录窗口一开就被顶掉。
    loginState = { phase: 'opening', message: '正在打开登录窗口…', at: Date.now() }
    await stopKeepAliveBrowser()
    await killStaleHeadlessBrowsers()
    const bin = detectBrowser(currentConfig().browserPath)
    if (bin === undefined) {
      loginState = { phase: 'error', message: '没找到 Chrome/Edge，请在设置里手动指定浏览器路径', at: Date.now() }
      return loginState
    }
    await browser?.close().catch(() => {})
    browser = new LoginBrowser({
      browserPath: currentConfig().browserPath,
      profileDir: join(dir, 'browser-profile'),
      onLog: (line) => log(line)
    })
    try {
      await browser.openLoginWindow()
      loginState = {
        phase: 'awaiting-confirm',
        message: '浏览器窗口已打开 Gemini 登录页：登录完成后回到这里点「我已完成登录」',
        at: Date.now()
      }
    } catch (error) {
      loginState = { phase: 'error', message: String(error?.message ?? error), at: Date.now() }
      browser = null
    }
    return loginState
  }

  /**
   * 设置页第二步：关掉登录窗口，再以调试模式打开同一 profile 读取 cookie 并写入内核。
   * 读取过程不访问任何 Google 页面，所以不会触发登录页的安全检测。
   */
  const confirmLogin = async () => {
    if (browser === null) {
      loginState = { phase: 'error', message: '登录窗口已关闭，请重新点「登录 Google」', at: Date.now() }
      return loginState
    }
    loginState = { phase: 'reading', message: '正在读取浏览器 cookie…', at: Date.now() }
    try {
      const cookies = await browser.readGoogleCookiesOnce({ timeoutMs: 40000 })
      if (!hasRequiredCookies(cookies)) {
        const names = new Set(cookies.map((c) => c.name))
        const missing = REQUIRED_COOKIES.filter((name) => !names.has(name))
        const sample = [...names].slice(0, 8).join('、')
        // 没读到登录态时把窗口还回去，用户可以继续完成登录后重试。
        await browser.openLoginWindow().catch(() => {})
        loginState = {
          phase: 'awaiting-confirm',
          message: `还没读到登录态（缺少 ${missing.join('、')}；该 profile 当前只有：${sample || '无'}）。请在窗口里确认已经能正常打开 Gemini，再点一次「我已完成登录」`,
          at: Date.now()
        }
        return loginState
      }
      const { check } = await pushCookieToKernel(cookieHeaderFrom(cookies))
      // 记下刚写进内核的登录票指纹，保活循环据此判断 Google 之后有没有换发新票。
      keepAliveState.fingerprint = rotationFingerprint(cookies)
      loginState = {
        phase: 'ok',
        message: check && check.ok === false
          ? `已写入 cookie，但内核检测未通过：${check.detail ?? '请重试'}`
          : '登录成功，已写入内核 Cookie 池',
        at: Date.now()
      }
      await browser.close().catch(() => {})
      browser = null
      // 登录态刚写好就立刻跑一轮保活，别让内核空等一个定时周期。
      void keepAliveTick(true)
    } catch (error) {
      // 读取环节本身出错（端口超时、profile 被占用等）也把窗口还回去，便于直接重试。
      await browser.openLoginWindow().catch(() => {})
      loginState = {
        phase: 'awaiting-confirm',
        message: `读取 cookie 失败：${String(error?.message ?? error)}。窗口已重新打开，可再次点「我已完成登录」`,
        at: Date.now()
      }
    }
    return loginState
  }

  /** 取消登录：关掉浏览器窗口。 */
  const cancelLogin = async () => {
    await browser?.close().catch(() => {})
    browser = null
    loginState = { phase: 'idle', message: '已取消登录', at: Date.now() }
    return loginState
  }

  /**
   * 从系统默认浏览器（Edge/Chrome）的 profile 里导入登录态。
   * 那里通常已经有用户平时登录好的 Google 会话，所以不需要任何登录交互；
   * 代价是必须先完全关闭该浏览器，让它释放 profile 独占锁。
   * @param {boolean} killFirst - true 时先强杀浏览器进程。
   */
  const importFromSystemBrowser = async (killFirst = false) => {
    const bin = detectBrowser(currentConfig().browserPath)
    if (bin === undefined) return { ok: false, message: '没找到 Chrome/Edge，请在设置里手动指定浏览器路径' }
    const userDataDir = systemUserDataDir(bin)
    if (userDataDir === undefined || !existsSync(userDataDir)) {
      return { ok: false, message: `没找到系统浏览器的用户数据目录：${userDataDir ?? '(未知)'}` }
    }
    if (await isBrowserRunning(bin)) {
      if (!killFirst) {
        return {
          ok: false,
          needClose: true,
          message: `${browserProcessName(bin)} 正在运行、独占着它的 profile。请先完全关闭浏览器，或勾选「先自动关闭浏览器」再点一次`
        }
      }
      log(`正在关闭 ${browserProcessName(bin)} 以读取它的登录态…`)
      await killBrowserProcesses(bin)
    }
    const reader = new LoginBrowser({
      browserPath: currentConfig().browserPath,
      profileDir: userDataDir,
      onLog: (line) => log(line)
    })
    try {
      const cookies = await reader.readGoogleCookiesOnce({ timeoutMs: 45000 })
      if (!hasRequiredCookies(cookies)) {
        const names = [...new Set(cookies.map((c) => c.name))].slice(0, 8).join('、')
        return {
          ok: false,
          message: `系统浏览器里没有 Google 登录态（当前只有：${names || '无'}）；请先在浏览器里登录 gemini.google.com`
        }
      }
      const { check } = await pushCookieToKernel(cookieHeaderFrom(cookies))
      keepAliveState.fingerprint = rotationFingerprint(cookies)
      const message = check && check.ok === false
        ? `已从系统浏览器导入，但内核检测未通过：${check.detail ?? '请重试'}`
        : '已从系统浏览器导入登录态'
      loginState = { phase: 'ok', message, at: Date.now() }
      void keepAliveTick(true)
      return { ok: true, message }
    } catch (error) {
      return { ok: false, message: `读取系统浏览器 profile 失败：${String(error?.message ?? error)}` }
    } finally {
      await reader.close().catch(() => {})
    }
  }

  /** 退出登录：关掉受控浏览器并清空内核 Cookie 池。 */
  const logout = async () => {
    await browser?.close().catch(() => {})
    browser = null
    await stopKeepAliveBrowser()
    keepAliveState.fingerprint = ''
    try {
      const instance = await ensureKernel()
      const existing = await instance.listCookies().catch(() => ({ items: [] }))
      for (const item of existing.items ?? []) await instance.deleteCookie(item.id).catch(() => {})
    } catch (error) {
      warn(`清空 Cookie 池失败：${String(error)}`)
    }
    loginState = { phase: 'idle', message: '已退出登录', at: Date.now() }
    return loginState
  }

  /**
   * 停掉保活浏览器（保留定时器）。
   *
   * 保活浏览器独占插件 profile，凡是要打开这个 profile 的操作（用户手动登录、
   * 退出登录）都必须先把它让出来，否则新窗口会因为 profile 被占用而起不来。
   */
  const stopKeepAliveBrowser = async () => {
    const instance = keepAlive
    keepAlive = null
    await instance?.stop().catch(() => {})
  }

  /**
   * 保活一轮：常驻的 headless 浏览器负责维持 Google 的设备绑定会话（DBSC）轮转，
   * 这里把换发后的 cookie 回写内核。
   *
   * 为什么必须这么做：登录态由 `__Secure-1PSIDTS` 承载，而这张票只有持有设备密钥的
   * 浏览器能换发；内核拿的是一次性快照，自己调 `RotateCookies` 只能刷到 `SIDCC` 系列，
   * 票一过期内核就被当成未登录（报 `no SNlM0e in page` / `fetch /app: HTTP 302`）。
   */
  const keepAliveTick = async (force = false) => {
    if (disposed) return { pushed: false, message: '插件已卸载' }
    if (!currentConfig().keepAliveEnabled) {
      await stopKeepAliveBrowser()
      return { pushed: false, message: 'Cookie 保活已在设置里关闭' }
    }
    // 登录流程与保活浏览器共用同一个 profile：登录期间必须让路，
    // 否则保活一启动就会把用户的登录窗口顶掉（窗口闪退）。
    if (loginState.phase === 'opening' || loginState.phase === 'awaiting-confirm' || loginState.phase === 'reading') {
      // 窗口被用户自己关掉、或打开卡住超过 1 分钟，就放行，别把保活永久卡死。
      const closed = loginState.phase === 'awaiting-confirm' && browser?.loginWindowOpen !== true
      const stuck = loginState.phase === 'opening' && Date.now() - loginState.at > 60000
      if (closed || stuck) {
        loginState = {
          phase: 'idle',
          message: closed ? '登录窗口已关闭，未完成登录' : '登录窗口打开失败，请重试',
          at: Date.now()
        }
      } else {
        return { pushed: false, message: '登录窗口使用中，保活暂时停用' }
      }
    }
    // 定时器 30 秒醒一次，启动浏览器可能要几秒到几十秒：加锁避免上一轮没结束就重入。
    if (keepAliveState.busy) return { pushed: false, message: '上一次保活检查还没结束' }
    const intervalMs = Math.max(0.1, currentConfig().keepAliveIntervalMinutes) * 60000
    if (!force && Date.now() - keepAliveState.lastCheckAt < intervalMs) {
      return { pushed: false, message: `距上次检查不足 ${currentConfig().keepAliveIntervalMinutes} 分钟` }
    }
    keepAliveState.busy = true
    keepAliveState.lastCheckAt = Date.now()
    try {
      if (kernel === null) return { pushed: false, message: '内核未运行，暂不保活' }
      const pool = await kernel.listCookies()
      const mine = (pool.items ?? []).filter((item) => typeof item.label === 'string' && item.label.startsWith('dsh-gemini-web'))
      if (mine.length === 0) {
        keepAliveState.lastError = '内核 Cookie 池里还没有本插件写入的账号'
        await stopKeepAliveBrowser()
        return { pushed: false, message: keepAliveState.lastError }
      }
      if (keepAlive === null) {
        keepAlive = new KeepAliveBrowser({
          browserPath: currentConfig().browserPath,
          profileDir: join(dir, 'browser-profile'),
          onLog: (line) => log(line)
        })
      }
      // 每半小时顺手验一次内核账号：票没换、但内核已失效，说明浏览器自己也拿不到新票，
      // 只能重新登录，界面要把这句话说清楚，别让它看起来像随机掉线。
      if (Date.now() - keepAliveState.lastVerifyAt > 30 * 60 * 1000) {
        keepAliveState.lastVerifyAt = Date.now()
        const check = await kernel.checkCookie(mine[0].id).catch(() => undefined)
        if (check && check.ok === false) {
          keepAliveState.lastError = `内核登录态已失效（${check.detail ?? check.error ?? '未知原因'}）；浏览器暂时也没换到新票，请点「登录 Google」重新登录`
        }
      }
      if (!keepAlive.ready) await keepAlive.start()
      const cookies = await keepAlive.readCookies()
      if (!hasRequiredCookies(cookies)) {
        keepAliveState.lastError = '保活浏览器里没有完整登录态，请重新登录 Google'
        return { pushed: false, message: keepAliveState.lastError }
      }
      const fingerprint = rotationFingerprint(cookies)
      keepAliveState.lastError = ''
      if (fingerprint.length === 0) return { pushed: false, message: '浏览器里没有 __Secure-1PSIDTS，请重新登录 Google' }
      if (fingerprint === keepAliveState.fingerprint) {
        // 内核刚报过「登录票不可用」，而浏览器这张票还没换：说明浏览器自己卡住了
        // （headless 后台被节流、DBSC 刷新停摆），只能重启浏览器实例让它重新走一遍
        // 会话流程催票——页面 reload 是不够的，实测 reload 只会刷新 SIDCC 系列。
        if (keepAliveState.forceRotate && Date.now() - keepAliveState.lastForceRotateAt > 60000) {
          keepAliveState.forceRotate = false
          keepAliveState.lastForceRotateAt = Date.now()
          log('[keepalive] 内核报登录票失效、浏览器又没换票 —— 重启保活浏览器催一次')
          await stopKeepAliveBrowser()
          return { pushed: false, message: '登录票失效且浏览器未换票，已重启保活浏览器催 Google 换票，请重发一次' }
        }
        // 票长时间不动：同样重启一次保活浏览器催轮转。
        if (Date.now() - keepAliveState.lastRotateAt > STALE_ROTATE_MS) {
          keepAliveState.lastRotateAt = Date.now()
          log(`[keepalive] 登录票已 ${Math.round(STALE_ROTATE_MS / 60000)} 分钟没有更新，重启保活浏览器催一次轮转`)
          await stopKeepAliveBrowser()
          return { pushed: false, message: '登录票长时间未更新，已重启保活浏览器催轮转' }
        }
        return { pushed: false, message: 'Google 尚未换发新登录票，内核里的 cookie 仍是最新' }
      }
      await pushCookieToKernel(cookieHeaderFrom(cookies), 'DSH 自动保活回写')
      keepAliveState.fingerprint = fingerprint
      keepAliveState.forceRotate = false
      keepAliveState.lastPushAt = Date.now()
      keepAliveState.lastRotateAt = Date.now()
      keepAliveState.pushes += 1
      log(`[keepalive] Google 换发了登录票，已回写内核（累计 ${keepAliveState.pushes} 次）`)
      return { pushed: true, message: `已把换发后的 cookie 回写内核（累计 ${keepAliveState.pushes} 次）` }
    } catch (error) {
      keepAliveState.lastError = String(error?.message ?? error)
      log(`[keepalive] 失败：${keepAliveState.lastError}`)
      // 浏览器或 CDP 出问题时丢掉实例，下一轮重建。
      await stopKeepAliveBrowser()
      return { pushed: false, message: keepAliveState.lastError }
    } finally {
      keepAliveState.busy = false
    }
  }

  /** 启动保活定时器：每 30 秒醒一次，是否真的检查由配置的间隔决定。 */
  const startKeepAliveLoop = () => {
    if (keepAliveTimer !== null) return
    keepAliveTimer = setInterval(() => { void keepAliveTick() }, 5000)
    keepAliveTimer.unref?.()
    // 首次很快跑一轮：DSH 刚起来时内核里的登录票可能已经过期（关机期间没人续期），
    // 越早回写越好。
    setTimeout(() => { void keepAliveTick(true) }, 15000).unref?.()
  }

  /**
   * 内核存活看门狗。
   *
   * 适配器是拿着内核地址直接发请求的，不在请求前拉起内核；内核一旦崩溃或被外部杀掉，
   * 请求会一直失败到下一次手动操作（点「连通性测试」等）。这里每分钟探一次健康接口，
   * 探不到就重新拉起。
   */
  const startKernelWatchdog = () => {
    if (kernelWatchdog !== null) return
    kernelWatchdog = setInterval(() => {
      void (async () => {
        if (disposed || !currentConfig().enabled) return
        if (kernel === null || starting !== null) return
        try {
          if (await kernel.health()) return
          log('[watchdog] 内核无响应，正在重新拉起')
          kernel = null
          await ensureKernel()
          log('[watchdog] 内核已重新就绪')
        } catch (error) {
          log(`[watchdog] 检查失败：${String(error?.message ?? error)}`)
        }
      })()
    }, 60000)
    kernelWatchdog.unref?.()
  }

  /** 汇总一份给设置页与诊断用的状态。 */
  const buildStatus = async () => {
    // 已下载内核的真实版本（下载时写的标记文件）；没有标记的老内核回退到内置版本。
    const installedVersion = readInstalledKernelVersion(kernelPath())
    const downloadMarker = readKernelDownloadMarker(kernelPath())
    const status = {
      enabled: currentConfig().enabled,
      provider: PROVIDER_ID,
      kernelVersion: installedVersion !== '' ? installedVersion : KERNEL_VERSION,
      kernelBundledVersion: KERNEL_VERSION,
      kernelPath: kernelPath(),
      kernelExists: existsSync(kernelPath()),
      downloadInterrupted: downloadMarker !== null,
      downloadMarker,
      port: kernelPort,
      baseUrl: kernelPort ? baseUrl() : '',
      proxyUrl: proxyUrl(),
      defaultModels: DEFAULT_MODELS,
      browserPath: detectBrowser(currentConfig().browserPath) ?? '',
      login: { ...loginState, windowOpen: browser?.loginWindowOpen === true },
      keepAlive: {
        enabled: currentConfig().keepAliveEnabled,
        intervalMinutes: currentConfig().keepAliveIntervalMinutes,
        running: keepAlive?.ready === true,
        pushes: keepAliveState.pushes,
        lastCheckAt: keepAliveState.lastCheckAt,
        lastPushAt: keepAliveState.lastPushAt,
        lastRotateAt: keepAliveState.lastRotateAt,
        lastError: keepAliveState.lastError
      },
      kernel: { running: kernel?.running === true, models: [], cookies: 0, enabled: 0 }
    }
    if (kernel !== null && kernel.running) {
      try {
        status.kernel.models = await kernel.models()
        const pool = await kernel.listCookies()
        status.kernel.cookies = pool.total ?? 0
        status.kernel.enabled = pool.enabled ?? 0
        const account = (pool.items ?? []).find((item) => typeof item.label === 'string' && item.label.startsWith('dsh-gemini-web'))
        if (account) {
          status.kernel.account = {
            id: account.id,
            label: account.label,
            status: account.status,
            health: account.health,
            hasPsidts: account.has_1psidts === true,
            lastOkAt: account.last_ok_at,
            failCount: account.fail_count
          }
        }
        // loginState 只记录本进程内是否走过一键登录流程，初值恒为「未登录」且重启不回填，
        // 内核里的真实登录态另由 Cookie 池承载。因此没有进行中的登录交互时（phase 仍为 idle），
        // 改以 Cookie 池为准，否则重启后即使登录态完全正常也会误报「未登录」。
        // 登录成功 / 失败 / 取消都会留下各自的 phase，不会被这里的覆写影响。
        if (loginState.phase === 'idle') {
          const windowOpen = browser?.loginWindowOpen === true
          if (account !== undefined && account.health === 'ok' && account.has_1psidts === true) {
            status.login = { ...loginState, phase: 'ok', message: '已登录（内核 Cookie 池）', windowOpen }
          } else if (account !== undefined) {
            status.login = {
              ...loginState,
              phase: 'error',
              message: account.has_1psidts === true
                ? `内核登录态异常（健康度 ${account.health}），请点「登录 Google」重新登录`
                : '内核登录账号缺少 __Secure-1PSIDTS，请重新登录',
              windowOpen
            }
          }
          // 池里没有本插件写入的账号时保持 loginState 原样（未登录）。
        }
      } catch (error) {
        status.kernel.error = String(error)
      }
    }
    // 设置页的模型勾选表：只列基础模型；思考变体保留在目录里供旧配置解析，
    // 但不再作为独立条目录入，思考档改在会话窗口的模型菜单里选。
    const liveIds = status.kernel.models ?? []
    status.modelOptions = MODEL_CATALOG
      .filter((model) => model.thinkingVariant !== true)
      .map((model) => ({
        id: model.id,
        name: model.name,
        input: model.input,
        selected: currentConfig().models.includes(model.id),
        live: liveIds.includes(model.id)
      }))
    return status
  }

  // ---- 内核与 provider 注册 ----
  const adapterDeps = {
    getBaseUrl: baseUrl,
    getApiKey: () => apiKey,
    getModels: () => currentConfig().models,
    // 图片请求版本由 DSH 附件服务投影；服务可能不存在，交给适配器报清晰错误。
    getAttachments: () => {
      try {
        return ctx.get('attachments')
      } catch {
        return undefined
      }
    },
    // 内核报「登录票不可用」时立即催一轮保活，把浏览器里的新票回写内核（用户重发即可）。
    onAuthFailure: () => {
      // 内核报「登录票不可用」：置位催票标记并立刻检查一轮；
      // 若浏览器手里已经是新票就回写，若还是旧票就重启浏览器催。
      keepAliveState.forceRotate = true
      void keepAliveTick(true)
    },
    log: (msg) => log(msg)
  }

  let adapterDispose = null
  const registerProvider = () => {
    if (adapterDispose !== null) return
    try {
      adapterDispose = ctx.llm.registerAdapter([PROVIDER_ID], new GeminiWebAdapter(adapterDeps))
      log(`已注册 provider 路由：${PROVIDER_ID}`)
    } catch (error) {
      warn(`provider 注册失败：${String(error)}`)
    }
  }
  const unregisterProvider = () => {
    try {
      adapterDispose?.()
    } catch {
      // 注销失败无需处理：fiber 结束时会随插件一起回收。
    }
    adapterDispose = null
  }

  /** 内核在跑但代理池为空时补上出口代理（否则带 cookie 的请求会直连 Google 而失败）。 */
  const ensureProxySeeded = async () => {
    const target = proxyUrl()
    if (target.length === 0) return
    try {
      const instance = await ensureKernel()
      const pool = await instance.listProxies()
      if ((pool.items ?? []).length > 0) return
      await instance.addProxy('dsh-detected', target)
      log(`已给内核补上出口代理：${target}`)
    } catch (error) {
      warn(`补加出口代理失败：${String(error)}`)
    }
  }

  /** 启动内核并确保它带着出口代理。 */
  const bootstrapKernel = () => {
    ensureKernel()
      .then(() => ensureProxySeeded())
      .catch((error) => warn(`内核启动失败：${String(error)}`))
  }

  // ---- 设置变更：即时生效 ----
  /**
   * 重新按条目配置的当前取值计算 config。
   *
   * 0.2.x 起 `entryConfig` 里的可编辑字段是 Loader 交来的**实时引用**，每次重新读
   * 都能拿到设置页刚提交的值；读取失败时保留上一份配置，避免把正在跑的内核配置清空。
   */
  const refreshConfig = () => {
    try {
      config = normalizeConfig(resolveConfig(entryConfig))
    } catch (error) {
      warn(`读取设置失败，沿用上一份配置：${String(error?.message ?? error)}`)
    }
    return config
  }

  /** 按当前 config 应用运行时状态（幂等：注册与启动都有 guard）。 */
  const applyConfig = () => {
    const previous = config
    refreshConfig()
    const modelsChanged = previous.models.join(',') !== config.models.join(',')
    if (config.enabled) {
      registerProvider()
      bootstrapKernel()
      startKeepAliveLoop()
      startKernelWatchdog()
      if (modelsChanged) {
        // 模型勾选变了：重注册 provider，触发 DSH 的「拓扑变更」通知，
        // 让会话窗口的模型选择器立刻按新清单刷新（不必重启 DSH）。
        unregisterProvider()
        registerProvider()
        log(`模型选择已更新：${config.models.join(', ')}`)
      }
    } else {
      unregisterProvider()
      void stopKeepAliveBrowser()
    }
  }

  /**
   * 设置域接入。
   *
   * 0.2.x 删掉了「注册命名空间 + 提交表单」的安装函数：`Config` 直接以命名导出交给
   * Loader，宿主按条目 id 自动投影成设置项。这里只声明两件事：
   * 1. 本插件自带设置页（`auto: false`），别让宿主再生成一份通用表单；
   * 2. 本条目配置变更时把新值推回运行态。
   */
  ctx.inject(['settings'], (sctx) => {
    sctx.effect(() => sctx.settings.configure({ auto: false }, ctx.fiber))
    sctx.on('settings/document-updated', (ns) => {
      if (String(ns) === NS) applyConfig()
    })
  })

  // 启动时按当前配置拉起运行态（旧版由设置服务的 setSource 回调顺带触发）。
  applyConfig()

  // ---- 设置页用的 HTTP 路由 ----
  const sendJson = (res, status, body) => {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
    res.end(JSON.stringify(body))
  }
  const readBody = (req) =>
    new Promise((resolve) => {
      const chunks = []
      req.on?.('data', (chunk) => chunks.push(chunk))
      req.on?.('end', () => {
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'))
        } catch {
          resolve({})
        }
      })
    })

  ctx.inject(['webServer'], (sub) => {
    const webServer = sub.get('webServer')
    if (!webServer) return undefined
    const disposers = []
    const reg = (route) => {
      const dispose = webServer.register(route)
      if (typeof dispose === 'function') disposers.push(dispose)
    }
    const guard = (handler) => async (req, res) => {
      try {
        await handler(req, res)
      } catch (error) {
        sendJson(res, 500, { error: String(error?.message ?? error) })
      }
    }

    reg({ kind: 'exact', path: '/plugins/gemini-web/status', handler: guard(async (_req, res) => sendJson(res, 200, await buildStatus())) })
    reg({ kind: 'exact', path: '/plugins/gemini-web/login', handler: guard(async (_req, res) => sendJson(res, 200, await startLogin())) })
    reg({ kind: 'exact', path: '/plugins/gemini-web/login/confirm', handler: guard(async (_req, res) => sendJson(res, 200, await confirmLogin())) })
    reg({ kind: 'exact', path: '/plugins/gemini-web/login/cancel', handler: guard(async (_req, res) => sendJson(res, 200, await cancelLogin())) })
    reg({
      kind: 'exact',
      path: '/plugins/gemini-web/import/system',
      handler: guard(async (req, res) => {
        const body = await readBody(req)
        sendJson(res, 200, await importFromSystemBrowser(body.killFirst === true))
      })
    })
    reg({ kind: 'exact', path: '/plugins/gemini-web/logout', handler: guard(async (_req, res) => sendJson(res, 200, await logout())) })
    reg({
      kind: 'exact',
      path: '/plugins/gemini-web/kernel/restart',
      handler: guard(async (_req, res) => {
        // 复用来的残留实例没有子进程，必须交给 Kernel.restart() 按端口反查 PID 才能真正重启。
        const instance = kernel ?? (await ensureKernel())
        await instance.restart()
        kernel = instance
        sendJson(res, 200, { ok: true, models: await instance.models() })
      })
    })
    reg({
      kind: 'exact',
      path: '/plugins/gemini-web/keepalive/now',
      handler: guard(async (_req, res) => {
        const result = await keepAliveTick(true)
        sendJson(res, 200, {
          ok: keepAliveState.lastError === '',
          message: result.message,
          pushed: result.pushed,
          keepAlive: {
            running: keepAlive?.ready === true,
            pushes: keepAliveState.pushes,
            lastPushAt: keepAliveState.lastPushAt
          }
        })
      })
    })
    reg({
      kind: 'exact',
      path: '/plugins/gemini-web/kernel/check',
      handler: guard(async (_req, res) => {
        // 只查不装：给设置页显示「有新版」用。查询失败不算错误，回退内置版本。
        const resolved = await resolveKernelVersion({ proxyUrl: proxyUrl() })
        const installed = readInstalledKernelVersion(kernelPath())
        const current = installed !== '' ? installed : KERNEL_VERSION
        sendJson(res, 200, {
          ok: true,
          current,
          installed,
          latest: resolved.version,
          source: resolved.source,
          error: resolved.error ?? '',
          updateAvailable: compareKernelVersion(resolved.version, current) > 0
        })
      })
    })
    reg({
      kind: 'exact',
      path: '/plugins/gemini-web/kernel/download-url',
      handler: guard(async (_req, res) => {
        // 手动下载兜底：设置页展示并复制地址，不自动重试下载。
        const resolved = await resolveKernelVersion({ proxyUrl: proxyUrl() })
        let sha256 = ''
        let checksumError = ''
        try {
          sha256 = await fetchKernelChecksums(resolved.version, proxyUrl())
        } catch (error) {
          // 校验和接口不可用时仍返回可手动下载的 URL；安装流程不会跳过校验。
          checksumError = String(error?.message ?? error)
        }
        sendJson(res, 200, {
          version: resolved.version,
          url: kernelDownloadUrl(resolved.version),
          sha256,
          checksumError
        })
      })
    })
    reg({
      kind: 'exact',
      path: '/plugins/gemini-web/kernel/install',
      handler: guard(async (req, res) => {
        const target = kernelPath()
        // 允许请求体指定版本（空则自动取 GitHub 最新，退化为内置回退值）。
        const body = await readBody(req).catch(() => ({}))
        const prefer = typeof body?.version === 'string' ? body.version.trim() : ''
        const resolved = await resolveKernelVersion({ proxyUrl: proxyUrl(), prefer })
        // 先取校验和再停内核：校验和拿不到时保持当前内核继续运行。
        const expectedSha256 = await fetchKernelChecksums(resolved.version, proxyUrl())
        // Windows 下正在运行的内核会锁住 exe，不先停掉实例，覆盖必然 EPERM。
        // 插件没托管实例时也可能残留着上一轮的内核进程，按端口一并清掉。
        if (kernel !== null) {
          await kernel.shutdown().catch(() => {})
          kernel = null
        } else {
          const probe = new Kernel({
            binPath: target,
            port: kernelPort,
            dbPath: join(dir, 'kernel.db'),
            adminToken,
            apiKey
          })
          await probe.killByPort().catch(() => {})
        }
        // 清掉上次失败留下的半成品；崩溃标记由 downloadKernel 重新写。
        rmSync(`${target}.part`, { force: true })
        let bytes = 0
        let sha256 = expectedSha256
        try {
          const result = await downloadKernel(target, {
            version: resolved.version,
            proxyUrl: proxyUrl(),
            expectedSha256
          })
          bytes = result.bytes
          sha256 = result.sha256
        } catch (error) {
          // 下载/替换失败也要把内核拉回来，别把用户停在「没有内核」的状态。
          void ensureKernel().catch(() => {})
          throw error
        }
        const instance = await ensureKernel()
        sendJson(res, 200, {
          ok: true,
          bytes,
          version: resolved.version,
          source: resolved.source,
          sha256,
          models: await instance.models()
        })
      })
    })
    reg({
      kind: 'exact',
      path: '/plugins/gemini-web/test',
      handler: guard(async (req, res) => {
        const body = await readBody(req)
        const instance = await ensureKernel()
        const result = await instance.test(body.prompt ?? 'Reply with one short word.')
        sendJson(res, 200, result)
      })
    })

    return () => {
      for (const dispose of disposers) {
        try {
          dispose()
        } catch {
          // 路由注销失败无需处理。
        }
      }
    }
  })

  // ---- 收尾：停内核、停保活、停浏览器 ----
  ctx.effect(() => {
    return () => {
      disposed = true
      if (keepAliveTimer !== null) {
        clearInterval(keepAliveTimer)
        keepAliveTimer = null
      }
      if (kernelWatchdog !== null) {
        clearInterval(kernelWatchdog)
        kernelWatchdog = null
      }
      void browser?.close().catch(() => {})
      browser = null
      void stopKeepAliveBrowser()
      void kernel?.stop().catch(() => {})
      kernel = null
      unregisterProvider()
      log('插件已卸载：内核与浏览器已停止')
    }
  }, 'gemini-web: cleanup')

  log(`已加载（provider=${PROVIDER_ID}，状态目录 ${dir}）`)
}

/** 供设置页展示：内置回退的内核版本（实际运行版本见 status.kernelVersion）。 */
export const kernelVersion = KERNEL_VERSION

/** 供其它模块读取的配置文件路径（调试用）。 */
export function kernelEnvPath() {
  return join(stateDir(), 'kernel.env')
}

/** 读取当前写入的 API key（调试用，不在 UI 暴露）。 */
export function readKernelEnv() {
  const path = kernelEnvPath()
  if (!existsSync(path)) return {}
  return readKeyValueFile(path)
}

/** 让外部（如 doctor 命令）可以直接读到内核二进制默认路径。 */
export function defaultKernelPath() {
  const exe = process.platform === 'win32' ? 'gemini-web2api-go.exe' : 'gemini-web2api-go'
  return join(stateDir(), 'bin', exe)
}

/** 读取一份文件的文本（给未来诊断用；保持导入面稳定）。 */
export function readTextIfExists(path) {
  return existsSync(path) ? readFileSync(path, 'utf8') : ''
}
