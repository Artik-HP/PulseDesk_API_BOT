'use strict'

// Export, import and file reports. Nothing here reads settings, keys or file paths, so none can leak into a file.
const FORMAT = 'pulsedesk-monitors'
const MAX_IMPORT_BYTES = 1024 * 1024
const MAX_IMPORT_ITEMS = 200

function exportMonitors(store, { now = Date.now(), version = '0.3.0' } = {}) {
  const monitors = store.listMonitors().map(monitor => ({
    kind: monitor.kind, name: monitor.name, target: monitor.target, config: monitor.config,
    intervalSeconds: monitor.interval_seconds, failureThreshold: monitor.failure_threshold, tags: monitor.tags, enabled: monitor.enabled,
  }))
  return JSON.stringify({ format: FORMAT, version: 1, app: `PulseDesk ${version}`, exportedAt: new Date(now).toISOString(), monitors }, null, 2)
}

const identity = monitor => `${monitor.kind}\n${monitor.target}\n${JSON.stringify(monitor.config)}`

// Validates every entry with the same rules as the form; nothing is written until applyImport.
function previewImport(text, { registry, store, intervalSeconds = 60, maxMonitors = 30 }) {
  if (typeof text !== 'string' || Buffer.byteLength(text) > MAX_IMPORT_BYTES) throw new Error('Файл импорта: JSON до 1 МБ')
  let document
  try { document = JSON.parse(text.replace(/^﻿/, '')) } catch { throw new Error('Файл не является корректным JSON') }
  const list = Array.isArray(document) ? document : document?.format === FORMAT && Array.isArray(document.monitors) ? document.monitors : null
  if (!list) throw new Error('Это не файл проверок PulseDesk: нет списка monitors')
  if (list.length > MAX_IMPORT_ITEMS) throw new Error(`В файле больше ${MAX_IMPORT_ITEMS} проверок`)
  const known = new Set(store.listMonitors().map(identity))
  let capacity = maxMonitors - store.listMonitors().length
  const items = list.map((entry, index) => {
    const label = { index: index + 1, name: typeof entry?.name === 'string' ? entry.name.slice(0, 70) : '—', kind: typeof entry?.kind === 'string' ? entry.kind.slice(0, 30) : '—', target: typeof entry?.target === 'string' ? entry.target.slice(0, 200) : '—' }
    try {
      const monitor = registry.create({ kind: entry?.kind, name: entry?.name, target: entry?.target, config: entry?.config || {},
        intervalSeconds: entry?.intervalSeconds, failureThreshold: entry?.failureThreshold, tags: entry?.tags }, intervalSeconds)
      if (known.has(identity(monitor))) return { ...label, state: 'duplicate', reason: 'Такая проверка уже есть' }
      if (capacity <= 0) return { ...label, state: 'error', reason: 'Превышен лимит проверок' }
      known.add(identity(monitor)); capacity--
      return { ...label, state: 'new', monitor: { ...monitor, enabled: entry?.enabled !== false } }
    } catch (error) { return { ...label, state: 'error', reason: String(error.message).slice(0, 200) } }
  })
  return { items, counts: count(items) }
}

function applyImport(preview, store, now = Date.now()) {
  const report = { added: 0, skipped: 0, errors: 0, details: [] }
  for (const item of preview.items) {
    if (item.state === 'duplicate') { report.skipped++; continue }
    if (item.state !== 'new') { report.errors++; report.details.push(`№${item.index} ${item.name}: ${item.reason}`); continue }
    try { store.addMonitor(item.monitor, now); report.added++ } catch (error) {
      if (error.code?.startsWith('ERR_SQLITE')) report.skipped++
      else { report.errors++; report.details.push(`№${item.index} ${item.name}: ${String(error.message).slice(0, 120)}`) }
    }
  }
  return report
}

function count(items) { return { new: items.filter(i => i.state === 'new').length, duplicate: items.filter(i => i.state === 'duplicate').length, error: items.filter(i => i.state === 'error').length } }

// Excel: UTF-8 BOM for Cyrillic, ";" for the ru-RU list separator, and a leading ' to stop formula injection.
function csvCell(value) {
  let text = value === null || value === undefined ? '' : String(value)
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`
  return /[";\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text
}
function csv(rows) { return `﻿${rows.map(row => row.map(csvCell).join(';')).join('\r\n')}\r\n` }
function stamp(timezone) {
  const format = new Intl.DateTimeFormat('sv-SE', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23', timeZone: timezone })
  return value => value ? format.format(value) : ''
}

function checksCsv(store, { timezone = 'Europe/Kyiv' } = {}) {
  const at = stamp(timezone)
  return csv([['Время', 'Проверка', 'Тип', 'Адрес', 'Результат', 'Отклик, мс', 'Обслуживание', 'Сводка'],
    ...store.allChecks().map(check => [at(check.checked_at), check.name, check.kind, check.target, check.healthy ? 'успех' : 'сбой', check.latency_ms ?? '', check.maintenance ? 'да' : '', check.summary])])
}

function incidentsCsv(store, { timezone = 'Europe/Kyiv', now = Date.now() } = {}) {
  const at = stamp(timezone)
  return csv([['Проверка', 'Тип', 'Открыт', 'Взят в работу', 'Восстановлен', 'Длительность, мин', 'Сводка', 'Заметки'],
    ...store.incidents(100000).map(incident => [incident.monitor_name, incident.kind, at(incident.opened_at), at(incident.acknowledged_at), at(incident.resolved_at),
      Math.max(1, Math.round(((incident.resolved_at || now) - incident.opened_at) / 60000)), incident.summary,
      store.incidentNotes(incident.id).map(note => `${at(note.created_at)} ${note.text}`).join(' | ')])])
}

const escape = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])

// A self-contained page for colleagues: no scripts, no external resources, no paths or keys.
function reportHtml(data, { text = '', version = '0.3.0', now = Date.now(), timezone = 'Europe/Kyiv' } = {}) {
  const created = new Intl.DateTimeFormat('ru', { dateStyle: 'long', timeStyle: 'short', timeZone: timezone }).format(now)
  const percent = value => value === null ? '—' : `${String(value).replace('.', ',')}%`
  const rows = data.monitors.map(m => `<tr><td>${escape(m.name)}</td><td>${escape(m.kind)}</td><td>${percent(m.uptime)}</td><td>${m.avgLatencyMs ?? '—'}</td><td>${m.maxLatencyMs ?? '—'}</td><td>${m.checks}</td></tr>`).join('')
  const incidents = data.incidents.map(i => `<li><b>${escape(i.monitor)}</b> — ${escape(i.openedAt)}, ${i.minutes} мин.${i.open ? ' (открыт)' : ''}: ${escape(i.summary)}${i.notes?.length ? `<ul>${i.notes.map(n => `<li>Заметка ${escape(n.at)}: ${escape(n.text)}</li>`).join('')}</ul>` : ''}</li>`).join('')
  return `<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"><title>PulseDesk · отчёт за ${data.days} дн.</title>
<style>body{font:14px/1.6 Segoe UI,Arial,sans-serif;color:#203c35;max-width:900px;margin:32px auto;padding:0 20px}h1{font-size:24px}table{border-collapse:collapse;width:100%}th,td{border:1px solid #d7e1d7;padding:6px 9px;text-align:left}th{background:#edf2e8}pre{white-space:pre-wrap;background:#f3f5f2;padding:14px;border-radius:6px}small{color:#6d7c73}</style></head>
<body><h1>PulseDesk · отчёт за ${data.days} дн.</h1><p>${escape(data.period)}</p>
<p>Измерений: ${data.totals.checks}. Инцидентов: ${data.totals.incidents} (открыто: ${data.totals.open}). Время, когда программа была закрыта или компьютер спал, не измерялось.</p>
<h2>Проверки</h2><table><thead><tr><th>Проверка</th><th>Тип</th><th>Доступность</th><th>Средний отклик, мс</th><th>Максимум, мс</th><th>Измерений</th></tr></thead><tbody>${rows || '<tr><td colspan="6">Проверок нет</td></tr>'}</tbody></table>
<h2>Инциденты</h2>${incidents ? `<ul>${incidents}</ul>` : '<p>Инцидентов не было.</p>'}
${text ? `<h2>Текст отчёта</h2><pre>${escape(text)}</pre>` : ''}
<p><small>Сформировано PulseDesk ${escape(version)} · ${escape(created)}</small></p></body></html>`
}

module.exports = { exportMonitors, previewImport, applyImport, checksCsv, incidentsCsv, reportHtml, csvCell, FORMAT }
