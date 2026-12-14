'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { mkdtempSync, rmSync } = require('node:fs')
const { tmpdir } = require('node:os')
const path = require('node:path')
const { createRegistry } = require('../src/modules/index.cjs')
const { Store } = require('../src/core/store.cjs')
const { MonitoringService } = require('../src/core/monitoring.cjs')
const { NotificationWorker } = require('../src/core/notifications.cjs')
const { seedDemo, createDemoTransport } = require('../src/demo/index.cjs')

test('HTTP response threshold accepts integer milliseconds and preserves unconfigured identities', () => {
  const registry = createRegistry()
  const input = { kind: 'http', name: 'Сайт', target: 'https://example.com' }
  assert.deepEqual(registry.create(input).config, {})
  for (const value of [undefined, '', '   ']) {
    assert.deepEqual(registry.create({ ...input, config: { maxLatencyMs: value } }).config, {})
  }
  for (const value of [100, 1000, 10000, '100', ' 1000 ', '10000']) {
    const config = { maxLatencyMs: value }
    assert.deepEqual(registry.create({ ...input, config }).config, { maxLatencyMs: Number(value) })
    assert.equal(config.maxLatencyMs, value, 'validation must not mutate the input')
  }
  for (const value of [null, false, true, 0, -100, 99, 10001, 100.5, NaN, Infinity, {}, [], [1000], 'abc', '100.5', '0x3e8', '1e3']) {
    assert.throws(() => registry.create({ ...input, config: { maxLatencyMs: value } }), /Порог ответа/, String(value))
  }
})

test('HTTP latency contract covers the boundary, failed status, missing measurement and legacy checks', async () => {
  const registry = createRegistry()
  const plugin = registry.get('http')
  const make = config => registry.create({ kind: 'http', name: 'Сайт', target: 'https://example.com', config })
  const limited = make({ maxLatencyMs: 1000 })
  const cases = [
    { monitor: limited, status: 200, latencyMs: 999, healthy: true },
    { monitor: limited, status: 200, latencyMs: 1000, healthy: true },
    { monitor: limited, status: 200, latencyMs: 1001, healthy: false, summary: /1001 мс > порога 1000 мс/ },
    { monitor: limited, status: 302, latencyMs: 1001, healthy: false },
    { monitor: limited, status: 302, latencyMs: 1000, healthy: true },
    { monitor: limited, status: 503, latencyMs: 10, healthy: false, summary: /^HTTP 503$/ },
    { monitor: limited, status: 503, latencyMs: 1500, healthy: false },
    ...[undefined, null, NaN, Infinity, -1, '100'].map(latencyMs => ({ monitor: limited, status: 200, latencyMs, healthy: false, summary: /время ответа не измерено/ })),
    { monitor: make({}), status: 200, latencyMs: 9000, healthy: true, summary: /^HTTP 200$/ },
    { monitor: make({}), status: 200, latencyMs: undefined, healthy: true },
    { monitor: make({}), status: 503, latencyMs: 1, healthy: false },
  ]
  for (const item of cases) {
    const signal = new AbortController().signal
    const result = await plugin.check(item.monitor, { signal, transport: { http: async (target, options) => {
      assert.equal(target, 'https://example.com/')
      assert.equal(options.signal, signal)
      return { status: item.status, latencyMs: item.latencyMs, text: '<p>Ready</p>' }
    } } })
    assert.equal(result.healthy, item.healthy, JSON.stringify(item))
    assert.equal(result.latencyMs, item.latencyMs)
    assert.equal(result.meta.status, item.status)
    if (item.summary) assert.match(result.summary, item.summary)
    assert.equal(result.evidence.excerpt, 'Ready')
  }
})

test('scheduled slow responses open one incident, persist their threshold, and recover with one notification', async t => {
  const directory = mkdtempSync(path.join(tmpdir(), 'pulsedesk-latency-'))
  const file = path.join(directory, 'state.sqlite')
  let store = new Store(file)
  t.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }) })
  const registry = createRegistry()
  let now = 1000
  let latencyMs = 1001
  const service = new MonitoringService({ store, registry, transport: { http: async () => ({ status: 200, latencyMs, text: 'Ready' }) },
    config: { mode: 'polling', maxMonitors: 10, intervalSeconds: 60, failureThreshold: 2 }, now: () => now })
  const monitor = service.add({ kind: 'http', name: 'Быстрый сайт', target: 'https://example.com', config: { maxLatencyMs: 1000 } })
  assert.throws(() => service.add({ kind: 'http', name: 'Дубликат', target: 'https://example.com', config: { maxLatencyMs: '1000' } }), /уже добавлена/)
  store.subscribe('42')
  await service.due()
  assert.equal(store.incidents().length, 0)
  now += 60000
  await service.due()
  const incident = store.incidents()[0]
  assert.match(incident.summary, /1001 мс > порога 1000 мс/)
  assert.equal(store.getMonitor(monitor.id).status, 'down')
  now += 60000
  await service.due()
  assert.equal(store.incidents().length, 1)
  assert.equal(store.deliveries().length, 1)
  const sent = []
  const worker = new NotificationWorker(store, { sendMessage: async (_chat, text) => { sent.push(text) } })
  await worker.drain()
  assert.match(sent[0], /1001 мс > порога 1000 мс/)
  store.close()
  store = new Store(file)
  service.store = store
  worker.store = store
  assert.equal(store.getMonitor(monitor.id).config.maxLatencyMs, 1000)
  assert.equal(store.getIncident(incident.id).resolved_at, null)
  latencyMs = 1000
  now += 60000
  await service.due()
  now += 60000
  await service.due()
  await worker.drain()
  assert.equal(store.getMonitor(monitor.id).status, 'up')
  assert.ok(store.getIncident(incident.id).resolved_at)
  assert.equal(store.deliveries().length, 2)
  assert.equal(sent.length, 2)
  assert.match(sent[1], /Восстановлено/)
})

test('demo seeding preserves an existing HTTP monitor without a response threshold', async t => {
  const store = new Store()
  t.after(() => store.close())
  store.addMonitor({ id: 'demo-web-001', kind: 'http', name: 'Сохранённый сайт', target: 'https://portfolio.example/', config: {}, intervalSeconds: 15 })
  seedDemo(store)
  seedDemo(store)
  const monitor = store.getMonitor('demo-web-001')
  assert.deepEqual(monitor.config, {})
  assert.equal(monitor.name, 'Сохранённый сайт')
  assert.equal(store.listMonitors().length, 4)
  store.setSetting('demoScenario', 'slow')
  const result = await createRegistry().get('http').check(monitor, { transport: createDemoTransport(store) })
  assert.equal(result.latencyMs, 1450)
  assert.equal(result.healthy, true)
})
