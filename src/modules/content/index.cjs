'use strict'
const { validateUrl } = require('../../core/network.cjs')
const { pageText } = require('../../ai/text.cjs')
const { fields } = require('../fields.cjs')

module.exports = {
  id: 'content', title: 'Контроль контента', icon: 'scan', command: '/watch',
  description: 'Проверяет, что нужная фраза осталась на странице (форма, кнопка, важный текст) или что нежелательной фразы на ней нет («Error 500», «Техническое обслуживание»).',
  fields: [
    { key: 'target', label: 'HTTPS-адрес', placeholder: 'https://example.com', required: true },
    { key: 'text', label: 'Контрольная фраза', placeholder: 'Оставить заявку', required: true },
    { key: 'mode', label: 'Условие', type: 'select', options: [['present', 'Фраза ДОЛЖНА быть на странице'], ['absent', 'Фраза НЕ должна присутствовать']] },
  ],
  fromCommand(args) { const [target, text, name] = fields(args); return { target, name: name || 'Контент страницы', config: { text } } },
  validate(input) {
    const text = input.config?.text
    const mode = input.config?.mode || 'present'
    if (typeof text !== 'string' || !text.trim() || text.length > 160) throw new Error('Контрольная фраза: от 1 до 160 символов')
    if (!['present', 'absent'].includes(mode)) throw new Error('Условие: фраза должна быть или не должна присутствовать')
    // "present" is the 0.2.0 behaviour and stays implicit, keeping existing identities unchanged.
    return { target: validateUrl(input.target).href, config: { text: text.trim(), ...(mode === 'absent' ? { mode } : {}) } }
  },
  async check(monitor, context) {
    const result = await context.transport.http(monitor.target, { signal: context.signal })
    const available = result.status >= 200 && result.status < 300
    const found = result.text.includes(monitor.config.text)
    const absent = monitor.config.mode === 'absent'
    const healthy = available && (absent ? !found : found)
    const summary = !available ? `HTTP ${result.status}: страница недоступна`
      : absent ? (found ? 'На странице появилась нежелательная фраза' : 'Нежелательной фразы нет')
        : (found ? 'Контрольная фраза на месте' : 'Контрольная фраза пропала')
    return { healthy, latencyMs: result.latencyMs, summary, meta: { status: result.status }, evidence: { excerpt: pageText(result.text, 1500) } }
  },
}
