'use strict'

// PulseDesk 0.3.0: editing, tags, per-check thresholds, uptime, maintenance windows, extended HTTP,
// inverse content checks, export/import, CSV, incident notes, comparison and HTML report.
const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { mkdtempSync, rmSync } = require('node:fs')
const { tmpdir } = require('node:os')
const path = require('node:path')
const dns = require('node:dns/promises')
const https = require('node:https')
const { Store, SCHEMA_VERSION } = require('../src/core/store.cjs')
const { MonitoringService } = require('../src/core/monitoring.cjs')
const { createRegistry } = require('../src/modules/index.cjs')
const { readConfig } = require('../src/config.cjs')
const { inspectHttp } = require('../src/core/network.cjs')
const { validateWindow, isWindowActive, zonedTimeToEpoch } = require('../src/core/maintenance.cjs')
const transfer = require('../src/core/transfer.cjs')
const { buildDigestData, formatDigest, trend } = require('../src/ai/digest.cjs')
const { validateUi, uiDefaults } = require('../desktop/service.cjs')

const TZ = 'Europe/Kyiv'
const MINUTE = 60000

function fixture(t, { now = Date.parse('2026-12-14T10:00:00Z'), ...extra } = {}) {
  const store = new Store()
  t.after(() => store.close())
  const clock = { now }
  const config = { ...readConfig({}), mode: 'polling', timezone: TZ, ...extra }
  const registry = createRegistry()
  const responses = { status: 200, text: 'Оставить заявку', latencyMs: 140 }
  const calls = []
  const transport = {
    http: async (target, options) => { calls.push({ target, ...options }); return { ...responses } },
    tls: async () => ({ expiresAt: clock.now + 30 * 86400000, latencyMs: 40 }),
  }
  const service = new MonitoringService({ store, registry, transport, config, now: () => clock.now })
  return { store, service, registry, responses, calls, clock, config }
}

test('editing keeps the id and history, forbids changing the type and reports duplicates in plain words', async t => {
  const { store, service, responses } = fixture(t)
  const shop = service.add({ kind: 'http', name: 'Магазин', target: 'https://shop.example.com' })
  const api = service.add({ kind: 'http', name: 'API', target: 'https://api.example.com' })
  responses.status = 503
  await service.run(shop.id)
  assert.equal(store.getMonitor(shop.id).failures, 1)

  const edited = service.update(shop.id, { name: 'Магазин (прод)', target: 'https://shop.example.com/catalog', intervalSeconds: '300', failureThreshold: 4, tags: 'прод, магазин' })
  assert.equal(edited.id, shop.id)
  assert.equal(edited.name, 'Магазин (прод)')
  assert.equal(edited.interval_seconds, 300)
  assert.equal(edited.failure_threshold, 4)
  assert.deepEqual(edited.tags, ['прод', 'магазин'])
  assert.equal(edited.failures, 0, 'a new target starts a new failure count')
  assert.equal(store.history(shop.id).length, 1, 'history stays attached to the edited check')

  assert.throws(() => service.update(shop.id, { kind: 'content', name: 'x', target: 'https://shop.example.com', config: { text: 'a' } }), /Тип проверки менять нельзя/)
  assert.throws(() => service.update(api.id, { name: 'API', target: 'https://shop.example.com/catalog' }), /уже добавлена/)
  assert.throws(() => service.update('missing', { name: 'x', target: 'https://x.example.com' }), /не найдена/)
  // A failed edit leaves the stored check untouched.
  assert.equal(store.getMonitor(api.id).target, 'https://api.example.com/')

  const reset = service.update(shop.id, { name: 'Магазин', target: 'https://shop.example.com/catalog', intervalSeconds: '', failureThreshold: '' })
  assert.equal(reset.interval_seconds, 60, 'blank interval means the settings default')
  assert.equal(reset.failure_threshold, null, 'blank threshold follows settings')
})

test('interval, threshold and tags are validated; a per-check threshold of 1 opens an incident at once', async t => {
  const { store, service, responses, registry } = fixture(t)
  for (const [field, value, message] of [['intervalSeconds', 10, /Интервал/], ['intervalSeconds', '1.5', /Интервал/], ['failureThreshold', 11, /Неудач/], ['failureThreshold', 0, /Неудач/]]) {
    assert.throws(() => registry.create({ kind: 'http', name: 'x', target: 'https://x.example.com', [field]: value }, 60), message)
  }
  assert.throws(() => registry.create({ kind: 'http', name: 'x', target: 'https://x.example.com', tags: Array.from({ length: 9 }, (_, i) => `t${i}`) }, 60), /тег/i)
  assert.deepEqual(registry.create({ kind: 'http', name: 'x', target: 'https://x.example.com', tags: ' A ,a, b,,' }, 60).tags.length, 2)

  const strict = service.add({ kind: 'http', name: 'Строгая', target: 'https://strict.example.com', failureThreshold: 1 })
  const relaxed = service.add({ kind: 'http', name: 'Обычная', target: 'https://relaxed.example.com' })
  responses.status = 500
  await service.run(strict.id)
  await service.run(relaxed.id)
  assert.equal(store.getMonitor(strict.id).status, 'down')
  assert.notEqual(store.getMonitor(relaxed.id).status, 'down')
  assert.equal(store.incidents().length, 1)
  const view = service.overview().monitors
  assert.equal(view.find(m => m.id === strict.id).effectiveThreshold, 1)
  assert.equal(view.find(m => m.id === relaxed.id).effectiveThreshold, 2)
})

test('tags feed the filter list; bulk pause and resume change only the selected checks', t => {
  const { service } = fixture(t)
  const a = service.add({ kind: 'http', name: 'A', target: 'https://a.example.com', tags: ['прод', 'API'] })
  const b = service.add({ kind: 'http', name: 'B', target: 'https://b.example.com', tags: ['прод'] })
  const c = service.add({ kind: 'http', name: 'C', target: 'https://c.example.com' })
  assert.deepEqual(service.overview().tags, ['прод', 'API'], 'sorted by Russian collation')
  assert.deepEqual(service.bulk([a.id, b.id], 'pause'), { changed: 2 })
  const enabled = Object.fromEntries(service.overview().monitors.map(m => [m.name, m.enabled]))
  assert.deepEqual(enabled, { A: false, B: false, C: true })
  assert.deepEqual(service.bulk([a.id, 'unknown'], 'resume'), { changed: 1 })
  assert.throws(() => service.bulk([], 'pause'), /хотя бы одну/)
  assert.throws(() => service.bulk([c.id], 'delete'), /Неизвестное/)
})

test('uptime separates 24 h, 7 and 30 days, gives exact and approximate p95 and admits unmeasured time', t => {
  const { store, service, clock } = fixture(t)
  const start = clock.now - 2 * 3600000
  const monitor = store.addMonitor({ kind: 'http', name: 'Сайт', target: 'https://site.example.com', config: {}, intervalSeconds: 60 }, start)
  for (let i = 0; i < 20; i++) store.recordCheck(monitor.id, { healthy: i !== 0, latencyMs: (i + 1) * 100, summary: 'ok' }, 2, start + i * MINUTE)
  // A failure inside planned maintenance is stored but excluded from availability.
  store.recordCheck(monitor.id, { healthy: false, latencyMs: 9000, summary: 'Обслуживание · 503' }, 2, start + 21 * MINUTE, { maintenance: true })

  const { day, week, month } = store.uptime(monitor.id, clock.now)
  assert.equal(day.checks, 20)
  assert.equal(day.uptime, 95)
  assert.equal(day.avgLatencyMs, 1050)
  assert.equal(day.p95LatencyMs, 1900)
  assert.equal(day.p95Approximate, false)
  // 20 one-minute checks during a two-hour-old monitor: about a sixth of the time was measured.
  assert.equal(day.coverage, 17)
  assert.equal(week.checks, 20)
  assert.equal(week.p95Approximate, true)
  assert.ok(week.p95LatencyMs >= 1900 && week.p95LatencyMs <= 2000, 'histogram p95 is the bucket upper edge')
  assert.equal(month.uptime, 95)
  assert.ok(service.overview().monitors[0].uptime.day)
})

test('maintenance windows: validation, once and weekly across midnight, muted failures and recovery', async t => {
  const { store, service, responses, clock } = fixture(t)
  const monitor = service.add({ kind: 'http', name: 'Сайт', target: 'https://site.example.com', tags: ['ночь'] })
  const options = { timezone: TZ, now: clock.now, monitors: [monitor], tags: ['ночь'] }
  assert.throws(() => validateWindow({ scope: 'tag', ref: 'нет', kind: 'weekly', time: '02:00', durationMinutes: 30, weekdays: [1] }, options), /тега нет/)
  assert.throws(() => validateWindow({ scope: 'monitor', ref: monitor.id, kind: 'weekly', time: '25:00', durationMinutes: 30, weekdays: [1] }, options), /ЧЧ:ММ/)
  assert.throws(() => validateWindow({ scope: 'monitor', ref: monitor.id, kind: 'weekly', time: '02:00', durationMinutes: 2, weekdays: [1] }, options), /от 5 до 1440/)
  assert.throws(() => validateWindow({ scope: 'monitor', ref: monitor.id, kind: 'weekly', time: '02:00', durationMinutes: 30, weekdays: [] }, options), /день недели/)
  assert.throws(() => validateWindow({ scope: 'monitor', ref: monitor.id, kind: 'once', start: '2026-12-01T01:00', end: '2026-12-01T02:00' }, options), /уже закончилось/)
  assert.throws(() => validateWindow({ scope: 'monitor', ref: monitor.id, kind: 'once', start: '2026-12-20T02:00', end: '2026-12-20T01:00' }, options), /позже начала/)

  // Sunday 23:30 for an hour, local time: active on Monday 00:15, over by 00:31 (14 Dec 2026 is a Monday).
  const weekly = { kind: 'weekly', weekdays: [7], start_minute: 23 * 60 + 30, duration_minutes: 60 }
  assert.equal(isWindowActive(weekly, zonedTimeToEpoch('2026-12-13T23:45', TZ), TZ), true)
  assert.equal(isWindowActive(weekly, zonedTimeToEpoch('2026-12-14T00:15', TZ), TZ), true)
  assert.equal(isWindowActive(weekly, zonedTimeToEpoch('2026-12-14T00:31', TZ), TZ), false)
  assert.equal(isWindowActive(weekly, zonedTimeToEpoch('2026-12-13T23:29', TZ), TZ), false)

  clock.now = zonedTimeToEpoch('2026-12-14T12:00', TZ)
  const window = service.addMaintenance({ scope: 'tag', ref: 'ночь', kind: 'once', start: '2026-12-14T11:30', end: '2026-12-14T13:00', note: 'Обновление сервера' })
  responses.status = 503
  for (let i = 0; i < 4; i++) { await service.run(monitor.id); clock.now += MINUTE }
  assert.equal(store.incidents().length, 0, 'planned work opens no incident')
  assert.equal(store.getMonitor(monitor.id).failures, 0)
  assert.match(store.history(monitor.id).at(-1).summary, /^Обслуживание · /)
  assert.equal(store.history(monitor.id).at(-1).maintenance, 1)
  const view = service.overview()
  assert.equal(view.monitors[0].maintenance.note, 'Обновление сервера')
  assert.equal(view.maintenanceWindows[0].active, true)
  assert.equal(view.maintenanceWindows[0].target, 'тег «ночь»')

  clock.now = zonedTimeToEpoch('2026-12-14T13:05', TZ)
  await service.run(monitor.id)
  await service.run(monitor.id)
  assert.equal(store.incidents().length, 1, 'after the window failures count again')
  assert.equal(store.removeMaintenanceWindow(window.id), true)
  assert.equal(store.maintenanceWindows().length, 0)
})

test('HTTP: expected codes, HEAD and redirect options reach the transport; defaults keep 0.2.0 identities', async t => {
  const { service, registry, responses, calls, store } = fixture(t)
  assert.deepEqual(registry.create({ kind: 'http', name: 'x', target: 'https://x.example.com', config: { method: 'GET', expectedStatus: ' ', followRedirects: false } }, 60).config, {})
  assert.deepEqual(registry.create({ kind: 'http', name: 'x', target: 'https://x.example.com', config: { expectedStatus: '301 , 200-299' } }, 60).config, { expectedStatus: '301, 200-299' })
  for (const bad of ['20', '200-100', '600', 'abc', '1,2,3,4,5,6,7,8,9,10,11'.replace(/\d+/g, '200')]) {
    assert.throws(() => registry.create({ kind: 'http', name: 'x', target: 'https://x.example.com', config: { expectedStatus: bad } }, 60), /Коды ответа/)
  }
  assert.throws(() => registry.create({ kind: 'http', name: 'x', target: 'https://x.example.com', config: { method: 'POST' } }, 60), /GET или HEAD/)

  const moved = service.add({ kind: 'http', name: 'Старый адрес', target: 'https://old.example.com', config: { expectedStatus: '301', method: 'HEAD' } })
  responses.status = 301
  const ok = await service.run(moved.id)
  assert.equal(ok.monitor.status, 'up')
  assert.deepEqual({ method: calls.at(-1).method, followRedirects: calls.at(-1).followRedirects }, { method: 'HEAD', followRedirects: false })
  responses.status = 200
  await service.run(moved.id)
  assert.match(store.history(moved.id).at(-1).summary, /ожидались коды 301/)

  const follow = service.add({ kind: 'http', name: 'Через редирект', target: 'https://short.example.com', config: { followRedirects: 'on' } })
  responses.redirects = 2
  await service.run(follow.id)
  assert.equal(calls.at(-1).followRedirects, true)
  assert.match(store.history(follow.id).at(-1).summary, /после 2 перенаправл/)
})

test('redirects are re-validated hop by hop: no plain HTTP, no private address, no endless chains, only GET/HEAD', async t => {
  const originalLookup = dns.lookup
  const originalRequest = https.request
  t.after(() => { dns.lookup = originalLookup; https.request = originalRequest })
  const addresses = { 'a.example.com': '93.184.216.34', 'b.example.com': '93.184.216.35', 'inner.example.com': '10.0.0.5' }
  const routes = new Map()
  dns.lookup = async host => { if (!addresses[host]) throw Object.assign(new Error('nx'), { code: 'ENOTFOUND' }); return [{ address: addresses[host], family: 4 }] }
  https.request = (url, options, callback) => {
    const request = new EventEmitter()
    request.end = () => setImmediate(() => {
      const [status, location] = routes.get(url.href) || [200, null]
      const response = new EventEmitter()
      Object.assign(response, { statusCode: status, headers: location ? { location } : {} })
      callback(response)
      response.emit('data', Buffer.from(options.method === 'HEAD' ? '' : 'ok'))
      response.emit('end')
    })
    request.destroy = error => request.emit('error', error)
    return request
  }

  routes.set('https://a.example.com/', [301, '/start'])
  routes.set('https://a.example.com/start', [302, 'https://b.example.com/final'])
  const followed = await inspectHttp('https://a.example.com/', { followRedirects: true })
  assert.deepEqual({ status: followed.status, redirects: followed.redirects }, { status: 200, redirects: 2 })
  const notFollowed = await inspectHttp('https://a.example.com/')
  assert.deepEqual({ status: notFollowed.status, redirects: notFollowed.redirects }, { status: 301, redirects: 0 })

  routes.set('https://a.example.com/http', [301, 'http://b.example.com/'])
  await assert.rejects(inspectHttp('https://a.example.com/http', { followRedirects: true }), /Перенаправление отклонено/)
  routes.set('https://a.example.com/ip', [302, 'https://192.168.1.1/'])
  await assert.rejects(inspectHttp('https://a.example.com/ip', { followRedirects: true }), /Перенаправление отклонено: Приватные/)
  routes.set('https://a.example.com/port', [302, 'https://b.example.com:8443/'])
  await assert.rejects(inspectHttp('https://a.example.com/port', { followRedirects: true }), /Перенаправление отклонено/)
  routes.set('https://a.example.com/dns', [302, 'https://inner.example.com/'])
  await assert.rejects(inspectHttp('https://a.example.com/dns', { followRedirects: true }), /приватный или служебный IP/)
  routes.set('https://a.example.com/loop', [302, '/loop'])
  await assert.rejects(inspectHttp('https://a.example.com/loop', { followRedirects: true }), /Перенаправлений больше 5/)
  await assert.rejects(inspectHttp('https://a.example.com/', { method: 'POST' }), /только методы GET и HEAD/)
})

test('content check can require that a phrase is absent; the default mode stays implicit', async t => {
  const { service, registry, responses, store } = fixture(t)
  assert.deepEqual(registry.create({ kind: 'content', name: 'x', target: 'https://x.example.com', config: { text: 'Купить', mode: 'present' } }, 60).config, { text: 'Купить' })
  assert.throws(() => registry.create({ kind: 'content', name: 'x', target: 'https://x.example.com', config: { text: 'a', mode: 'maybe' } }, 60), /Условие/)
  const monitor = service.add({ kind: 'content', name: 'Без ошибок', target: 'https://shop.example.com', config: { text: 'Error 500', mode: 'absent' } })
  responses.text = 'Каталог товаров'
  await service.run(monitor.id)
  assert.equal(store.history(monitor.id).at(-1).summary, 'Нежелательной фразы нет')
  assert.equal(store.getMonitor(monitor.id).status, 'up')
  responses.text = 'Error 500 Internal Server Error'
  await service.run(monitor.id)
  await service.run(monitor.id)
  assert.equal(store.getMonitor(monitor.id).status, 'down')
  assert.equal(store.history(monitor.id).at(-1).summary, 'На странице появилась нежелательная фраза')
  responses.status = 502
  await service.run(monitor.id)
  assert.equal(store.history(monitor.id).at(-1).summary, 'HTTP 502: страница недоступна')
})

test('export carries no ids, history, settings or keys; import previews, skips duplicates and reports errors', t => {
  const { store, service, registry } = fixture(t)
  store.setSetting('openrouterKey', 'sk-or-v1-SECRETSECRET')
  const shop = service.add({ kind: 'http', name: 'Магазин', target: 'https://shop.example.com', tags: ['прод'], failureThreshold: 3, intervalSeconds: 120 })
  service.add({ kind: 'content', name: 'Форма', target: 'https://shop.example.com/form', config: { text: 'Оставить заявку' } })
  const text = transfer.exportMonitors(store, { now: Date.parse('2026-12-14T10:00:00Z') })
  const document = JSON.parse(text)
  assert.equal(document.format, 'pulsedesk-monitors')
  assert.equal(document.monitors.length, 2)
  assert.doesNotMatch(text, /sk-or|SECRET|"id"|checks|history|openrouter/i)
  assert.ok(!text.includes(shop.id))
  assert.deepEqual(document.monitors[0], { kind: 'http', name: 'Магазин', target: 'https://shop.example.com/', config: {}, intervalSeconds: 120, failureThreshold: 3, tags: ['прод'], enabled: true })

  const incoming = JSON.stringify({ ...document, monitors: [
    ...document.monitors,
    { kind: 'http', name: 'Новый', target: 'https://new.example.com', tags: ['импорт'], enabled: false },
    { kind: 'http', name: 'Новый-дубль', target: 'https://new.example.com' },
    { kind: 'http', name: 'Локальный', target: 'https://localhost' },
    { kind: 'ftp', name: 'Чужой тип', target: 'ftp://x' },
  ] })
  const preview = transfer.previewImport(`﻿${incoming}`, { registry, store, intervalSeconds: 60, maxMonitors: 30 })
  assert.deepEqual(preview.counts, { new: 1, duplicate: 3, error: 2 })
  assert.equal(store.listMonitors().length, 2, 'preview writes nothing')
  const report = transfer.applyImport(preview, store)
  assert.deepEqual({ added: report.added, skipped: report.skipped, errors: report.errors }, { added: 1, skipped: 3, errors: 2 })
  assert.equal(report.details.length, 2)
  const imported = store.listMonitors().find(m => m.name === 'Новый')
  assert.equal(imported.enabled, false)
  assert.deepEqual(imported.tags, ['импорт'])

  const limited = transfer.previewImport(JSON.stringify([{ kind: 'http', name: 'a', target: 'https://a1.example.com' }, { kind: 'http', name: 'b', target: 'https://b1.example.com' }]), { registry, store, maxMonitors: 4 })
  assert.deepEqual(limited.counts, { new: 1, duplicate: 0, error: 1 })
  assert.match(limited.items[1].reason, /лимит/)
  assert.throws(() => transfer.previewImport('{', { registry, store }), /корректным JSON/)
  assert.throws(() => transfer.previewImport('{"format":"other"}', { registry, store }), /не файл проверок/)
  assert.throws(() => transfer.previewImport(' '.repeat(1024 * 1024 + 1), { registry, store }), /до 1 МБ/)
})

test('CSV opens in Excel: BOM, semicolons, quoted text and neutralised formulas; incidents carry notes', async t => {
  const { store, service, responses } = fixture(t)
  assert.equal(transfer.csvCell('=HYPERLINK("x")'), `"'=HYPERLINK(""x"")"`)
  assert.equal(transfer.csvCell('+1'), "'+1")
  assert.equal(transfer.csvCell('-5'), "'-5")
  assert.equal(transfer.csvCell('a;b'), '"a;b"')
  assert.equal(transfer.csvCell(null), '')
  const monitor = service.add({ kind: 'http', name: '=Сайт; главный', target: 'https://site.example.com' })
  responses.status = 503
  await service.run(monitor.id)
  await service.run(monitor.id)
  store.addIncidentNote(store.incidents()[0].id, 'Перезапустили nginx', 'оператор', Date.parse('2026-12-14T10:05:00Z'))
  const checks = transfer.checksCsv(store, { timezone: TZ })
  assert.ok(checks.startsWith('﻿Время;Проверка;'))
  assert.equal(checks.trim().split('\r\n').length, 3)
  assert.match(checks, /"'=Сайт; главный"/)
  assert.match(checks, /;сбой;/)
  const incidents = transfer.incidentsCsv(store, { timezone: TZ })
  assert.ok(incidents.startsWith('﻿Проверка;'))
  assert.match(incidents, /Перезапустили nginx/)
})

test('incident notes are validated, cascade with the incident and appear in the digest and HTML report', async t => {
  const { store, service, responses, clock } = fixture(t)
  const monitor = service.add({ kind: 'http', name: '<b>Сайт</b>', target: 'https://site.example.com' })
  responses.status = 503
  await service.run(monitor.id)
  await service.run(monitor.id)
  const incident = store.incidents()[0]
  assert.throws(() => store.addIncidentNote(incident.id, '   '), /от 1 до 500/)
  assert.throws(() => store.addIncidentNote(incident.id, 'x'.repeat(501)), /от 1 до 500/)
  assert.throws(() => store.addIncidentNote('missing', 'текст'), /не найден/)
  store.addIncidentNote(incident.id, 'Хостер подтвердил <script>сбой</script>', 'оператор', clock.now)
  assert.equal(service.overview().incidents[0].notes.length, 1)

  const data = buildDigestData(store, { now: clock.now, days: 7, timezone: TZ })
  const text = formatDigest(data)
  assert.match(text, /заметка .*Хостер подтвердил/)
  assert.match(text, /не измерялось/)
  assert.match(text, /за предыдущие 7 дн\. измерений нет/)
  const html = transfer.reportHtml(data, { text, version: '0.3.0', now: clock.now, timezone: TZ })
  assert.doesNotMatch(html, /<script>|<b>Сайт/)
  assert.match(html, /&lt;b&gt;Сайт&lt;\/b&gt;/)
  assert.match(html, /Content-Security-Policy/)
  assert.doesNotMatch(html, /https:\/\/site\.example\.com|sk-or|[A-Z]:\\/)
})

test('the weekly report compares with the previous period and ignores noise', t => {
  const { store, clock } = fixture(t)
  const monitor = store.addMonitor({ kind: 'http', name: 'Сайт', target: 'https://site.example.com', config: {}, intervalSeconds: 60 }, clock.now - 20 * 86400000)
  const dayMs = 86400000
  for (let i = 0; i < 10; i++) store.recordCheck(monitor.id, { healthy: i > 0, latencyMs: 300, summary: 'x' }, 2, clock.now - 10 * dayMs + i * MINUTE)
  for (let i = 0; i < 10; i++) store.recordCheck(monitor.id, { healthy: true, latencyMs: 200, summary: 'x' }, 2, clock.now - 2 * dayMs + i * MINUTE)
  const text = formatDigest(buildDigestData(store, { now: clock.now, days: 7, timezone: TZ }))
  assert.match(text, /доступность 90% → 100% — лучше на 10 п\.п\./)
  assert.match(text, /средний отклик 300 → 200 мс — лучше на 100 мс/)
  assert.deepEqual(trend(99.98, 100, { step: 0.05, higherIsBetter: true }), { word: 'без изменений', delta: 0 })
  assert.deepEqual(trend(200, 260, { step: 10, higherIsBetter: false }), { word: 'хуже', delta: 60 })
  assert.equal(trend(null, 100, { step: 10, higherIsBetter: true }), null)
})

test('schema migration to v4 is idempotent and keeps data on reopen', t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'pulsedesk-v030-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'live.sqlite')
  let store = new Store(file)
  const monitor = store.addMonitor({ kind: 'http', name: 'Сайт', target: 'https://site.example.com', config: {}, intervalSeconds: 60, tags: ['прод'] })
  store.close()
  for (let i = 0; i < 2; i++) {
    store = new Store(file)
    assert.equal(store.db.prepare('SELECT MAX(version) AS v FROM migrations').get().v, SCHEMA_VERSION)
    assert.deepEqual(store.getMonitor(monitor.id).tags, ['прод'])
    store.close()
  }
  assert.equal(SCHEMA_VERSION, 4)
})

test('interface preferences are validated strictly and default to safe values', () => {
  assert.deepEqual(uiDefaults, { theme: 'system', tooltips: true, tooltipDelay: 'normal', sound: false, volume: 60, tray: false, tourDone: false })
  const valid = { ...uiDefaults, theme: 'dark', tooltipDelay: 'slow', volume: 0 }
  assert.deepEqual(validateUi(valid), valid)
  for (const patch of [{ theme: 'neon' }, { tooltipDelay: 'instant' }, { volume: 101 }, { volume: 1.5 }, { tray: 'yes' }, { sound: 1 }]) {
    assert.throws(() => validateUi({ ...uiDefaults, ...patch }))
  }
  assert.throws(() => validateUi(null))
})
