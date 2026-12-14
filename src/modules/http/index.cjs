'use strict'
const { validateUrl } = require('../../core/network.cjs')
const { pageText } = require('../../ai/text.cjs')
const { fields } = require('../fields.cjs')

// "200-299, 301" → [[200,299],[301,301]]. Canonical text keeps the monitor identity stable across edits.
function parseStatusCodes(value) {
  if (typeof value !== 'string' || value.length > 100) throw new Error('Коды ответа: например 200-299, 301 (до 100 символов)')
  const ranges = value.split(',').map(part => part.trim()).filter(Boolean).map(part => {
    const match = /^(\d{3})(?:\s*-\s*(\d{3}))?$/.exec(part)
    if (!match) throw new Error(`Коды ответа: «${part}» — нужен код или диапазон, например 200-299`)
    const from = Number(match[1]), to = Number(match[2] ?? match[1])
    if (from < 100 || to > 599 || from > to) throw new Error('Коды ответа: от 100 до 599, начало диапазона не больше конца')
    return [from, to]
  })
  if (!ranges.length || ranges.length > 10) throw new Error('Коды ответа: от 1 до 10 значений или диапазонов')
  return ranges
}
const formatCodes = ranges => ranges.map(([from, to]) => from === to ? String(from) : `${from}-${to}`).join(', ')
const blank = value => value === undefined || value === null || typeof value === 'string' && !value.trim()
const truthy = value => value === true || value === 'true' || value === 'on' || value === '1'

module.exports = {
  id: 'http', title: 'Доступность', icon: 'activity', command: '/web',
  description: 'HTTP-статус и время ответа. Повторный сбой или превышение заданного порога открывает инцидент.',
  fields: [
    { key: 'target', label: 'HTTPS-адрес', placeholder: 'https://example.com', required: true },
    { key: 'maxLatencyMs', label: 'Порог ответа, мс (100–10000, необязательно)', placeholder: 'Без ограничения', type: 'number' },
    { key: 'expectedStatus', label: 'Ожидаемые коды ответа (необязательно)', placeholder: '200-399 по умолчанию; например 200-299, 301' },
    { key: 'method', label: 'Метод запроса', type: 'select', options: [['GET', 'GET — загрузить страницу'], ['HEAD', 'HEAD — только заголовки']] },
    { key: 'followRedirects', label: 'Следовать перенаправлениям (до 5, только HTTPS)', type: 'checkbox' },
  ],
  fromCommand(args) {
    const [target, name, maxLatencyMs] = fields(args)
    return { target, name: name || 'Сайт', config: { maxLatencyMs } }
  },
  validate(input) {
    const config = {}
    const source = input.config || {}
    const value = source.maxLatencyMs
    // 0.2.0 contract: only a missing value or blank text means "no threshold"; null is rejected.
    if (value !== undefined && !(typeof value === 'string' && !value.trim())) {
      const maxLatencyMs = typeof value === 'number' ? value : typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value) : NaN
      if (!Number.isInteger(maxLatencyMs) || maxLatencyMs < 100 || maxLatencyMs > 10000) throw new Error('Порог ответа: целое число от 100 до 10000 мс')
      config.maxLatencyMs = maxLatencyMs
    }
    // Defaults are omitted so a 0.2.0 monitor and the same new monitor share one identity.
    if (!blank(source.expectedStatus)) config.expectedStatus = formatCodes(parseStatusCodes(String(source.expectedStatus)))
    if (!blank(source.method) && source.method !== 'GET') {
      if (source.method !== 'HEAD') throw new Error('Метод: GET или HEAD')
      config.method = 'HEAD'
    }
    if (truthy(source.followRedirects)) config.followRedirects = true
    return { target: validateUrl(input.target).href, config }
  },
  async check(monitor, context) {
    const { maxLatencyMs, expectedStatus, method = 'GET', followRedirects = false } = monitor.config
    const result = await context.transport.http(monitor.target, { signal: context.signal, method, followRedirects })
    const statusOk = expectedStatus ? parseStatusCodes(expectedStatus).some(([from, to]) => result.status >= from && result.status <= to) : result.status >= 200 && result.status < 400
    const measured = Number.isFinite(result.latencyMs) && result.latencyMs >= 0
    const timely = maxLatencyMs === undefined || measured && result.latencyMs <= maxLatencyMs
    let summary = `HTTP ${result.status}`
    if (result.redirects) summary += ` после ${result.redirects} перенаправл.`
    if (!statusOk && expectedStatus) summary += ` · ожидались коды ${expectedStatus}`
    if (statusOk && maxLatencyMs !== undefined) {
      summary += !measured ? ` · время ответа не измерено (порог ${maxLatencyMs} мс)`
        : timely ? ` · отклик ${result.latencyMs} мс (порог ${maxLatencyMs} мс)`
          : ` · отклик ${result.latencyMs} мс > порога ${maxLatencyMs} мс`
    }
    return { healthy: statusOk && timely, latencyMs: result.latencyMs, summary,
      meta: { status: result.status, ...(maxLatencyMs === undefined ? {} : { maxLatencyMs }), ...(method === 'HEAD' ? { method } : {}) },
      evidence: { excerpt: pageText(result.text || '', 1500) } }
  },
  parseStatusCodes,
}
