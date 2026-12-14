'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const { mkdtempSync, rmSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { createRegistry } = require('../src/modules/index.cjs')
const { Store } = require('../src/core/store.cjs')
const { MonitoringService } = require('../src/core/monitoring.cjs')
const { NotificationWorker } = require('../src/core/notifications.cjs')
const { createApplication } = require('../src/app.cjs')
const { readConfig } = require('../src/config.cjs')

function input(pointer = '/status', expected = '"ok"') {
  return { kind: 'json', name: 'Статус API', target: 'https://example.com/health', config: { pointer, expected } }
}

test('JSON configuration validates paths, typed scalars, URL policy and canonical identities without mutation', () => {
  const registry = createRegistry()
  for (const literal of ['"ok"', '""', '0', '-0', '0.5', '1e2', 'true', 'false', 'null', ' "да" ']) {
    const original = input('/status', literal)
    const created = registry.create(original)
    assert.equal(created.config.expected, JSON.stringify(JSON.parse(literal)))
    assert.equal(original.config.expected, literal)
  }
  for (const pointer of ['/', '/items/0/ready', '/a~1b/m~0n', '/~01', '/ состояние ', '/' + 'a'.repeat(255)]) {
    assert.equal(registry.create(input(pointer)).config.pointer, pointer)
  }
  for (const pointer of [undefined, null, 0, [], '', 'status', '#/status', '/~', '/~2', '/~00~x', '/' + 'a'.repeat(256)]) {
    assert.throws(() => registry.create(input(pointer === undefined ? null : pointer)), /Путь JSON/)
  }
  for (const expected of [undefined, null, 0, false, {}, [], '', ' ', 'ok', '{}', '[]', 'NaN', '1e400', '9007199254740992', '"' + 'a'.repeat(255) + '"']) {
    assert.throws(() => registry.create(input('/status', expected === undefined ? null : expected)), /Ожидаем/)
  }
  const absent = input(); delete absent.config
  assert.throws(() => registry.create(absent), /Путь JSON/)
  assert.throws(() => registry.create({ ...input(), target: 'https://127.0.0.1/health' }), /Приватные/)
  assert.throws(() => registry.create({ ...input(), target: 'http://example.com/health' }), /HTTPS/)
})

test('JSON probe distinguishes missing, null, false, zero, strings and malformed responses without leaking values', async () => {
  const registry = createRegistry()
  const plugin = registry.get('json')
  const cases = [
    ['/status', '"ok"', '{"status":"ok"}', true],
    ['/status', '"ok"', '{"status":"error","token":"PRIVATE_RESPONSE"}', false, /отличается/],
    ['/value', '0', '{"value":0}', true],
    ['/value', '0', '{"value":"0"}', false],
    ['/value', 'false', '{"value":false}', true],
    ['/value', 'null', '{"value":null}', true],
    ['/value', 'null', '{}', false, /отсутствует/],
    ['/value', '""', '{"value":""}', true],
    ['/value/child', 'null', '{"value":null}', false, /отсутствует/],
    ['/value/length', '2', '{"value":"ok"}', false, /отсутствует/],
    ['/items/0/ready', 'true', '{"items":[{"ready":true}]}', true],
    ['/items/01', 'true', '{"items":[false,true]}', false],
    ['/items/-', 'null', '{"items":[]}', false],
    ['/items/length', '1', '{"items":[true]}', false],
    ['/items/2', 'null', '{"items":[true]}', false],
    ['/constructor', 'null', '{}', false],
    ['/__proto__/ready', 'true', '{"__proto__":{"ready":true}}', true],
    ['/a~1b/m~0n', '0', '{"a/b":{"m~n":0}}', true],
    ['/~01', 'true', '{"~1":true}', true],
    ['/', '0', '{"":0}', true],
    ['/ состояние ', '"да"', '{" состояние ":"да"}', true],
    ['/status', '"ok"', 'not JSON: PRIVATE_RESPONSE', false, /корректным JSON/],
    ['/status', '"ok"', 'null', false, /отсутствует/],
    ['/status', '"ok"', '{"status":{}}', false],
    ['/status', '"ok"', '{"status":"ok"}', false, /HTTP 503/, 503],
    ['/status', '"ok"', '{"status":"ok"}', false, /HTTP 302/, 302],
    ['/status', '"ok"', '', false, /корректным JSON/, 204],
    ['/status', '"ok"', '{"status":"ok"}', true, undefined, 201],
  ]
  for (const [pointer, expected, text, healthy, summary, status = 200] of cases) {
    const signal = new AbortController().signal
    const result = await plugin.check(registry.create(input(pointer, expected)), { signal, transport: { http: async (target, options) => {
      assert.equal(target, 'https://example.com/health')
      assert.equal(options.signal, signal)
      return { status, text, latencyMs: 17 }
    } } })
    assert.equal(result.healthy, healthy, JSON.stringify([pointer, expected, text]))
    assert.equal(result.latencyMs, 17)
    assert.equal(result.meta.status, status)
    if (summary) assert.match(result.summary, summary)
    assert.doesNotMatch(JSON.stringify(result), /PRIVATE_RESPONSE/)
    assert.equal(result.evidence, undefined)
  }
  await assert.rejects(plugin.check(registry.create(input()), { transport: { http: async () => { throw new Error('timeout') } } }), /timeout/)
})

test('JSON command supports scalar literals and pipes or escaped quotes inside strings', () => {
  const registry = createRegistry()
  const plugin = registry.get('json')
  for (const literal of ['true', 'false', '0', 'null', '""', '"a|b"', String.raw`"a\"|b"`, String.raw`"a\\"`]) {
    const command = plugin.fromCommand(`https://example.com/health | /status | ${literal} | Проверка`)
    assert.equal(command.name, 'Проверка')
    assert.equal(registry.create({ kind: 'json', ...command }).config.expected, JSON.stringify(JSON.parse(literal)))
    assert.equal(plugin.fromCommand(`https://example.com/health | /status | ${literal}`).name, 'JSON API')
  }
  assert.throws(() => plugin.fromCommand('https://example.com/health'), /Формат/)
  assert.throws(() => registry.create({ kind: 'json', ...plugin.fromCommand('https://example.com/health | /status | ok') }), /JSON/)
})

test('JSON scheduler persists typed config and opens one incident, delivers and recovers after reopening SQLite', async t => {
  const directory = mkdtempSync(path.join(tmpdir(), 'pulsedesk-json-'))
  const file = path.join(directory, 'проверка API.sqlite')
  let store = new Store(file)
  t.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }) })
  const registry = createRegistry()
  let now = 1000
  let text = '{"status":"PRIVATE_RESPONSE"}'
  const options = { registry, transport: { http: async () => ({ status: 200, text, latencyMs: 10 }) },
    config: { mode: 'polling', maxMonitors: 10, intervalSeconds: 60, failureThreshold: 2 }, now: () => now }
  let service = new MonitoringService({ ...options, store })
  const monitor = service.add(input())
  assert.throws(() => service.add(input('/status', ' "ok" ')), /уже добавлена/)
  store.subscribe('42')
  await service.due()
  assert.equal(store.incidents().length, 0)
  now += 60000; await service.due()
  now += 60000; await service.due()
  assert.equal(store.incidents().length, 1)
  assert.equal(store.deliveries().length, 1)
  const sent = []
  await new NotificationWorker(store, { sendMessage: async (_chat, message) => sent.push(message) }).drain()
  assert.equal(sent.length, 1)
  assert.doesNotMatch(sent[0], /PRIVATE_RESPONSE/)
  service.stop(); store.close(); store = new Store(file)
  assert.deepEqual(store.getMonitor(monitor.id).config, { pointer: '/status', expected: '"ok"' })
  service = new MonitoringService({ ...options, store })
  text = '{"status":"ok"}'; now += 60000; await service.due()
  assert.ok(store.incidents()[0].resolved_at)
  assert.equal(store.getMonitor(monitor.id).status, 'up')
  await new NotificationWorker(store, { sendMessage: async (_chat, message) => sent.push(message) }).drain()
  assert.equal(sent.length, 2)
  now += 60000; await service.due()
  assert.equal(store.deliveries().length, 2)
  assert.doesNotMatch(JSON.stringify(store.history(monitor.id)), /PRIVATE_RESPONSE/)
  service.stop()
})

test('JSON module is available through HTTP metadata, authorized API and Telegram with failure and recovery', async t => {
  const config = { ...readConfig({}), mode: 'webhook', host: '127.0.0.1', port: 0, database: ':memory:',
    adminKey: 'LOCAL_TEST_KEY_'.repeat(4), allowedUsers: new Set(['42']), token: 'TEST_ONLY', origin: '', webhookSecret: 'TEST_ONLY_'.repeat(4) }
  const calls = []
  let text = '{"status":"error"}'
  const app = createApplication(config, { store: new Store(), aiClient: null,
    transport: { http: async () => ({ status: 200, text, latencyMs: 12 }) },
    telegram: { call: async () => true, sendMessage: async (_chat, message) => calls.push(message) } })
  t.after(() => app.stop())
  const address = await app.start()
  const base = `http://127.0.0.1:${address.port}`
  const headers = { 'content-type': 'application/json', 'x-api-key': config.adminKey, origin: base, 'x-pulsedesk': 'dashboard' }
  const post = (route, payload, override = {}) => fetch(base + route, { method: 'POST', headers: { ...headers, ...override }, body: JSON.stringify(payload) })
  const modules = await (await fetch(base + '/api/modules')).json()
  assert.deepEqual(modules.modules.find(item => item.id === 'json').fields.map(field => field.key), ['target', 'pointer', 'expected'])
  assert.equal((await post('/api/monitors', input(), { 'x-api-key': '' })).status, 401)
  assert.equal((await post('/api/monitors', input('/bad~2'))).status, 400)
  assert.equal(app.store.listMonitors().length, 0)
  const response = await post('/api/monitors', input())
  assert.equal(response.status, 201)
  const { monitor } = await response.json()
  assert.equal((await post('/api/monitors', input('/status', ' "ok" '))).status, 400)
  const say = (id, command, type = 'private') => app.bot.handle({ message: { chat: { id, type }, from: { id }, text: command } })
  await say(99, '/json https://example.org | /ready | true')
  await say(42, '/json https://example.org | /ready | true', 'group')
  assert.equal(app.store.listMonitors().length, 1)
  await say(42, '/json https://example.org | /ready | true | Готовность')
  assert.equal(app.store.listMonitors().length, 2)
  assert.match(calls.at(-1), /Добавлено: Готовность/)
  assert.deepEqual(app.store.listMonitors()[1].config, { pointer: '/ready', expected: 'true' })
  await say(42, '/json https://example.net | /ready | invalid')
  assert.equal(app.store.listMonitors().length, 2)
  assert.match(calls.at(-1), /Не получилось/)
  await say(42, '/help')
  assert.match(calls.at(-1), /\/json https:/)
  app.store.subscribe('42')
  for (let n = 0; n < config.failureThreshold + 1; n++) assert.equal((await post(`/api/monitors/${monitor.id}/run`, {})).status, 200)
  assert.equal(app.store.incidents().filter(i => i.monitor_id === monitor.id).length, 1)
  await app.notifications.drain()
  assert.ok(calls.some(message => /Инцидент: Статус API/.test(message)))
  text = '{"status":"ok"}'
  assert.equal((await post(`/api/monitors/${monitor.id}/run`, {})).status, 200)
  await app.notifications.drain()
  const overview = await (await fetch(base + '/api/overview', { headers: { 'x-api-key': config.adminKey } })).json()
  assert.equal(overview.monitors.find(item => item.id === monitor.id).status, 'up')
  assert.ok(calls.some(message => /Восстановлено: Статус API/.test(message)))
})
