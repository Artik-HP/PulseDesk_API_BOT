'use strict'
const { app, BrowserWindow, ipcMain, dialog, Menu, Notification, safeStorage, shell, powerMonitor, nativeTheme, Tray, nativeImage } = require('electron')
const fs = require('node:fs/promises')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const { DesktopService } = require('./service.cjs')
const { backup } = require('node:sqlite')
app.setName('PulseDesk')
app.setAppUserModelId('com.pulsedesk.desktop')
const profileArgument = process.argv.find(value => value.startsWith('--profile-dir='))
if (profileArgument) app.setPath('userData', path.resolve(profileArgument.slice('--profile-dir='.length)))
let window, service, tray = null, trayTimer = null, shuttingDown = false, busy = false, suspended = false, stopTask, pendingOperation
const page = path.join(__dirname, '..', 'public', 'desktop.html')
const allowedURL = pathToFileURL(page).href
if (!app.requestSingleInstanceLock()) app.quit()
else {
  app.on('second-instance', () => showWindow())
  app.whenReady().then(start).catch(error => { dialog.showErrorBox('PulseDesk: запуск остановлен', `${error.message}\nДанные сохранены. Проверьте права на папку данных и версию базы.`); app.exit(1) })
}
function showWindow() { if (window) { if (window.isMinimized()) window.restore(); window.show(); window.focus() } }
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
  const profile = await service.loadPreferences()
  nativeTheme.themeSource = service.ui.theme
  await service.start(profile)
  window = new BrowserWindow({ title: 'PulseDesk', width: 1280, height: 820, minWidth: 960, minHeight: 640, show: false, backgroundColor: nativeTheme.shouldUseDarkColors ? '#14221d' : '#f3f5f2', webPreferences: { preload: path.join(__dirname, 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true, webSecurity: true, spellcheck: false } })
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  window.webContents.on('will-navigate', event => event.preventDefault())
  window.webContents.session.setPermissionRequestHandler((_webContents, _permission, callback) => callback(false))
  window.webContents.on('render-process-gone', () => { dialog.showErrorBox('PulseDesk', 'Окно завершилось с ошибкой. Приложение остановится; перезапустите его.'); app.quit() })
  // Only an explicit tray setting hides the window on minimize; closing the window still quits and stops monitoring.
  window.on('minimize', () => { if (service.ui.tray && tray) window.hide() })
  const store = () => service.application.store
  const monitoring = () => service.application.monitoring
  const saveText = async (title, defaultName, filters, text) => {
    const selection = await dialog.showSaveDialog(window, { title, defaultPath: defaultName, filters })
    if (selection.canceled) return null
    await fs.writeFile(selection.filePath, text, 'utf8')
    return selection.filePath
  }
  const day = () => new Date().toISOString().slice(0, 10)
  const operations = {
    overview: () => service.overview(),
    add: input => monitoring().add(input),
    update: value => monitoring().update(identifier(value?.id), value?.input),
    run: id => monitoring().run(identifier(id)),
    pause: id => enabled(id, false), resume: id => enabled(id, true),
    bulk: value => {
      const ids = Array.isArray(value?.ids) ? value.ids.map(identifier) : []
      return value?.operation === 'run' ? service.runMany(ids) : monitoring().bulk(ids, value?.operation)
    },
    ack: id => { if (!store().acknowledge(identifier(id), 'desktop-operator')) throw new Error('Инцидент уже принят или закрыт'); return true },
    note: value => store().addIncidentNote(identifier(value?.id), value?.text, 'оператор'),
    'maintenance-add': input => monitoring().addMaintenance(input),
    'maintenance-remove': id => { if (!store().removeMaintenanceWindow(identifier(id))) throw new Error('Окно обслуживания не найдено'); return true },
    scenario: value => service.scenario(value),
    profile: async value => {
      if (!['live','demo'].includes(value)) throw new Error('Неизвестный профиль')
      const previous = service.profile
      await service.stop()
      try { await service.start(value) } catch (error) { await service.start(previous); throw error }
      service.pendingImport = null
      await service.savePreferences(value)
      return true
    },
    settings: input => service.saveSettings(input),
    ui: async input => { const ui = await service.saveUi(input); nativeTheme.themeSource = ui.theme; updateTray(); return ui },
    report: days => { if (!Number.isInteger(days) || days < 1 || days > 30) throw new Error('Период 1–30 дней'); service.application.ai.requestReport({ days }); service.application.runtime.kickAi(); return true },
    'open-data': async () => { const error = await shell.openPath(data); if (error) throw new Error('Не удалось открыть папку данных'); return true },
    backup: async () => {
      const selection = await dialog.showSaveDialog(window, { title: 'Сохранить согласованную копию SQLite', defaultPath: `PulseDesk-${service.profile}-${Date.now()}.sqlite`, filters: [{ name: 'SQLite', extensions: ['sqlite'] }] })
      if (selection.canceled) return null
      const handle = await fs.open(selection.filePath, 'wx'); await handle.close()
      try { await backup(store().db, selection.filePath) } catch (error) { await fs.unlink(selection.filePath).catch(() => {}); throw error }
      return selection.filePath
    },
    'export-monitors': () => saveText('Экспорт проверок PulseDesk', `PulseDesk-проверки-${service.profile}-${day()}.json`, [{ name: 'JSON', extensions: ['json'] }], service.exportMonitors()),
    'import-preview': async () => {
      const selection = await dialog.showOpenDialog(window, { title: 'Импорт проверок PulseDesk', properties: ['openFile'], filters: [{ name: 'JSON', extensions: ['json'] }] })
      if (selection.canceled || !selection.filePaths[0]) return null
      const file = selection.filePaths[0]
      if ((await fs.stat(file)).size > 1024 * 1024) throw new Error('Файл импорта больше 1 МБ')
      return { file: path.basename(file), ...service.previewImport(await fs.readFile(file, 'utf8')) }
    },
    'import-apply': () => service.applyImport(),
    'import-cancel': () => service.cancelImport(),
    'export-csv': kind => {
      if (kind === 'checks') return saveText('Экспорт измерений в CSV', `PulseDesk-измерения-${day()}.csv`, [{ name: 'CSV (Excel)', extensions: ['csv'] }], service.checksCsv())
      if (kind === 'incidents') return saveText('Экспорт инцидентов в CSV', `PulseDesk-инциденты-${day()}.csv`, [{ name: 'CSV (Excel)', extensions: ['csv'] }], service.incidentsCsv())
      throw new Error('Неизвестный вид экспорта')
    },
    'export-report': () => saveText('Отчёт PulseDesk в HTML', `PulseDesk-отчёт-${day()}.html`, [{ name: 'HTML', extensions: ['html'] }], service.reportHtml(7)),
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
  updateTray()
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
// A 16×16 status dot drawn in memory: no icon files and nothing loaded from the network.
function dot([r, g, b]) {
  const size = 16, buffer = Buffer.alloc(size * size * 4)
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const inside = (x - 7.5) ** 2 + (y - 7.5) ** 2 <= 49, offset = (y * size + x) * 4
    if (inside) { buffer[offset] = b; buffer[offset + 1] = g; buffer[offset + 2] = r; buffer[offset + 3] = 255 }
  }
  return nativeImage.createFromBitmap(buffer, { width: size, height: size })
}
function trayStatus() {
  const db = service?.application?.store.db
  if (!db) return { color: [128, 128, 128], text: 'PulseDesk · мониторинг остановлен' }
  const open = db.prepare('SELECT COUNT(*) AS n FROM incidents WHERE resolved_at IS NULL').get().n
  const active = db.prepare('SELECT COUNT(*) AS n FROM monitors WHERE enabled=1').get().n
  if (open) return { color: [196, 58, 45], text: `PulseDesk · открытых инцидентов: ${open}` }
  if (!active) return { color: [128, 128, 128], text: 'PulseDesk · все проверки на паузе' }
  return { color: [31, 140, 95], text: `PulseDesk · всё в норме (${active} активн.)` }
}
function setAll(value) {
  if (busy || !service?.application) return
  const store = service.application.store
  store.setEnabledMany(store.listMonitors().map(monitor => monitor.id), value)
  refreshTray()
}
function refreshTray() {
  if (!tray) return
  const status = trayStatus()
  tray.setImage(dot(status.color)); tray.setToolTip(status.text)
}
function updateTray() {
  if (service?.ui.tray && !tray) {
    tray = new Tray(dot([128, 128, 128]))
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: 'Открыть PulseDesk', click: showWindow },
      { label: 'Приостановить всё', click: () => setAll(false) },
      { label: 'Возобновить всё', click: () => setAll(true) },
      { type: 'separator' },
      { label: 'Выход', click: () => app.quit() },
    ]))
    tray.on('click', showWindow)
    trayTimer = setInterval(refreshTray, 5000)
    refreshTray()
  } else if (!service?.ui.tray && tray) {
    clearInterval(trayTimer); trayTimer = null; tray.destroy(); tray = null
    if (window && !window.isVisible()) showWindow()
  }
}
function identifier(value) { if (typeof value !== 'string' || !/^[\w-]{1,50}$/.test(value)) throw new Error('Некорректный идентификатор'); return value }
function enabled(id, value) { if (!service.application.store.setEnabled(identifier(id), value)) throw new Error('Проверка не найдена'); return true }
app.on('window-all-closed', () => app.quit())
app.on('before-quit', event => {
  if (shuttingDown || !service) return
  event.preventDefault(); shuttingDown = true
  clearInterval(trayTimer); tray?.destroy(); tray = null
  const force = setTimeout(() => app.exit(1), 15000); force.unref()
  ;(async () => { await pendingOperation?.catch(() => {}); await stopTask?.catch(() => {}); await service.stop() })().finally(() => { clearTimeout(force); app.quit() })
})
