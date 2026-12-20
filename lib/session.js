/** 只在内核验证新登录态后，才移除本插件的上一份登录态。 */
export async function publishSession(kernel, cookie, proxyUrl, note = 'DSH 设置页免粘贴登录') {
  const pool = await kernel.listCookies()
  const old = (pool.items ?? []).filter(item => item.label?.startsWith('dsh-gemini-web '))
  const { id } = await kernel.addCookie(`dsh-gemini-web ${new Date().toISOString().slice(0, 16)}`, cookie, note)
  let check
  try {
    // 内核后台轮转只认账号绑定的代理。多出口由内核选路，不擅自指定。
    if (proxyUrl) {
      const enabled = (await kernel.listProxies()).items.filter(p => p.enabled)
      if (enabled.length === 1 && enabled[0].url === proxyUrl) {
        await kernel.admin(`/cookies/${id}`, { method: 'PATCH', body: { proxy_id: enabled[0].id } })
      }
    }
    check = await kernel.checkCookie(id)
  } catch {
    check = { ok: false, detail: '无法完成内核账号检测，请检查内核和代理' }
  }
  if (check?.ok !== true) {
    // 首次登录仍保留唯一记录，让浏览器保活有机会换票；已有账号则只撤销本次新增。
    if (old.length) await kernel.deleteCookie(id)
    const detail = check?.detail || check?.error || '未收到检测结果'
    return { ok: false, phase: 'error', message: `内核登录检测未通过：${detail}` }
  }
  for (const item of old) {
    if (item.id !== id) await kernel.deleteCookie(item.id)
  }
  return { ok: true, phase: 'ok', message: '已登录，内核检测通过' }
}
