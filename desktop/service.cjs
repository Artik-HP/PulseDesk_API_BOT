'use strict'
const path = require('node:path')
const fs = require('node:fs/promises')
const { DatabaseSync, backup } = require('node:sqlite')
const { randomUUID } = require('node:crypto')
const { readConfig } = require('../src/config.cjs')
const { createApplication } = require('../src/app.cjs')
const { OpenRouterClient } = require('../src/ai/openrouter.cjs')

const defaults = { intervalSeconds: 60, failureThreshold: 2, timezone: 'Europe/Kyiv', windowsNotifications: false, aiEnabled: false, model: 'openai/gpt-6.1-sol', dailyLimit: 20 }
function validateSettings(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Нужен объект настроек')
  const result = { ...defaults }
  for (const [key, min, max] of [['intervalSeconds',30,86400],['failureThreshold',1,10],['dailyLimit',1,5000]]) {
    if (!Number.isInteger(input[key]) || input[key] < min || input[key] > max) throw new Error(`${key}: целое число ${min}–${max}`)
    result[key] = input[key]
  }
  for (const key of ['windowsNotifications','aiEnabled']) { if (typeof input[key] !== 'boolean') throw new Error('Некорректный переключатель'); result[key] = input[key] }
  try { new Intl.DateTimeFormat('ru', { timeZone: input.timezone }) } catch { throw new Error('Часовой пояс: например Europe/Kyiv') }
  if (typeof input.timezone !== 'string' || input.timezone.length > 80) throw new Error('Некорректный часовой пояс')
  result.timezone = input.timezone
  if (typeof input.model !== 'string' || !/^[\w.-]{1,60}\/[\w.:-]{1,80}$/.test(input.model)) throw new Error('Модель: provider/model')
  result.model = input.model
  return result
}
async function copyDatabase(source, destination) {
  const handle = await fs.open(destination, 'wx'); await handle.close()
  let db
  try {
    db = new DatabaseSync(source, { readOnly: true })
    const version = db.prepare('SELECT MAX(version) AS v FROM migrations').get().v
    if (!Number.isInteger(version) || version > 3 || version < 1) throw new Error('Неподдерживаемая версия базы')
    if (db.prepare('PRAGMA quick_check').get().quick_check !== 'ok') throw new Error('База не прошла проверку целостности')
    await backup(db, destination)
  } catch (error) { await fs.unlink(destination).catch(() => {}); throw error } finally { db?.close() }
}
class DesktopService {
  constructor({ root, data, notify, secrets }) { Object.assign(this, { root, data, notify, secrets }); this.application = null; this.profile = 'live'; this.sessionKeys = {} }
  async start(profile = 'live') {
    if (!['live','demo'].includes(profile)) throw new Error('Неизвестный профиль')
    this.profile = profile
    await fs.mkdir(this.data, { recursive: true })
    const file = path.join(this.data, `pulsedesk-${profile}.sqlite`)
    try {
      const existing = new DatabaseSync(file, { readOnly: true })
      let version
      try { version = existing.prepare('SELECT MAX(version) AS v FROM migrations').get().v } finally { existing.close() }
      if (version > 3) throw new Error('База создана более новой версией PulseDesk; файл сохранён')
      if (version < 3) { const dir = path.join(this.data, 'backups'); await fs.mkdir(dir, { recursive: true }); await copyDatabase(file, path.join(dir, `before-v3-${profile}-${randomUUID()}.sqlite`)) }
    } catch (error) { if (await fs.stat(file).then(() => true, () => false)) throw error }
    const config = { ...readConfig({ PULSE_MODE: profile === 'demo' ? 'demo' : 'desktop', PULSE_AI: 'off' }, { root: this.root }), database: file, desktop: true, windowsNotifications: false }
    const application = createApplication(config, { notify: this.notify, aiClient: null })
    try {
      this.application = application
      this.applySettings()
      await application.start()
    } catch (error) { await application.stop().catch(() => {}); this.application = null; throw error }
  }
  settings() {
    const settings = { ...defaults, ...this.application.store.getSetting('desktop:settings', {}) }
    return { ...settings, aiEnabled: this.profile === 'live' && settings.aiEnabled, hasKey: Boolean(this.sessionKeys[this.profile] || this.application.store.getSetting('desktop:key')), secureStorage: this.secrets.available(), profile: this.profile }
  }
  key() {
    if (this.sessionKeys[this.profile]) return this.sessionKeys[this.profile]
    const cipher = this.application.store.getSetting('desktop:key')
    if (!cipher) return ''
    try { return this.secrets.decrypt(cipher) } catch { return '' }
  }
  applySettings() {
    const a = this.application, s = this.settings()
    Object.assign(a.runtime.config, { intervalSeconds: s.intervalSeconds, failureThreshold: s.failureThreshold, timezone: s.timezone, windowsNotifications: s.windowsNotifications })
    const key = this.key()
    Object.assign(a.runtime.config.ai, { enabled: s.aiEnabled && Boolean(key), apiKey: key, model: s.model, dailyLimit: s.dailyLimit, digest: 'off' })
    a.ai.client = a.runtime.config.ai.enabled ? new OpenRouterClient(a.runtime.config.ai) : null
  }
  async saveSettings(input) {
    const validated = validateSettings(input)
    const key = input.apiKey || ''
    if (typeof key !== 'string' || key && !/^sk-or-[\w-]{20,200}$/.test(key)) throw new Error('Нужен ключ OpenRouter sk-or-…')
    if (this.profile === 'demo' && validated.aiEnabled) throw new Error('В demo платный AI отключён')
    if (validated.aiEnabled && !key && !this.key() && !input.clearKey) throw new Error('Для включения AI введите ключ')
    if (validated.aiEnabled && input.clearKey && !key) throw new Error('Нельзя включить AI без ключа')
    const store = this.application.store
    let cipher
    if (key && this.secrets.available()) cipher = this.secrets.encrypt(key)
    store.transaction(() => {
      store.setSetting('desktop:settings', validated)
      if (input.clearKey || key) store.setSetting('desktop:key', cipher || null)
    })
    if (input.clearKey) delete this.sessionKeys[this.profile]
    if (key) this.sessionKeys[this.profile] = key
    // Restart cancels in-flight AI before an off-switch takes effect and releases all old workers.
    const profile = this.profile
    await this.stop(); await this.start(profile)
    return this.settings()
  }
  overview() {
    const a = this.application
    return { ...a.monitoring.overview(), ai: a.ai.overview(), events: a.store.events(), profile: this.profile, version: require('../package.json').version, dataPath: this.data, settings: this.settings() }
  }
  async scenario(scenario) {
    if (this.profile !== 'demo' || !['healthy','outage','content','certificate','slow','semantic'].includes(scenario)) throw new Error('Сценарий доступен только в demo')
    const a = this.application
    a.store.setSetting('demoScenario', scenario)
    for (let n = 0; n < a.runtime.config.failureThreshold; n++) for (const m of a.store.listMonitors().filter(m => m.enabled)) await a.monitoring.run(m.id)
    await a.notifications.drain()
    return true
  }
  async stop() { const a = this.application; this.application = null; if (a) await a.stop() }
}
module.exports = { DesktopService, validateSettings, copyDatabase, defaults }
