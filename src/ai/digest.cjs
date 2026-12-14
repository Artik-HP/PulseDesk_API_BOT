'use strict'

const dayMs = 86400000
const isoDay = value => new Date(value).toISOString().slice(0, 10)
const number = value => String(value).replace('.', ',')

function totalsFor(rows) {
  const checks = rows.reduce((sum, row) => sum + row.checks, 0)
  const ok = rows.reduce((sum, row) => sum + row.ok, 0)
  const latencyCount = rows.reduce((sum, row) => sum + row.latency_count, 0)
  return { checks, uptime: checks ? Math.round(ok / checks * 10000) / 100 : null,
    avgLatencyMs: latencyCount ? Math.round(rows.reduce((sum, row) => sum + row.latency_sum, 0) / latencyCount) : null }
}

// Daily rollups cover the whole period; raw checks are trimmed to the last 3000 per monitor.
function buildDigestData(store, { now = Date.now(), days = 7, timezone = 'Europe/Kyiv' } = {}) {
  const from = now - days * dayMs
  const format = new Intl.DateTimeFormat('ru', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', timeZone: timezone })
  const currentRows = store.dailyStats(isoDay(from), isoDay(now))
  const stats = new Map(currentRows.map(row => [row.monitor_id, row]))
  // The previous period has the same number of calendar days and ends the day before the current one starts.
  const previousRows = store.dailyStats(isoDay(from - days * dayMs), isoDay(from - dayMs))
  const monitors = store.listMonitors().map(monitor => {
    const row = stats.get(monitor.id)
    return {
      name: monitor.name, kind: monitor.kind, status: monitor.enabled ? monitor.status : 'paused', checks: row?.checks || 0,
      uptime: row?.checks ? Math.round(row.ok / row.checks * 10000) / 100 : null,
      avgLatencyMs: row?.latency_count ? Math.round(row.latency_sum / row.latency_count) : null,
      maxLatencyMs: row?.latency_count ? row.latency_max : null,
    }
  })
  const incidents = store.incidentsSince(from).map(incident => ({
    monitor: incident.monitor_name, openedAt: format.format(incident.opened_at),
    minutes: Math.max(1, Math.round(((incident.resolved_at || now) - incident.opened_at) / 60000)),
    open: !incident.resolved_at, acknowledged: Boolean(incident.acknowledged_at), summary: incident.summary,
    cause: incident.analysis?.cause || null,
    notes: store.incidentNotes ? store.incidentNotes(incident.id).map(note => ({ at: format.format(note.created_at), text: note.text })) : [],
  }))
  return {
    days, period: `${format.format(from)} — ${format.format(now)}`, monitors, incidents,
    totals: {
      checks: monitors.reduce((sum, monitor) => sum + monitor.checks, 0), incidents: incidents.length,
      open: incidents.filter(incident => incident.open).length, downtimeMinutes: incidents.reduce((sum, incident) => sum + incident.minutes, 0),
    },
    comparison: { current: totalsFor(currentRows), previous: totalsFor(previousRows) },
  }
}

// Changes smaller than these steps are measurement noise and are reported as "без изменений".
const UPTIME_STEP = 0.05
const LATENCY_STEP_MS = 10

// How big a latency change must be before the weekly report calls it «лучше» or «хуже».
// 10 ms is noise for a 2000 ms API but a real change for a 40 ms static site.
function latencyNoiseStep(previousMs) {
  // A fixed step for now; a share of previousMs with a floor would suit very fast and very slow targets better.
  return LATENCY_STEP_MS
}

function trend(previous, current, { step, higherIsBetter }) {
  if (previous === null || current === null) return null
  const delta = Math.round((current - previous) * 100) / 100
  if (Math.abs(delta) < step) return { word: 'без изменений', delta: 0 }
  return { word: (delta > 0) === higherIsBetter ? 'лучше' : 'хуже', delta: Math.abs(delta) }
}

function comparisonLines(data) {
  const { current, previous } = data.comparison
  if (!previous.checks) return [`Сравнение: за предыдущие ${data.days} дн. измерений нет.`]
  const lines = [`Сравнение с предыдущими ${data.days} дн.:`]
  const uptime = trend(previous.uptime, current.uptime, { step: UPTIME_STEP, higherIsBetter: true })
  if (uptime) lines.push(`• доступность ${number(previous.uptime)}% → ${number(current.uptime)}% — ${uptime.word}${uptime.delta ? ` на ${number(uptime.delta)} п.п.` : ''}`)
  const latency = trend(previous.avgLatencyMs, current.avgLatencyMs, { step: latencyNoiseStep(previous.avgLatencyMs), higherIsBetter: false })
  if (latency) lines.push(`• средний отклик ${previous.avgLatencyMs} → ${current.avgLatencyMs} мс — ${latency.word}${latency.delta ? ` на ${latency.delta} мс` : ''}`)
  if (lines.length === 1) lines.push('• в одном из периодов нет данных для сравнения')
  return lines
}

function icon(monitor) {
  if (monitor.status === 'paused') return '⏸'
  if (monitor.status === 'down') return '🔴'
  if (monitor.uptime === null) return '⚪'
  return monitor.uptime < 99 ? '🟡' : '🟢'
}

function formatDigest(data) {
  const lines = [`📊 PulseDesk · отчёт за ${data.days} дн.`, data.period, '']
  lines.push(data.totals.incidents ? `Инцидентов: ${data.totals.incidents} (открыто: ${data.totals.open}), простой ≈ ${data.totals.downtimeMinutes} мин.` : 'Инцидентов не было: все проверки работали штатно.')
  lines.push(`Измерений за период: ${data.totals.checks}. Время, когда программа была закрыта или компьютер спал, не измерялось.`, '')
  for (const monitor of data.monitors) {
    lines.push(`${icon(monitor)} ${monitor.name} — ${monitor.uptime === null ? 'нет измерений' : `${number(monitor.uptime)}% успешных`}${monitor.avgLatencyMs === null ? '' : ` · ${monitor.avgLatencyMs} мс`}`)
  }
  if (data.comparison) lines.push('', ...comparisonLines(data))
  if (data.incidents.length) {
    lines.push('', 'Инциденты:')
    for (const incident of data.incidents.slice(0, 8)) {
      lines.push(`• ${incident.monitor} — ${incident.openedAt}, ${incident.minutes} мин.${incident.open ? ' (открыт)' : ''}: ${incident.summary}`)
      for (const note of (incident.notes || []).slice(0, 3)) lines.push(`   ↳ заметка ${note.at}: ${note.text}`)
    }
  }
  return lines.join('\n')
}

module.exports = { buildDigestData, formatDigest, trend, comparisonLines }
