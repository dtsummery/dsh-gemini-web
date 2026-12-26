/**
 * dsh-gemini-web — 浏览器侧（独立设置页）。
 *
 * 在「设置」里注册一个**独立分区**「Gemini 网页端」（插槽 `settings.section`），
 * 而不是塞在「插件」列表里。页面复用 harness 的设计令牌（`--dsw-alias-*`），
 * 分卡片展示运行状态、登录账号、操作与配置。
 *
 * 这是手写的客户端模块，使用与内置客户端 bundle 相同的加载格式
 * （window.__ModuleLoader__.load + CommonJS 工厂），不需要打包器：React 从应用
 * 的模块表里 require，样式注入一个带 data-plugin-css 标记的 <style>。
 */
window.__ModuleLoader__.load({
  id: "dsh-gemini-web",
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" })
    var react = require("react")
    var useSyncExternalStore = react.useSyncExternalStore
    var h = react.createElement

    /** 插件自有的 HTTP 路由前缀（由 host 侧注册）。 */
    var API = "/plugins/gemini-web"

    /** 注入样式用的唯一标记。 */
    var STYLE_ID = "dsh-gemini-web/settings-page.css"

    /** 页面样式：全部基于 harness 设计令牌，跟随明暗主题。 */
    var CSS = [
      ".gws{display:flex;flex-direction:column;gap:16px;color:var(--dsw-alias-label-primary);padding:2px 2px 24px}",
      ".gws-head{display:flex;align-items:flex-start;justify-content:space-between;gap:16px;flex-wrap:wrap}",
      ".gws-brand{display:flex;align-items:center;gap:12px;min-width:0}",
      ".gws-mark{width:38px;height:38px;border-radius:12px;flex:none;display:grid;place-items:center;background:var(--dsw-alias-button-info-fill);color:#fff}",
      ".gws-title{margin:0;font-size:16px;font-weight:600;line-height:22px}",
      ".gws-sub{margin:3px 0 0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary)}",
      ".gws-badge{display:inline-flex;align-items:center;gap:6px;height:26px;padding:0 10px;border-radius:999px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-2);font-size:12px;white-space:nowrap}",
      ".gws-badge[data-tone=ok]{color:var(--dsw-alias-state-success-primary)}",
      ".gws-badge[data-tone=warn]{color:var(--dsw-alias-state-warn-primary)}",
      ".gws-badge[data-tone=error]{color:var(--dsw-alias-state-error-primary)}",
      ".gws-badge[data-tone=idle]{color:var(--dsw-alias-label-tertiary)}",
      ".gws-cols{display:grid;gap:14px;grid-template-columns:repeat(auto-fit,minmax(300px,1fr))}",
      ".gws-card{display:flex;flex-direction:column;gap:12px;padding:16px;border-radius:14px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-1)}",
      ".gws-card-title{margin:0;font-size:12px;font-weight:600;color:var(--dsw-alias-label-secondary)}",
      ".gws-rows{display:flex;flex-direction:column;gap:7px;margin:0;padding:0;list-style:none}",
      ".gws-row{display:flex;align-items:center;gap:9px;font-size:13px;line-height:18px;min-width:0}",
      ".gws-dot{width:8px;height:8px;border-radius:50%;flex:none;background:var(--dsw-alias-label-tertiary)}",
      ".gws-dot[data-tone=ok]{background:var(--dsw-alias-state-success-primary)}",
      ".gws-dot[data-tone=warn]{background:var(--dsw-alias-state-warn-primary)}",
      ".gws-dot[data-tone=error]{background:var(--dsw-alias-state-error-primary)}",
      ".gws-row-key{flex:none;width:48px;color:var(--dsw-alias-label-secondary);font-size:12px}",
      ".gws-row-body{flex:1;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}",
      ".gws-row-note{color:var(--dsw-alias-label-tertiary);font-size:11px;margin-left:6px}",
      ".gws-card-head{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap}",
      ".gws-card-actions{display:flex;gap:6px}",
      ".gws-btn--sm{height:26px;padding:0 10px;font-size:12px;border-radius:8px}",
      ".gws-models{display:grid;gap:4px;grid-template-columns:repeat(auto-fit,minmax(230px,1fr));max-height:288px;overflow:auto;padding:2px;border-radius:10px;border:1px solid var(--dsw-alias-border-l3)}",
      ".gws-model{display:flex;align-items:center;gap:8px;padding:5px 8px;border-radius:8px;font-size:12px;color:var(--dsw-alias-label-primary);cursor:pointer;min-width:0}",
      ".gws-model:hover{background:var(--dsw-alias-interactive-bg-hover)}",
      ".gws-model-name{flex:1;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}",
      ".gws-model-id{flex:none;color:var(--dsw-alias-label-tertiary);font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:10px}",
      ".gws-model-flag{flex:none;font-size:10px;color:var(--dsw-alias-state-warn-primary)}",
      ".gws-chips{display:flex;flex-wrap:wrap;gap:6px}",
      ".gws-chip{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11px;padding:3px 8px;border-radius:7px;background:var(--dsw-alias-bg-layer-3);color:var(--dsw-alias-label-secondary)}",
      ".gws-actions{display:flex;flex-direction:column;gap:12px}",
      ".gws-action-row{display:flex;flex-wrap:wrap;align-items:center;gap:8px}",
      ".gws-action-tag{flex:none;width:44px;font-size:11px;color:var(--dsw-alias-label-tertiary)}",
      ".gws-btn{height:32px;padding:0 13px;border-radius:9px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);font-family:inherit;font-size:13px;line-height:1;cursor:pointer;transition:background .12s ease,border-color .12s ease}",
      ".gws-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}",
      ".gws-btn:disabled{opacity:.45;cursor:default}",
      ".gws-btn:active:not(:disabled){transform:translateY(1px)}",
      ".gws-btn[data-variant=primary]{background:var(--dsw-alias-button-info-fill);color:#fff;border-color:transparent}",
      ".gws-btn[data-variant=primary]:hover:not(:disabled){background:var(--dsw-alias-button-info-hover)}",
      ".gws-btn[data-variant=ghost]{background:transparent;border-color:transparent}",
      ".gws-btn[data-variant=danger]:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover-danger);color:var(--dsw-alias-state-error-primary);border-color:var(--dsw-alias-state-error-primary)}",
      ".gws-check{display:inline-flex;align-items:center;gap:7px;font-size:12px;color:var(--dsw-alias-label-secondary);cursor:pointer}",
      ".gws-fields{display:grid;gap:14px;grid-template-columns:repeat(auto-fit,minmax(250px,1fr))}",
      ".gws-field{display:flex;flex-direction:column;gap:6px;min-width:0}",
      ".gws-label{font-size:12px;line-height:16px;color:var(--dsw-alias-label-secondary)}",
      ".gws-input{box-sizing:border-box;width:100%;height:32px;padding:0 10px;border-radius:9px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font-family:inherit;font-size:13px}",
      ".gws-input:focus{outline:none;border-color:var(--dsw-alias-button-info-fill)}",
      ".gws-input:disabled{opacity:.55}",
      ".gws-note{display:flex;align-items:flex-start;gap:8px;margin:0;padding:10px 12px;border-radius:10px;font-size:12px;line-height:17px;background:var(--dsw-alias-bg-layer-1)}",
      ".gws-note[data-tone=ok]{color:var(--dsw-alias-state-success-primary)}",
      ".gws-note[data-tone=error]{color:var(--dsw-alias-state-error-primary)}",
      ".gws-hint{margin:0;font-size:11px;line-height:16px;color:var(--dsw-alias-label-tertiary)}",
      ".gws-sep{height:1px;background:var(--dsw-alias-border-l3);margin:0}"
    ].join("")

    function ensureStyles() {
      if (typeof document === "undefined") return
      if (document.querySelector("style[data-plugin-css=" + JSON.stringify(STYLE_ID) + "]") !== null) return
      var tag = document.createElement("style")
      tag.dataset.plugin = "dsh-gemini-web"
      tag.dataset.pluginCss = STYLE_ID
      tag.textContent = CSS
      document.head.appendChild(tag)
    }

    /** 发一个 JSON 请求；HTTP 状态非 2xx 时抛出带后端的错误信息。 */
    function call(path, method, body) {
      return fetch(API + path, {
        method: method,
        headers: body === undefined ? undefined : { "Content-Type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body)
      }).then(function (res) {
        return res.json().catch(function () {
          return {}
        }).then(function (json) {
          if (!res.ok) throw new Error(json && json.error ? json.error : "HTTP " + res.status)
          return json
        })
      })
    }

    /** 周期性拉取内核与登录状态。 */
    function useStatus(intervalMs) {
      var state = react.useState({ loading: true, data: null, error: null })
      var setState = state[1]
      var aliveRef = react.useRef(true)
      var load = react.useCallback(function () {
        return call("/status", "GET")
          .then(function (data) {
            if (aliveRef.current) setState({ loading: false, data: data, error: null })
          })
          .catch(function (error) {
            if (aliveRef.current) setState({ loading: false, data: null, error: String(error && error.message ? error.message : error) })
          })
      }, [])
      react.useEffect(function () {
        aliveRef.current = true
        load()
        var timer = setInterval(load, intervalMs)
        return function () {
          aliveRef.current = false
          clearInterval(timer)
        }
      }, [intervalMs, load])
      return { value: state[0], reload: load }
    }

    /** 内核更新检查：只查一次（含缓存），不跟随状态轮询，避免频繁打 GitHub API。 */
    function useKernelCheck(intervalMs) {
      var state = react.useState({ data: null, error: null })
      var setState = state[1]
      var aliveRef = react.useRef(true)
      var load = react.useCallback(function () {
        return call("/kernel/check", "GET")
          .then(function (data) {
            if (aliveRef.current) setState({ data: data, error: null })
          })
          .catch(function (error) {
            if (aliveRef.current) setState({ data: null, error: String(error && error.message ? error.message : error) })
          })
      }, [])
      react.useEffect(function () {
        aliveRef.current = true
        load()
        var timer = setInterval(load, intervalMs)
        return function () {
          aliveRef.current = false
          clearInterval(timer)
        }
      }, [intervalMs, load])
      return { value: state[0], reload: load }
    }

    /** 读 gemini-web 设置命名空间的快照。 */
    function useConfig(scope) {
      var snapshot = useSyncExternalStore(
        function (onChange) { return scope.subscribe(onChange) },
        function () { return scope.getSnapshot() }
      )
      var ready = snapshot.status === "ready" && snapshot.value !== undefined
      return {
        value: ready ? snapshot.value : {},
        writable: snapshot.writable === true && ready,
        ready: snapshot.status === "ready"
      }
    }

    /** 时间戳 → 本地时刻文案。 */
    function clock(ts) {
      if (!ts) return ""
      try {
        return new Date(ts).toLocaleTimeString()
      } catch (error) {
        return ""
      }
    }

    /** 紧凑状态行：状态点 + 固定宽标题 + 单行内容（备注以小字跟在同一行）。 */
    function StatusRow(props) {
      var note = props.note || ""
      return h(
        "li",
        { className: "gws-row" },
        h("span", { className: "gws-dot", "data-tone": props.tone || "idle" }),
        h("span", { className: "gws-row-key" }, props.label),
        h(
          "span",
          { className: "gws-row-body", title: note ? props.text + " · " + note : props.text },
          props.text,
          note ? h("span", { className: "gws-row-note" }, note) : null
        )
      )
    }

    /** 卡片容器。 */
    function Card(props) {
      return h("section", { className: "gws-card" }, h("h3", { className: "gws-card-title" }, props.title), props.children)
    }

    /** 配置输入项。 */
    function Field(props) {
      return h(
        "label",
        { className: "gws-field" },
        h("span", { className: "gws-label" }, props.label),
        h("input", {
          className: "gws-input",
          type: props.type || "text",
          value: props.value,
          placeholder: props.placeholder,
          disabled: props.disabled,
          min: props.min,
          max: props.max,
          step: props.step,
          onChange: props.onChange
        })
      )
    }

    /** 按钮。 */
    function Button(props) {
      return h(
        "button",
        {
          type: "button",
          className: "gws-btn",
          "data-variant": props.variant || "default",
          disabled: props.disabled,
          onClick: props.onClick
        },
        props.children
      )
    }

    /** 内核状态行取值。check 为 /kernel/check 的结果（可为空）。 */
    function kernelRow(data, check) {
      var kernel = data && data.kernel
      if (!data) return { tone: "idle", text: "读取中…" }
      // 内核更新提示由 /kernel/check 单独拉取，结果放在 check 上。
      var updateHint = check && check.updateAvailable ? " · 可更新到 " + check.latest : ""
      if (kernel && kernel.running) {
        return {
          tone: "ok",
          text: "运行中 · 端口 " + data.port + " · " + (kernel.models || []).length + " 个模型",
          note: "Cookie 池 " + (kernel.enabled || 0) + "/" + (kernel.cookies || 0) + " 个已启用 · 内核 " + data.kernelVersion + updateHint
        }
      }
      return data.kernelExists
        ? { tone: "warn", text: "未运行", note: "点「重启内核」拉起，或先「下载 / 更新内核」" + updateHint }
        : { tone: "error", text: "尚未下载反代内核", note: "点「下载 / 更新内核」（走下面的出口代理）" + updateHint }
    }

    /** 登录状态行取值。 */
    function loginRow(data) {
      var login = data && data.login
      if (!login) return { tone: "idle", text: "状态未知" }
      var tone = login.phase === "ok" ? "ok" : login.phase === "error" ? "error" : login.phase === "idle" ? "idle" : "warn"
      return {
        tone: tone,
        text: login.message,
        note: login.windowOpen ? "登录窗口已打开，完成登录后点「我已完成登录」" : ""
      }
    }

    /** 保活状态行取值。 */
    function keepAliveRow(data) {
      var ka = data && data.keepAlive
      if (!ka) return { tone: "idle", text: "状态未知" }
      if (ka.enabled === false) {
        return { tone: "warn", text: "已关闭", note: "Google 换发登录票后内核会掉登录，需要重新登录" }
      }
      var tone = ka.lastError ? "error" : ka.running ? "ok" : "warn"
      var intervalText = ka.intervalMinutes < 1
        ? Math.round(ka.intervalMinutes * 60) + " 秒"
        : ka.intervalMinutes + " 分钟"
      var text = (ka.running ? "运行中" : "待命") + " · 每 " + intervalText + "检查 · 已回写 " + (ka.pushes || 0) + " 次"
      var note = ka.lastError || (ka.lastPushAt
        ? "最近回写 " + clock(ka.lastPushAt) + " · 最近轮转 " + clock(ka.lastRotateAt)
        : "尚未回写过：Google 还没换发新登录票")
      return { tone: tone, text: text, note: note }
    }

    /** 设置页主体。 */
    function GeminiWebPage(props) {
      var scope = props.scope
      var config = useConfig(scope)
      var status = useStatus(3000)
      // 内核更新提示：10 分钟查一次即可（宿主侧还有 10 分钟缓存）。
      var kernelCheckState = useKernelCheck(600000)
      var local = react.useState({ busy: "", message: "", error: "", detail: "" })
      var busy = local[0].busy
      var message = local[0].message
      var error = local[0].error
      var detail = local[0].detail
      var setLocal = local[1]
      var killFirst = react.useState(false)
      // 模型勾选的本地草稿：null = 跟随服务端已保存的选择。
      var modelDraftState = react.useState(null)
      var modelDraft = modelDraftState[0]
      var setModelDraft = modelDraftState[1]

      /** 执行一个会改后端状态的动作，并把结果写进提示行。 */
      function run(key, fn, describe) {
        setLocal({ busy: key, message: "", error: "" })
        Promise.resolve()
          .then(fn)
          .then(function (result) {
            if (result && result.ok === false && result.skipped === true) {
              setLocal({ busy: "", message: result.message || "已跳过本次操作", error: "" })
              return status.reload()
            }
            if (result && result.ok === false) {
              setLocal({ busy: "", message: "", error: result.message || (describe ? describe(result) : "操作未成功") })
              return status.reload()
            }
            setLocal({ busy: "", message: describe ? describe(result) : "完成", error: "" })
            return status.reload()
          })
          .catch(function (err) {
            setLocal({ busy: "", message: "", error: String(err && err.message ? err.message : err) })
          })
      }

      /** 受控字段写入（checkbox 取 checked，number 转数字）。 */
      function setField(field) {
        return function (event) {
          var target = event.target
          var raw = target.type === "checkbox" ? target.checked : target.value
          var next = target.type === "number" ? Number(raw) : raw
          scope.set(field, next).catch(function (err) {
            setLocal({ busy: "", message: "", error: String(err && err.message ? err.message : err) })
          })
        }
      }

      /** 服务端已保存的模型选择。 */
      function serverSelected() {
        var options = (status.value.data && status.value.data.modelOptions) || []
        return options.filter(function (option) { return option.selected === true }).map(function (option) { return option.id })
      }

      /** 当前展示的模型选择（有草稿就用草稿）。 */
      function shownSelected() {
        return modelDraft === null ? serverSelected() : modelDraft
      }

      /** 勾选 / 取消一个模型。 */
      function toggleModel(id) {
        var current = shownSelected()
        var next = current.indexOf(id) >= 0
          ? current.filter(function (item) { return item !== id })
          : current.concat([id])
        setModelDraft(next)
      }

      /** 把模型选择写回配置（保存后会话窗口的选择器即可选这些模型）。 */
      function saveModels() {
        var list = shownSelected()
        if (list.length === 0) {
          setLocal({ busy: "", message: "", error: "至少要勾选一个模型" })
          return
        }
        run("models", function () { return scope.set("models", list) }, function () {
          setModelDraft(null)
          return "已保存模型选择（" + list.length + " 个）：到会话窗口的模型选择器里查看"
        })
      }

      /** 取手动下载地址与校验值并复制；校验和不可用时明确提示，而不是把仅 URL 当成完整材料。 */
      function copyDownloadUrl() {
        setLocal({ busy: "download-url", message: "", error: "", detail: "" })
        call("/kernel/download-url", "GET")
          .then(function (result) {
            var url = result && typeof result.url === "string" ? result.url : ""
            if (url.length === 0) throw new Error("后端没有返回下载地址")
            var sha256 = result && typeof result.sha256 === "string" ? result.sha256 : ""
            var checksumError = result && typeof result.checksumError === "string" ? result.checksumError : ""
            var copyText = url
            if (sha256.length > 0) copyText += "\nSHA-256: " + sha256
            var failureDetail = checksumError.length > 0
              ? "校验和获取失败：" + checksumError.slice(0, 240)
              : ""
            var detailLines = []
            if (sha256.length > 0) detailLines.push("SHA-256: " + sha256)
            if (failureDetail.length > 0) detailLines.push(failureDetail)
            var detailText = detailLines.join("\n")
            var copiedMessage = sha256.length > 0
              ? "下载地址和 SHA-256 已复制"
              : "下载地址已复制"
            if (checksumError.length > 0) copiedMessage += "；校验和获取失败"
            if (sha256.length === 0 && checksumError.length === 0) copiedMessage += "（未返回 SHA-256）"

            var showManual = function () {
              setLocal({
                busy: "",
                message: "无法自动复制，请手动复制以下内容",
                error: "",
                detail: copyText + (failureDetail.length > 0 ? "\n" + failureDetail : "")
              })
            }
            if (typeof navigator !== "undefined" && navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
              return navigator.clipboard.writeText(copyText).then(function () {
                setLocal({ busy: "", message: copiedMessage, error: "", detail: detailText })
              }).catch(showManual)
            }
            showManual()
          })
          .catch(function (err) {
            setLocal({ busy: "", message: "", error: String(err && err.message ? err.message : err), detail: "" })
          })
      }

      if (!config.ready) {
        return h("div", { className: "gws" }, h("p", { className: "gws-hint" }, "Gemini 网页端设置加载中…"))
      }

      var value = config.value || {}
      var data = status.value.data
      var kernelCheck = kernelCheckState.value.data
      var kernel = kernelRow(data, kernelCheck)
      var login = loginRow(data)
      var keep = keepAliveRow(data)
      var account = data && data.kernel ? data.kernel.account : undefined
      var modelOptionsList = data && Array.isArray(data.modelOptions) ? data.modelOptions : []
      var defaultModelIds = data && Array.isArray(data.defaultModels) && data.defaultModels.length > 0
        ? data.defaultModels
        : ["gemini-4-hydrogen", "gemini-4-carbon"]
      var serverModelIds = modelOptionsList.filter(function (option) { return option.selected === true }).map(function (option) { return option.id })
      var shownModelIds = modelDraft === null ? serverModelIds : modelDraft
      var modelDirty = modelDraft !== null && modelDraft.join(",") !== serverModelIds.join(",")
      var awaiting = !!(data && data.login && data.login.phase === "awaiting-confirm")
      var reading = !!(data && data.login && data.login.phase === "reading")
      var opening = !!(data && data.login && data.login.phase === "opening")
      var disabled = busy !== ""
      var downloadNote = ""
      if (data && data.downloadInterrupted) {
        var marker = data.downloadMarker || {}
        var markerStarted = marker.startedAt ? "开始于 " + clock(marker.startedAt) : ""
        if (marker.error) {
          downloadNote = (markerStarted.length > 0 ? markerStarted + " · " : "") + "失败：" + String(marker.error).slice(0, 240)
        } else {
          downloadNote = (markerStarted.length > 0 ? markerStarted + " · " : "") + "可能系统异常重启，未自动重试"
        }
      }

      return h(
        "div",
        { className: "gws" },

        h(
          "header",
          { className: "gws-head" },
          h(
            "div",
            { className: "gws-brand" },
            h(
              "span",
              { className: "gws-mark", "aria-hidden": "true" },
              h(
                "svg",
                { width: 20, height: 20, viewBox: "0 0 20 20", fill: "none" },
                h("path", { d: "M10 2.2l1.9 5.1 5.1 1.9-5.1 1.9L10 17.8 8.1 11.1 3 9.2l5.1-1.9L10 2.2z", fill: "currentColor" })
              )
            ),
            h(
              "div",
              null,
              h("h2", { className: "gws-title" }, "Gemini 网页端"),
              h("p", { className: "gws-sub" }, "把 gemini.google.com 接进 DSH：托管反代内核、免粘贴登录、自动保活 cookie")
            )
          ),
          h(
            "span",
            { className: "gws-badge", "data-tone": kernel.tone },
            h("span", { className: "gws-dot", "data-tone": kernel.tone, style: { marginTop: 0 } }),
            kernel.tone === "ok" ? "内核运行中" : kernel.text
          )
        ),

        h(
          Card,
          { title: "状态" },
          h(
            "ul",
            { className: "gws-rows" },
            h(StatusRow, { label: "内核", tone: kernel.tone, text: kernel.text, note: kernel.note }),
            data && data.downloadInterrupted
              ? h(StatusRow, {
                label: "下载",
                tone: "warn",
                text: "上次内核下载未完成（下载失败或系统异常中断）；请优先手动下载或复制下载地址",
                note: downloadNote
              })
              : null,
            h(StatusRow, { label: "登录", tone: login.tone, text: login.text, note: login.note }),
            h(StatusRow, { label: "保活", tone: keep.tone, text: keep.text, note: keep.note }),
            h(StatusRow, {
              label: "账号",
              tone: account ? (account.health === "ok" ? "ok" : "warn") : "idle",
              text: account
                ? "#" + account.id + " · " + (account.health === "ok" ? "登录态正常" : "健康度 " + account.health)
                : "未登录",
              note: account ? (account.hasPsidts ? "含 __Secure-1PSIDTS" : "缺 __Secure-1PSIDTS，需重新登录") : ""
            })
          )
        ),

        h(
          Card,
          { title: "模型" },
          h(
            "div",
            { className: "gws-card-head" },
            h("span", { className: "gws-hint" }, "已选 " + shownModelIds.length + "/" + modelOptionsList.length + " 个：保存后会话窗口的模型选择器即可选这些模型"),
            h(
              "div",
              { className: "gws-card-actions" },
              h(Button, {
                variant: "ghost",
                disabled: disabled || !config.writable || modelOptionsList.length === 0,
                onClick: function () { setModelDraft(modelOptionsList.map(function (option) { return option.id })) }
              }, "全选"),
              h(Button, {
                variant: "ghost",
                disabled: disabled || !config.writable,
                onClick: function () { setModelDraft(defaultModelIds.slice()) }
              }, "默认"),
              h(Button, {
                variant: "ghost",
                disabled: disabled || modelDraft === null,
                onClick: function () { setModelDraft(null) }
              }, "撤销")
            )
          ),
          h("p", { className: "gws-hint" }, "思考档请在会话窗口的模型菜单里选择；设置页只负责暴露基础模型。"),
          modelOptionsList.length === 0
            ? h("p", { className: "gws-hint" }, "读不到模型清单：刚更新过插件的话，请重启 DSH Desktop 让 host 端加载新版本（刷新页面只更新浏览器端）；否则先点下面的「重启内核」。")
            : h(
              "div",
              { className: "gws-models" },
              modelOptionsList.map(function (option) {
                return h(
                  "label",
                  { className: "gws-model", key: option.id },
                  h("input", {
                    type: "checkbox",
                    checked: shownModelIds.indexOf(option.id) >= 0,
                    disabled: !config.writable || disabled,
                    onChange: function () { toggleModel(option.id) }
                  }),
                  h("span", { className: "gws-model-name", title: option.name + "（" + option.id + "）" }, option.name),
                  option.live === true ? null : h("span", { className: "gws-model-flag" }, "未解锁"),
                  h("span", { className: "gws-model-id" }, option.id)
                )
              })
            ),
          h(
            "div",
            { className: "gws-action-row" },
            h(
              Button,
              { variant: "primary", disabled: disabled || !config.writable || !modelDirty, onClick: saveModels },
              busy === "models" ? "保存中…" : "保存模型选择"
            ),
            modelDirty ? h("span", { className: "gws-hint" }, "有未保存的改动") : null
          )
        ),

        h(
          Card,
          { title: "操作" },
          h(
            "div",
            { className: "gws-actions" },
            h(
              "div",
              { className: "gws-action-row" },
              h("span", { className: "gws-action-tag" }, "登录"),
              h(
                Button,
                {
                  variant: "primary",
                  disabled: disabled || reading || opening,
                  onClick: function () { run("login", function () { return call("/login", "POST", {}) }, function () { return "已打开浏览器窗口：登录完成后点「我已完成登录」" }) }
                },
                opening ? "正在打开…" : awaiting ? "重新打开登录窗口" : "登录 Google"
              ),
              h(
                Button,
                {
                  disabled: disabled || !awaiting,
                  onClick: function () { run("confirm", function () { return call("/login/confirm", "POST", {}) }, function (r) { return (r && r.message) || "已读取 cookie" }) }
                },
                busy === "confirm" ? "读取 cookie…" : "我已完成登录"
              ),
              h(
                Button,
                { variant: "ghost", disabled: disabled || !awaiting, onClick: function () { run("cancel", function () { return call("/login/cancel", "POST", {}) }, function () { return "已取消登录" }) } },
                "取消"
              ),
              h(
                Button,
                { variant: "danger", disabled: disabled, onClick: function () { run("logout", function () { return call("/logout", "POST", {}) }, function () { return "已退出登录并清空 Cookie 池" }) } },
                "退出登录"
              )
            ),
            h(
              "div",
              { className: "gws-action-row" },
              h("span", { className: "gws-action-tag" }, "导入"),
              h(
                Button,
                {
                  disabled: disabled,
                  onClick: function () {
                    run("import", function () { return call("/import/system", "POST", { killFirst: killFirst[0] === true }) }, function (r) { return (r && r.message) || "已导入系统浏览器的登录态" })
                  }
                },
                busy === "import" ? "导入中…" : "导入系统浏览器登录态"
              ),
              h(
                "label",
                { className: "gws-check" },
                h("input", { type: "checkbox", checked: killFirst[0] === true, onChange: function (event) { killFirst[1](event.target.checked) } }),
                h("span", null, "导入前先自动关闭浏览器")
              )
            ),
            h("div", { className: "gws-sep" }),
            h(
              "div",
              { className: "gws-action-row" },
              h("span", { className: "gws-action-tag" }, "保活"),
              h(
                Button,
                {
                  disabled: disabled,
                  onClick: function () { run("keepalive", function () { return call("/keepalive/now", "POST", {}) }, function (r) { return (r && r.message) || "已检查保活状态" }) }
                },
                busy === "keepalive" ? "保活中…" : "立即保活"
              ),
              h("span", { className: "gws-hint" }, "让常驻无窗口浏览器跑一轮，把 Google 换发后的登录票回写内核")
            ),
            h(
              "div",
              { className: "gws-action-row" },
              h("span", { className: "gws-action-tag" }, "内核"),
              h(
                Button,
                { disabled: disabled, onClick: function () { run("restart", function () { return call("/kernel/restart", "POST", {}) }, function (r) { return "内核已重启，模型 " + ((r && r.models) || []).length + " 个" }) } },
                busy === "restart" ? "重启中…" : "重启内核"
              ),
              h(
                Button,
                {
                  disabled: disabled,
                  onClick: function () {
                    // run() 不返回 Promise，刷新更新提示挂在 install 调用自身之后。
                    run("install", function () {
                      return call("/kernel/install", "POST", {}).then(function (r) {
                        kernelCheckState.reload()
                        return r
                      })
                    }, function (r) { return "内核已下载" + (r && r.version ? " " + r.version : "") + "（" + Math.round(((r && r.bytes) || 0) / 1048576) + " MB）" })
                  }
                },
                busy === "install"
                  ? "下载中…"
                  : kernelCheck && kernelCheck.updateAvailable
                    ? "更新内核 → " + kernelCheck.latest
                    : "下载 / 更新内核"
              ),
              h(
                Button,
                { disabled: disabled, onClick: function () { run("test", function () { return call("/test", "POST", {}) }, function (r) { return r && r.ok ? "连通性正常" : "连通性失败：" + ((r && (r.detail || r.error)) || "未知原因") }) } },
                busy === "test" ? "测试中…" : "连通性测试"
              ),
              h(
                Button,
                { variant: "ghost", disabled: disabled, onClick: copyDownloadUrl },
                busy === "download-url" ? "读取中…" : "复制下载地址"
              )
            )
          )
        ),

        h(
          Card,
          { title: "设置" },
          h(
            "div",
            { className: "gws-action-row" },
            h(
              "label",
              { className: "gws-check" },
              h("input", { type: "checkbox", checked: value.enabled !== false, disabled: !config.writable, onChange: setField("enabled") }),
              h("span", null, "启用 Gemini 网页端 provider")
            ),
            h(
              "label",
              { className: "gws-check" },
              h("input", { type: "checkbox", checked: value.keepAliveEnabled !== false, disabled: !config.writable, onChange: setField("keepAliveEnabled") }),
              h("span", null, "自动保活 cookie")
            )
          ),
          h(
            "div",
            { className: "gws-fields" },
            h(Field, {
              label: "保活检查间隔（分钟，可填 0.25 即 15 秒）",
              type: "number",
              min: 0.1,
              max: 120,
              step: "any",
              value: String(value.keepAliveIntervalMinutes === undefined ? 0.25 : value.keepAliveIntervalMinutes),
              disabled: !config.writable,
              onChange: setField("keepAliveIntervalMinutes")
            }),
            h(Field, {
              label: "出口代理",
              value: value.proxyUrl || "",
              placeholder: "http://127.0.0.1:7897",
              disabled: !config.writable,
              onChange: setField("proxyUrl")
            }),
            h(Field, {
              label: "浏览器路径",
              value: value.browserPath || "",
              placeholder: "留空自动探测 Chrome / Edge",
              disabled: !config.writable,
              onChange: setField("browserPath")
            }),
            h(Field, {
              label: "反代内核路径",
              value: value.kernelPath || "",
              placeholder: "留空用 ~/.dsh/gemini-web/bin/",
              disabled: !config.writable,
              onChange: setField("kernelPath")
            }),
            h(Field, {
              label: "内核端口（0 = 自动）",
              type: "number",
              min: 0,
              value: String(value.port === undefined ? 0 : value.port),
              disabled: !config.writable,
              onChange: setField("port")
            })
          ),
          h("p", { className: "gws-hint" }, "网页端模型没有真正的 function calling（上游是 prompt 级实现），建议作为问答 / 生图线路使用。")
        ),

        message ? h("p", { className: "gws-note", "data-tone": "ok" }, message) : null,
        detail ? h("p", { className: "gws-hint", style: { whiteSpace: "pre-wrap", wordBreak: "break-all" } }, detail) : null,
        error ? h("p", { className: "gws-note", "data-tone": "error" }, error) : null,
        data && data.baseUrl ? h("p", { className: "gws-hint" }, "Base URL：" + data.baseUrl) : null
      )
    }

    /**
     * 浏览器插件入口：在「设置」里注册一个独立分区。
     * @param ctx - 客户端 cordis 上下文。
     */
    /**
     * 把设置域的表单控制器包成页面用的 scope。
     *
     * 0.2.x 起浏览器侧通过 `ctx.configForms.get(条目 id)` 读写插件配置，它本身就提供
     * `{ getSnapshot, subscribe, set }`，语义与旧版 `settingsScope` 一致；这里只做两件事：
     * 1. 把快照裁成页面用得到的 `{ status, value, writable }`；
     * 2. **缓存包装对象** —— `useSyncExternalStore` 要求数据没变时 getSnapshot 返回同一个
     *    引用，每次新建对象会被判定为"一直在变"，导致无限重渲染。
     * @param form - `ctx.configForms.get(id)` 返回的表单控制器。
     */
    function makeScope(form) {
      var EMPTY = {}
      var cached = null
      var cachedValue = null
      var cachedWritable = false
      return {
        subscribe: function (onChange) { return form.subscribe(onChange) },
        getSnapshot: function () {
          var snapshot = form.getSnapshot()
          var value = snapshot && snapshot.value && typeof snapshot.value === "object" ? snapshot.value : EMPTY
          var writable = !!(snapshot && snapshot.writable === true)
          if (cached !== null && value === cachedValue && writable === cachedWritable) return cached
          cachedValue = value
          cachedWritable = writable
          cached = {
            status: snapshot ? snapshot.status : "loading",
            value: value,
            writable: writable
          }
          return cached
        },
        set: function (field, next) { return form.set(field, next) }
      }
    }

    function apply(ctx) {
      ensureStyles()
      var scope = makeScope(ctx.configForms.get("gemini-web"))
      ctx.slots.inject("settings.section", function () {
        return ctx.slots.register(
          {
            name: "settings.section",
            id: "gemini-web",
            order: 25,
            label: function () { return "Gemini 网页端" }
          },
          function GeminiWebSection() {
            return h(GeminiWebPage, { scope: scope })
          }
        )
      })
    }

    exports.name = "gemini-web-ui"
    exports.apply = apply
    // 这里必须写 cordis 服务名（不是包名），否则插件会一直 pending 并卡住 web 启动。
    // configForms 是设置域基础层提供的配置读写服务，0.2.x 起取代了 settingsScope。
    exports.inject = ["slots", "configForms"]
    return module.exports
  }
})
