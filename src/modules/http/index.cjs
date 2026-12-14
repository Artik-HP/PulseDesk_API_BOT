'use strict'
const { validateUrl } = require('../../core/network.cjs')
const { pageText } = require('../../ai/text.cjs')
const { fields } = require('../fields.cjs')

module.exports = {
  id: 'http', title: 'Доступность', icon: 'activity', command: '/web',
  description: 'HTTP-статус и время ответа. Повторный сбой или превышение заданного порога открывает инцидент.',
  fields: [
    { key: 'target', label: 'HTTPS-адрес', placeholder: 'https://example.com', required: true },
    { key: 'maxLatencyMs', label: 'Порог ответа, мс (100–10000, необязательно)', placeholder: 'Без ограничения', type: 'number' },
  ],
  fromCommand(args) {
    const [target, name, maxLatencyMs] = fields(args)
    return { target, name: name || 'Сайт', config: { maxLatencyMs } }
  },
  validate(input) {
    const config = {}
    const value = input.config?.maxLatencyMs
    if (value !== undefined && !(typeof value === 'string' && !value.trim())) {
      const maxLatencyMs = typeof value === 'number' ? value : typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value) : NaN
      if (!Number.isInteger(maxLatencyMs) || maxLatencyMs < 100 || maxLatencyMs > 10000) throw new Error('Порог ответа: целое число от 100 до 10000 мс')
      config.maxLatencyMs = maxLatencyMs
    }
    return { target: validateUrl(input.target).href, config }
  },
  async check(monitor, context) {
    const result = await context.transport.http(monitor.target, { signal: context.signal })
    const statusOk = result.status >= 200 && result.status < 400
    const maxLatencyMs = monitor.config.maxLatencyMs
    const measured = Number.isFinite(result.latencyMs) && result.latencyMs >= 0
    const timely = maxLatencyMs === undefined || measured && result.latencyMs <= maxLatencyMs
    let summary = `HTTP ${result.status}`
    if (statusOk && maxLatencyMs !== undefined) {
      summary += !measured ? ` · время ответа не измерено (порог ${maxLatencyMs} мс)`
        : timely ? ` · отклик ${result.latencyMs} мс (порог ${maxLatencyMs} мс)`
          : ` · отклик ${result.latencyMs} мс > порога ${maxLatencyMs} мс`
    }
    return { healthy: statusOk && timely, latencyMs: result.latencyMs, summary,
      meta: { status: result.status, ...(maxLatencyMs === undefined ? {} : { maxLatencyMs }) },
      evidence: { excerpt: pageText(result.text, 1500) } }
  },
}
