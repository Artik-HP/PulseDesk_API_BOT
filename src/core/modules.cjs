'use strict'

class ModuleRegistry {
  constructor() { this.items = new Map() }
  register(plugin) {
    if (!plugin || !/^[a-z][a-z0-9-]{1,30}$/.test(plugin.id) || typeof plugin.check !== 'function' || typeof plugin.validate !== 'function') throw new Error('Некорректный модуль проверки')
    if (this.items.has(plugin.id)) throw new Error(`Модуль ${plugin.id} уже зарегистрирован`)
    this.items.set(plugin.id, Object.freeze(plugin))
    return this
  }
  get(id) { const plugin = this.items.get(id); if (!plugin) throw new Error('Неизвестный модуль проверки'); return plugin }
  list() { return [...this.items.values()].map(({ id, title, description, icon, command, fields = [] }) => ({ id, title, description, icon, command, fields })) }
  create(input, intervalSeconds = 60) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Нужен объект проверки')
    const plugin = this.get(input.kind)
    if (typeof input.name !== 'string' || !input.name.trim() || input.name.trim().length > 70) throw new Error('Название: от 1 до 70 символов')
    const validated = plugin.validate(input)
    return { kind: plugin.id, name: input.name.trim(), target: validated.target, config: validated.config,
      intervalSeconds: optionalInteger(input.intervalSeconds, 30, 86400, 'Интервал проверки: целое число секунд от 30 до 86400') ?? intervalSeconds,
      failureThreshold: optionalInteger(input.failureThreshold, 1, 10, 'Неудач до инцидента: целое число от 1 до 10'),
      tags: normalizeTags(input.tags) }
  }
}

// Empty means "use the default from settings"; anything else must be an integer in range.
function optionalInteger(value, min, max, message) {
  if (value === undefined || value === null || typeof value === 'string' && !value.trim()) return null
  const number = typeof value === 'number' ? value : typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value) : NaN
  if (!Number.isInteger(number) || number < min || number > max) throw new Error(message)
  return number
}

function normalizeTags(value) {
  if (value === undefined || value === null || value === '') return []
  const list = typeof value === 'string' ? value.split(',') : Array.isArray(value) ? value : null
  if (!list || list.some(tag => typeof tag !== 'string')) throw new Error('Теги: список через запятую')
  // «Прод» and «прод» are one tag for the filter; the first spelling is kept.
  const seen = new Set()
  const tags = list.map(tag => tag.trim().replace(/\s+/g, ' ')).filter(tag => tag && !seen.has(tag.toLocaleLowerCase('ru')) && seen.add(tag.toLocaleLowerCase('ru')))
  if (tags.length > 8) throw new Error('Теги: не больше 8 на проверку')
  if (tags.some(tag => tag.length > 30)) throw new Error('Тег: не длиннее 30 символов')
  return tags
}

module.exports = { ModuleRegistry, normalizeTags, optionalInteger }
