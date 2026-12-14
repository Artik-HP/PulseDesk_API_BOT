'use strict'
const { app, BrowserWindow, ipcMain, dialog, Menu, Notification, safeStorage, shell, powerMonitor } = require('electron')
const fs = require('node:fs/promises')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const { DesktopService } = require('./service.cjs')
const { backup } = require('node:sqlite')
app.setName('PulseDesk')
app.setAppUserModelId('com.pulsedesk.desktop')
const profileArgument = process.argv.find(value => value.startsWith('--profile-dir='))
if (profileArgument) app.setPath('userData', path.resolve(profileArgument.slice('--profile-dir='.length)))
let window, service, shuttingDown = false, busy = false, suspended = false, stopTask, pendingOperation
const page = path.join(__dirname, '..', 'public', 'desktop.html')
const allowedURL = pathToFileURL(page).href
if (!app.requestSingleInstanceLock()) app.quit()
else {
  app.on('second-instance', () => { if (window) { if (window.isMinimized()) window.restore(); window.show(); window.focus() } })
  app.whenReady().then(start).catch(error => { dialog.showErrorBox('PulseDesk: запуск остановлен', `${error.message}\nДанные сохранены. Проверьте права на папку данных и версию базы.`); app.exit(1) })
}
async function start() {
  Menu.setApplicationMenu(null)
  const data = app.getPath('userData')
  service = new DesktopService({ root: path.resolve(__dirname, '..'), data,
    notify: async event => {
      if (!Notification.isSupported()) throw new Error('Недоступны уведомления ОС')
      const notification = new Notification({ title: `${event.kind === 'resolved' ? 'Восстановлено' : 'Инцидент'}: ${event.payload.monitorName}`, body: event.payload.summary })
      notification.on('failed', () => { service?.application?.store.db.prepare("UPDATE local_events SET windows_state='failed',windows_error='WINDOWS_NOTIFICATION_FAILED' WHERE id=?").run(event.id) })
      notification.show()
    },
    secrets: { available: () => safeStorage.isEncryptionAvailable(), encrypt: value => safeStorage.encryptString(value).toString('base64'), decrypt: value => safeStorage.decryptString(Buffer.from(value, 'base64')) },
  })
  let profile = 'live'
  try { const stored = JSON.parse(await fs.readFile(path.join(data, 'preferences.json'), 'utf8')); if (stored.profile === 'demo') profile = 'demo' } catch {}
  await service.start(profile)
  window = new BrowserWindow({ title: 'PulseDesk', width: 1280, height: 820, minWidth: 960, minHeight: 640, show: false, backgroundColor: '#f3f5f2', webPreferences: { preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true, webSecurity: true, spellcheck: false } })
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  window.webContents.on('will-navigate', event => event.preventDefault())
  window.webContents.session.setPermissionRequestHandler((_webContents, _permission, callback) => callback(false))
  window.webContents.on('render-process-gone', () => { dialog.showErrorBox('PulseDesk', 'Окно завершилось с ошибкой. Приложение остановится; перезапустите его.'); app.quit() })
  const operations = {
    overview: () => service.overview(),
    add: input => service.application.monitoring.add(input),
    run: id => service.application.monitoring.run(identifier(id)),
    pause: id => enabled(id, false), resume: id => enabled(id, true),
    ack: id => { if (!service.application.store.acknowledge(identifier(id), 'desktop-operator')) throw new Error('Инцидент уже принят или закрыт'); return true },
    scenario: value => service.scenario(value),
    profile: async value => {
      if (!['live','demo'].includes(value)) throw new Error('Неизвестный профиль')
      const previous = service.profile
      await service.stop()
      try { await service.start(value) } catch (error) { await service.start(previous); throw error }
      const temp = path.join(data, 'preferences.tmp')
      await fs.writeFile(temp, JSON.stringify({ profile: value })); await fs.rename(temp, path.join(data, 'preferences.json'))
      return true
    },
    settings: input => service.saveSettings(input),
    report: days => { if (!Number.isInteger(days) || days < 1 || days > 30) throw new Error('Период 1–30 дней'); service.application.ai.requestReport({ days }); service.application.runtime.kickAi(); return true },
    'open-data': async () => { const error = await shell.openPath(data); if (error) throw new Error('Не удалось открыть папку данных'); return true },
    backup: async () => {
      const selection = await dialog.showSaveDialog(window, { title: 'Сохранить согласованную копию SQLite', defaultPath: `PulseDesk-${service.profile}-${Date.now()}.sqlite`, filters: [{ name: 'SQLite', extensions: ['sqlite'] }] })
      if (selection.canceled) return null
      const handle = await fs.open(selection.filePath, 'wx'); await handle.close()
      try { await backup(service.application.store.db, selection.filePath) } catch (error) { await fs.unlink(selection.filePath).catch(() => {}); throw error }
      return selection.filePath
    },
  }
  for (const [name, operation] of Object.entries(operations)) ipcMain.handle(`pulsedesk:${name}`, async (event, value) => {
    if (event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame || event.senderFrame.url !== allowedURL) return { ok: false, error: 'Недопустимый источник сообщения' }
    if ((busy && name !== 'overview') || shuttingDown || suspended || !service.application) return { ok: false, error: 'Дождитесь завершения текущей операции или возобновления мониторинга' }
    const exclusive = name !== 'overview'
    if (exclusive) busy = true
    try {
      if (JSON.stringify(value ?? null).length > 16384) throw new Error('Слишком большой запрос')
      const task = Promise.resolve().then(() => operation(value))
      if (exclusive) pendingOperation = task
      return { ok: true, value: await task }
    } catch (error) { return { ok: false, error: /ERR_SQLITE|SQLITE_|SQL logic/i.test(error.message) ? 'Ошибка базы данных. Проверьте доступ и резервную копию.' : String(error.message).slice(0, 300) } }
    finally { if (exclusive) { busy = false; pendingOperation = null } }
  })
  await window.loadFile(page)
  window.show()
  powerMonitor.on('suspend', () => {
    if (suspended) return
    suspended = true
    stopTask = (async () => { await pendingOperation?.catch(() => {}); await service.stop() })()
  })
  powerMonitor.on('resume', async () => {
    if (!suspended) return
    try { await stopTask; await service.start(service.profile); suspended = false } catch { dialog.showErrorBox('PulseDesk', 'Не удалось возобновить мониторинг. Перезапустите программу; данные сохранены.') }
  })
}
function identifier(value) { if (typeof value !== 'string' || !/^[\w-]{1,50}$/.test(value)) throw new Error('Некорректный идентификатор'); return value }
function enabled(id, value) { if (!service.application.store.setEnabled(identifier(id), value)) throw new Error('Проверка не найдена'); return true }
app.on('window-all-closed', () => app.quit())
app.on('before-quit', event => {
  if (shuttingDown || !service) return
  event.preventDefault(); shuttingDown = true
  const force = setTimeout(() => app.exit(1), 15000); force.unref()
  ;(async () => { await pendingOperation?.catch(() => {}); await stopTask?.catch(() => {}); await service.stop() })().finally(() => { clearTimeout(force); app.quit() })
})
