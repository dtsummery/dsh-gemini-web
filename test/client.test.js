import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { runInNewContext } from 'node:vm'

test('客户端按包名注册一次工厂，./client 只用于定位脚本', async () => {
  const root = new URL('../', import.meta.url)
  const pkg = JSON.parse(await readFile(new URL('package.json', root), 'utf8'))
  const script = await readFile(new URL(pkg.exports['./client'], root), 'utf8')
  const registrations = []
  const loader = { load: (entry) => registrations.push(entry) }
  runInNewContext(script, { window: { __ModuleLoader__: loader } })
  assert.deepEqual(registrations.map(entry => entry.id), [pkg.name])
  assert.equal(typeof registrations[0].factory, 'function')
})
