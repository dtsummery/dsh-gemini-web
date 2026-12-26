# dsh-gemini-web

把 **Google Gemini 网页端（gemini.google.com）** 接进 DeepSeek Harness：在 DSH 设置里点一下「登录 Google」即可完成登录，插件自动把登录态写入内置反代内核，并注册原生 `gemini-web` provider。不需要手工跑程序、不需要复制粘贴 cookie。

内核版本对齐 **gemini-web2api-go v4.37.0**（离线回退值）。模型目录以 4 系列为基础：`gemini-4-hydrogen`、`gemini-4-carbon`（旧名 `gemini-4-argon`）、`gemini-4-neon`（旧名 `gemini-3.1-pro`），并保留 3.6–3.8 Flash / 3.5 Flash Lite 等旧名。**思考档不再作为独立模型勾选项**，而是在会话窗口的模型菜单里选择 Low / Medium / High；具体可用档位由内核真实模型决定。

图片输入已接入：DSH 消息里的图片会通过附件服务读取请求版本字节，转成 OpenAI `image_url` data URL 交给内核；被 DSH offload 的图片仍以 `[图片]` 占位。

## 安装

用 dsh 自带的插件命令从 GitHub 安装：

```bash
dsh plugin --profile web add github:dtsummery/dsh-gemini-web
```

- `web` 是目标 profile 名（DSH Desktop 默认 profile 就叫 `web`）。
- 这个命令会顺带把插件登记进该 profile `package.json` 的 `dsh.profile.bundles`，不需要手工改配置。
- 输出里出现 `+ dsh-gemini-web github:dtsummery/dsh-gemini-web` 即为成功，然后**重启 DSH Desktop**。

卸载用同一套命令：

```bash
dsh plugin --profile web remove dsh-gemini-web
```

环境要求：DSH **0.2.x**（`dsh --version` 可查版本；设置页走 0.2 的 `Config` / `configForms` 模型，0.1.x 上会因 `@deepseek-ai/dsh-settings` 没有 `installSettingsSection` 而整包加载失败）、已安装 dsh CLI、Node ≥ 22；`dsh plugin` 内部使用 pnpm。

## 更新插件

GitHub 依赖重复执行 `add` **不会**拉到新版本（pnpm 会报 `Already up to date`），要先卸再装：

```bash
dsh plugin --profile web remove dsh-gemini-web
dsh plugin --profile web add github:dtsummery/dsh-gemini-web
```

装完**必须重启 DSH Desktop**：host 端代码只在启动时装配，刷新页面只会更新浏览器端（界面），所以会出现「新界面 + host 还是旧逻辑」的错位。

插件的数据都放在 `~/.dsh/gemini-web/`：

| 路径 | 用途 |
| --- | --- |
| `bin/gemini-web2api-go.exe` | 反代内核，首次使用在设置页点「下载 / 更新内核」 |
| `bin/gemini-web2api-go.exe.part` | 未完成的下载临时文件，**不是可用内核** |
| `bin/gemini-web2api-go.exe.download.json` | 未完成下载的标记，成功安装后自动删除 |
| `kernel.db` | 内核数据（Cookie 池、代理池、请求记录） |
| `kernel.env` | 内核凭据与监听端口 |
| `browser-profile/` | 插件专属浏览器 profile，登录态保存在这里 |

## 使用

1. 重启 DSH Desktop。
2. 打开 **设置 → Gemini 网页端**（插件自带一页独立设置），确认「启用 Gemini 网页端 provider」已勾选。
3. 首次使用点 **下载 / 更新内核**，等页面显示「内核 运行中」。下载会先取该 release 的 `SHA256SUMS.txt`，校验通过才替换内核。
4. 点 **登录 Google**，在弹出的浏览器窗口里正常登录 Gemini，然后回到设置页点 **我已完成登录**。
5. 在 **模型** 卡片里勾选要暴露给 DSH 的**基础模型**（默认 `gemini-4-hydrogen`、`gemini-4-carbon`），点 **保存模型选择**。设置页不再单独列出 `-thinking` 变体；旧配置里的思考模型 id 仍会被适配器接受，但新配置请只用基础模型。
6. 在会话窗口的模型菜单里选择该基础模型后，菜单会出现 **推理等级**：按内核真实存在的档位选择 Low / Medium / High。Carbon 有三档，Hydrogen、Neon / 3.1 Pro 和旧 Flash 只有 Low / High。

登录成功后插件会自动开启 **cookie 保活**，设置页显示「保活 运行中」：Google 换发登录票时会自动回写内核，正常情况下不需要再手动登录；想立刻检查可点 **立即保活**。

> 保活会常驻一个**无窗口**的 headless 浏览器（用来维持 Google 的设备绑定会话轮转），看不到窗口、只占少量内存。不需要就取消「自动保活 cookie」，代价是 Google 换票后需要重新登录。

### 图片与识图

- 在 DSH 会话里直接附加图片即可，适配器会按图片原始宽高等比缩放到最多约 **400 万像素**，单图编码上限 **8 MiB**（为内核 12 MB 上限和 base64 膨胀留余量）。
- 图片字节由 DSH 附件服务的 `readImageRequest()` 读取；如果附件服务不可用或读取失败，请求会给出明确错误，而不是悄悄发一个 `[图片]` 假占位。
- 工具结果里的图片不会展开成二进制，仍以 `[图片]` 文本发给内核。
- 生图 / 音乐 / 画布 / 视频模型仍只按文本能力暴露，不属于识图输入。

## 配置项

| 字段 | 说明 |
| --- | --- |
| 启用 Gemini 网页端 provider | 关掉则不注册 provider、不起内核 |
| 模型 | 勾选要暴露给 DSH 的基础模型；思考档在会话窗口的模型菜单里选，不在这里勾 |
| 自动保活 cookie | 常驻无窗口浏览器维持登录票轮转并回写内核；关掉后 Google 一换票就会掉登录 |
| 保活检查间隔（分钟） | 多久读一次浏览器 cookie 并比对登录票，0.1–120，默认 0.25（15 秒） |
| 出口代理 | 内核访问 Google 用的代理；留空沿用 DSH 进程的 `HTTPS_PROXY` / `HTTP_PROXY` |
| 浏览器路径 | 留空自动探测 Chrome / Edge |
| 反代内核路径 | 留空用 `~/.dsh/gemini-web/bin/` |
| 内核端口 | 0 = 首次启动自动挑一个空闲端口并记住 |

## 模型与思考档

| 基础模型 | 说明 | Low | Medium | High |
| --- | --- | --- | --- | --- |
| `gemini-4-hydrogen` | 任意登录号 | `gemini-4-hydrogen` | — | `gemini-4-hydrogen-thinking` |
| `gemini-4-carbon` | 付费/Ultra，原 4 Argon | `gemini-4-carbon` | `gemini-4-argon-thinking-medium` | `gemini-4-argon-thinking` |
| `gemini-4-argon` | Carbon 旧名，同一路由 | `gemini-4-argon` | `gemini-4-argon-thinking-medium` | `gemini-4-argon-thinking` |
| `gemini-4-neon` | 付费/Ultra，深度分析 | `gemini-4-neon` | — | `gemini-4-neon-thinking` |
| `gemini-3.1-pro` | 旧名，现为 4 Neon | `gemini-3.1-pro` | — | `gemini-3.1-pro-thinking` |
| `gemini-3.8-flash` | 旧名，实为 4 Hydrogen | `gemini-3.8-flash` | — | `gemini-3.8-flash-thinking` |
| `gemini-3.7-flash` | 3.8 的别名 | `gemini-3.7-flash` | — | `gemini-3.7-flash-thinking` |
| `gemini-3.6-flash` | 登录号落到 4 Hydrogen | `gemini-3.6-flash` | — | `gemini-3.6-flash-thinking` |
| `gemini-3.5-flash-lite` | Flash Lite | `gemini-3.5-flash-lite` | — | `gemini-3.5-flash-lite-thinking` |

不要给 Hydrogen / Neon 手工填 Medium：内核没有这两个 Medium 变体。`gemini-4-argon-thinking` 是 Carbon 的 High 档别名，但上游当前实测可能只回普通档，选择前请自行验证。

## 内核下载与校验

- 安装/更新时先下载 `SHA256SUMS.txt`，解析当前平台资产的 SHA-256；拿不到校验和就**拒绝安装**，不会静默跳过。
- 下载过程流式计算 SHA-256，校验失败会删除 `.part`，并保留 `${内核路径}.download.json` 标记。
- 成功替换并写完 `.version` 后才删除下载标记。`.part` 和标记都不会被当成可用内核。
- 下载失败不会自动重试。设置页会提示「上次内核下载未完成」，并提供 **复制下载地址**：校验和可用时会同时复制 `SHA-256: ...`；若界面提示「校验和获取失败」，说明只有 URL 是可用的，必须到 release 页面自行核对校验值。
- **防覆盖保护（0.4.1）**：目标版本与已安装或运行中的内核版本相同、且请求未显式传 `force: true` 时，安装接口直接返回 `{ ok:false, skipped:true, current, version, message }`（HTTP 200），**不取校验和、不停止内核、不下载、不覆盖文件**；设置页会按普通提示显示跳过原因，不当作请求失败。这样做是因为上游 v4.37.0 正式版不包含 #183 / #176 / #182 / #158 的修复，推荐保留本机已安装的 v4.37.0 自编译修复版。
- 确需用官方 v4.37.0 覆盖修复版时，必须显式调用安装接口并传 `{"force":true}`；此时仍走完整的 SHA-256 校验、停内核、下载校验与重启流程。设置页的「下载 / 更新内核」默认不传 `force`，因此不会静默覆盖同版本内核。
- 也可以直接手动下载：

```text
https://github.com/zexadev/gemini-web2api-go/releases
```

选择对应平台的 `gemini-web2api-go_v4.37.0_windows_amd64.exe`（其他平台按资产名），核对 release 的 `SHA256SUMS.txt` 后再放到设置里的内核路径。

## 排障

| 现象 | 处理 |
| --- | --- |
| 页面显示「尚未下载反代内核」 | 点「下载 / 更新内核」（走配置的出口代理）；失败时用「复制下载地址」手动下载 |
| 设置页改了没反应 / 模型列表变回原样 | 先确认已**重启 DSH Desktop**：host 端代码只在启动时装配，只刷新页面会出现「新界面 + 旧逻辑」；确实是新版仍不生效就带 `~/.dsh/settings.yaml` 里 `gemini-web:` 段一起反馈 |
| 设置页看不到 `-thinking` 模型 | 这是 0.4.0 的预期行为：请选基础模型，再到会话窗口模型菜单里选推理等级；旧配置中的 thinking id 仍可继续加载 |
| 会话栏没有推理等级 | 确认 DSH 是 0.2.x，且当前模型是基础模型；旧 `-thinking` 模型 id 本身不提供档位菜单 |
| 图片只显示 `[图片]` 或报附件读取失败 | 确认 DSH 附件服务正常、重新附加图片；0.4.0 不再把未知字节伪装成图片发送 |
| 连通性测试失败 | 多为出口代理不可用；换代理地址或确认代理软件在运行，然后点「重启内核」 |
| 选 Pro 报错 | 未登录或登录态失效，重新走一次「登录 Google → 我已完成登录」 |
| 「登录」行显示「未登录」但实际能正常对话 | 该行在没有进行中的登录交互时改看内核 Cookie 池（**账号**行显示「登录态正常」即正常）。若账号行异常或本行仍报错，再重新走一次「登录 Google → 我已完成登录」 |
| 页面显示「保活 待命 / 保活失败」 | 看该行备注里的原因：还没登录、保活浏览器起不来、或 profile 被别的窗口占用；点「立即保活」重试 |
| 模型请求报 502 | 内核出口被 Google 拦或代理挂了；换代理后点「重启内核」 |
| 登录窗口提示「此浏览器或应用可能不安全」 | 登录窗口带了自动化参数；确认浏览器路径指向普通 Chrome/Edge，且没有别的进程占用同一个 profile 目录 |
| 点「我已完成登录」提示缺少登录态 cookie | 窗口里其实还没登录成功；在窗口里打开 gemini.google.com 确认能正常对话，再点一次 |
| 点「下载 / 更新内核」后系统蓝屏 / 异常重启 | **插件无法在应用层修复 Windows 蓝屏**，0.4.0 只做安全缓解：SHA-256 校验、未完成下载标记、手动下载兜底。请优先手动下载并复制 SHA-256；若再次蓝屏，收集 `C:\Windows\Minidump` 或 `C:\Windows\MEMORY.DMP`、蓝屏代码（如 `IRQL_NOT_LESS_OR_EQUAL`）和当时是否正在下载，提交给插件与内核项目排查。不要仅凭一次蓝屏认定已修复。 |

## 使用注意

- **没有真正的 function calling**：内核是 prompt 级实现，工具调用不如原生 provider 稳，建议作为问答 / 生图线路使用。
- **上下文硬墙约 13 万 UTF-8 字节**：超了上游会从尾部静默截断，长对话请自行压缩。
- **单 IP 风控**：同一出口突发 80–180 次请求会被 Google 拦约 2 小时；高频使用建议在内核面板（`http://127.0.0.1:<端口>/admin`）里加代理池。
- **登录态是设备绑定的**：新版 Chrome/Edge 的 Google 会话绑定设备，登录票只有浏览器能续期——插件靠常驻保活解决，所以不要关掉保活，也不要在保活运行时用别的窗口去占用它的 profile。
