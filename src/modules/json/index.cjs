'use strict'

const { validateUrl } = require('../../core/network.cjs')

function pointerTokens(pointer) {
  if (typeof pointer !== 'string' || !pointer.startsWith('/') || pointer.length > 256 || /~(?:[^01]|$)/.test(pointer)) {
    throw new Error('Путь JSON: от 1 до 256 символов, начиная с /; экранирование ~0 и ~1')
  }
  return pointer.slice(1).split('/').map(token => token.replace(/~1/g, '/').replace(/~0/g, '~'))
}

function expectedValue(expected) {
  if (typeof expected !== 'string' || !expected.trim() || expected.length > 256) throw new Error('Ожидаемое значение: JSON-строка в кавычках, число, true, false или null (до 256 символов)')
  let value
  try { value = JSON.parse(expected) } catch { throw new Error('Ожидаемое значение должно быть корректным JSON: например "ok", 0, true или null') }
  if (value !== null && !['string', 'number', 'boolean'].includes(typeof value)) throw new Error('Ожидаемое значение должно быть скалярным: строка, число, boolean или null')
  if (typeof value === 'number' && (!Number.isFinite(value) || Number.isInteger(value) && !Number.isSafeInteger(value))) throw new Error('Ожидаемое число должно быть конечным и без потери точности целого')
  return value
}

function selectValue(document, tokens) {
  let value = document
  for (const token of tokens) {
    if (value === null || typeof value !== 'object' || !Object.hasOwn(value, token)) return { found: false }
    if (Array.isArray(value) && !/^(0|[1-9]\d*)$/.test(token)) return { found: false }
    value = value[token]
  }
  return { found: true, value }
}

module.exports = {
  id: 'json', title: 'Значение JSON', icon: 'scan', command: '/json',
  description: 'Проверяет значение поля HTTPS API: HTTP 2xx и точное совпадение строки, числа, true, false или null.',
  fields: [
    { key: 'target', label: 'HTTPS-адрес API', placeholder: 'https://example.com/health', required: true },
    { key: 'pointer', label: 'Путь JSON (через /, массивы с 0)', placeholder: '/status', required: true },
    { key: 'expected', label: 'Ожидаемое значение в JSON', placeholder: '"ok" или true или 0', required: true },
  ],
  fromCommand(args) {
    // Keep | inside quoted JSON strings; only URL, path and final name delimit the value.
    const first = args.indexOf('|')
    const second = args.indexOf('|', first + 1)
    if (first < 0 || second < 0) throw new Error('Формат: /json HTTPS-адрес | /путь | JSON-значение | Название (необязательно)')
    const target = args.slice(0, first).trim()
    const pointer = args.slice(first + 1, second).trim()
    const tail = args.slice(second + 1).trim()
    let quoted = false
    let escaped = false
    let separator = -1
    for (let i = 0; i < tail.length; i++) {
      const char = tail[i]
      if (escaped) { escaped = false; continue }
      if (quoted && char === '\\') { escaped = true; continue }
      if (char === '"') quoted = !quoted
      if (!quoted && char === '|') { separator = i; break }
    }
    const expected = (separator < 0 ? tail : tail.slice(0, separator)).trim()
    const name = separator < 0 ? '' : tail.slice(separator + 1).trim()
    return { target, name: name || 'JSON API', config: { pointer, expected } }
  },
  validate(input) {
    const { pointer, expected } = input.config || {}
    pointerTokens(pointer)
    return { target: validateUrl(input.target).href, config: { pointer, expected: JSON.stringify(expectedValue(expected)) } }
  },
  async check(monitor, context) {
    const result = await context.transport.http(monitor.target, { signal: context.signal })
    const base = { healthy: false, latencyMs: result.latencyMs, meta: { status: result.status } }
    if (result.status < 200 || result.status >= 300) return { ...base, summary: `JSON: HTTP ${result.status}, требуется 2xx` }
    let document
    try { document = JSON.parse(result.text) } catch { return { ...base, summary: 'JSON: ответ не является корректным JSON' } }
    const selected = selectValue(document, pointerTokens(monitor.config.pointer))
    if (!selected.found) return { ...base, summary: 'JSON: поле по заданному пути отсутствует' }
    const healthy = selected.value === expectedValue(monitor.config.expected)
    // Do not copy response bodies or actual values into history, notifications or AI context.
    return { ...base, healthy, summary: healthy ? 'JSON: значение поля совпадает' : 'JSON: значение поля отличается от ожидаемого' }
  },
}
