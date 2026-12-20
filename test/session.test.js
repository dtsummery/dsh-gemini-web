import assert from 'node:assert/strict'
import test from 'node:test'
import { cookieHeaderFrom, geminiCookies } from '../lib/edge-login.js'
import { KeepAliveBrowser, rotationFingerprint } from '../lib/keepalive.js'
import { publishSession } from '../lib/session.js'

const sample = (domain, name, value, path = '/') => ({ domain, name, value, path })
const mixed = [
  sample('accounts.google.com', 'OSID', 'other'),
  sample('.google.com', 'SID', 'shared'),
  sample('gemini.google.com', 'OSID', 'target'),
  sample('accounts.google.com', '__Host-GAPS', 'not-for-gemini'),
  sample('ogs.google.com', 'OTZ', 'unrelated'),
  sample('.google.com', '__Secure-1PSIDTS', 'ticket')
]

test('登录只保留 Gemini 可用的根路径 Cookie，排除登录页同名 OSID', () => {
  const result = geminiCookies(mixed)
  assert.equal(cookieHeaderFrom(result), 'SID=shared; OSID=target; __Secure-1PSIDTS=ticket')
  assert.deepEqual(geminiCookies([mixed[0]]), [])
})

test('主机专属项优先，不依赖浏览器导出顺序，不接受近似主机或路径', () => {
  const list = [
    sample('gemini.google.com', 'OSID', 'specific'),
    sample('.gemini.google.com', 'OSID', 'subdomains'),
    sample('.google.com', 'OSID', 'parent'),
    sample('google.com', 'OTZ', 'host-only'),
    sample('gemini.google.com.evil.test', 'X', 'bad'),
    sample('notgemini.google.com', 'Y', 'bad'),
    sample('.google.com', 'Z', 'bad', '/accounts'),
    sample('', 'SID', 'unknown'),
    sample('gemini.google.com', 'SID', '')
  ]
  for (const cookies of [list, [...list].reverse()]) {
    assert.equal(cookieHeaderFrom(geminiCookies(cookies)), 'OSID=specific')
  }
})

test('保活和手动登录使用相同范围，其他域的票不触发回写', async () => {
  const browser = new KeepAliveBrowser({})
  browser.client = { send: async () => ({ cookies: [sample('accounts.google.com', '__Secure-1PSIDTS', 'other'), ...mixed] }) }
  const actual = await browser.readCookies()
  assert.deepEqual(actual, geminiCookies(mixed))
  assert.equal(rotationFingerprint(actual), 'ticket')
})

function testPool(check, proxies = [{ id: 3, url: 'http://localhost:7890', enabled: true }]) {
  const events = []
  return {
    events,
    listCookies: async () => ({ items: [{ id: 1, label: 'dsh-gemini-web old' }, { id: 2, label: 'personal' }] }),
    listProxies: async () => ({ items: proxies }),
    addCookie: async () => { events.push('add'); return { id: 4 } },
    admin: async (path, { method, body }) => events.push([method, path, body.proxy_id]),
    checkCookie: async id => { events.push(`check ${id}`); return check },
    deleteCookie: async id => { events.push(`remove ${id}`) }
  }
}

test('只绑定唯一匹配的代理，检测通过再替换本插件旧记录', async () => {
  const pool = testPool({ ok: true })
  const result = await publishSession(pool, 'test', 'http://localhost:7890')
  assert.equal(result.ok, true)
  assert.deepEqual(pool.events, ['add', ['PATCH', '/cookies/4', 3], 'check 4', 'remove 1'])
})

test('重定向或检测无结果不算成功，不覆盖现有账号，也不绑定无关代理', async () => {
  for (const check of [{ ok: false, detail: 'CookieMismatch' }, undefined]) {
    const pool = testPool(check)
    const result = await publishSession(pool, 'test', 'http://localhost:7891')
    assert.equal(result.ok, false)
    assert.equal(result.phase, 'error')
    if (check) assert.match(result.message, /CookieMismatch/)
    assert.deepEqual(pool.events, ['add', 'check 4', 'remove 4'])
  }
})

test('多出口不强制绑定；首次登录失败保留唯一记录供浏览器保活重试', async () => {
  const pool = testPool({ ok: false }, [
    { id: 3, url: 'http://localhost:7890', enabled: true },
    { id: 5, url: 'http://localhost:7899', enabled: true }
  ])
  pool.listCookies = async () => ({ items: [] })
  const result = await publishSession(pool, 'test', 'http://localhost:7890')
  assert.equal(result.ok, false)
  assert.deepEqual(pool.events, ['add', 'check 4'])
})
