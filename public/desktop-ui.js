'use strict'
const $ = selector => document.querySelector(selector)
const $$ = selector => [...document.querySelectorAll(selector)]
const html = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' })[c])
const pct = value => value === null || value === undefined ? '—' : `${String(value).replace('.', ',')}%`
let state, currentPage = 'overview', refreshTask = null, currentTopic = 'start', helpTrail = [], toastTimer, lastMonitors = '', editingId = null, noteIncidentId = null, knownOpen = null, knownProfile = null, audio = null
const selected = new Set()
const filters = { query: '', status: '', kind: '', tag: '', sort: 'name' }
const topics = window.PULSE_HELP.topics
const topicById = id => topics.find(topic => topic.id === id) || topics[0]
const help = window.PULSE_TOOLTIPS
window.PULSE_TOOLTIP_REGISTRY = help
const moduleTopic = kind => ({ http:'http', content:'content', tls:'tls', json:'json', 'ai-page':'ai' })[kind] || 'checks'
const pageTopic = page => ({ overview:'interface', incidents:'incidents', events:'events', settings:'settings' })[page] || 'start'
const statusLabels = { up:'В норме', down:'Сбой', paused:'Пауза', maintenance:'Обслуживание', pending:'Ожидание' }
const statusOrder = { down:0, pending:1, maintenance:2, up:3, paused:4 }
const icons = { http:'⌁', content:'▣', tls:'♧', json:'{}', 'ai-page':'✦' }
function monitorStatus(m) { return !m.enabled ? 'paused' : m.maintenance ? 'maintenance' : m.status === 'up' ? 'up' : m.status === 'down' ? 'down' : 'pending' }
function date(value) { return value ? new Intl.DateTimeFormat('ru', { day:'2-digit', month:'short', hour:'2-digit', minute:'2-digit', second:'2-digit', timeZone: state?.settings.timezone || 'Europe/Kyiv' }).format(value) : '—' }
function toast(text) { clearTimeout(toastTimer); $('#toast').textContent = text; $('#toast').hidden = false; toastTimer = setTimeout(() => { $('#toast').hidden = true }, 6000) }
function error(text) { $('#error').textContent = text || ''; $('#error').hidden = !text }
// Persistent unavailability uses aria-disabled, so hover still reaches the button and its hint can explain why.
function setAvailability(element, unavailable, key, reasonKey) {
  element.setAttribute('aria-disabled', String(unavailable)); element.dataset.help = unavailable ? reasonKey : key
}
async function action(button, work) {
  const locked = [...new Set([button, ...document.querySelectorAll('[data-operation],[data-bulk]')])].filter(Boolean).map(element => ({ element, disabled: element.disabled }))
  locked.forEach(({ element }) => { element.disabled = true })
  try { await work(); await refresh(true); return true } catch (cause) { error(cause.message); return false }
  finally { locked.forEach(({ element, disabled }) => { if (element.isConnected) element.disabled = disabled }) }
}
function setPage(page) {
  currentPage = page
  const labels = { overview:['Контрольная комната','Состояние сайтов и API — в одном окне.','Обзор'], incidents:['Инциденты','От первого сбоя до восстановления.','Инциденты'], events:['События','История хранится локально, независимо от каналов уведомлений.','События'], settings:['Настройки','Параметры, интерфейс, данные и необязательные интеграции.','Настройки'] }
  const label = labels[page] || labels.overview
  $('#page-title').textContent = label[0]; $('#page-subtitle').textContent = label[1]; $('#breadcrumb').textContent = label[2]
  $$('[data-view]').forEach(element => { element.hidden = element.dataset.view !== page })
  $$('[data-page]').forEach(element => element.classList.toggle('selected', element.dataset.page === page))
  if (page === 'settings' && state) { fillSettings(); fillUi() }
}

// ---------- Monitor list: search, filters, sorting, selection ----------
function visibleMonitors() {
  const query = filters.query.trim().toLocaleLowerCase('ru')
  const list = state.monitors.filter(m => (!query || [m.name, m.target, ...m.tags].join(' ').toLocaleLowerCase('ru').includes(query))
    && (!filters.status || monitorStatus(m) === filters.status) && (!filters.kind || m.kind === filters.kind) && (!filters.tag || m.tags.includes(filters.tag)))
  const byName = (a, b) => a.name.localeCompare(b.name, 'ru')
  const sorters = {
    name: byName,
    status: (a, b) => statusOrder[monitorStatus(a)] - statusOrder[monitorStatus(b)] || byName(a, b),
    latency: (a, b) => (a.latency_ms ?? Infinity) - (b.latency_ms ?? Infinity) || byName(a, b),
    checked: (a, b) => (b.last_checked ?? 0) - (a.last_checked ?? 0) || byName(a, b),
  }
  return list.sort(sorters[filters.sort] || byName)
}
function uptimeLine(m) {
  const u = m.uptime
  if (!u) return ''
  const p95 = u.day.p95LatencyMs ?? u.week.p95LatencyMs
  return `24 ч ${pct(u.day.uptime)} · 7 дн ${pct(u.week.uptime)} · 30 дн ${pct(u.month.uptime)}${p95 === null || p95 === undefined ? '' : ` · p95 ${u.day.p95LatencyMs === null ? '≤ ' : ''}${p95} мс`}`
}
function monitorRow(m) {
  const status = monitorStatus(m), id = html(m.id), paused = !m.enabled
  const pill = { down:'bad', paused:'neutral', maintenance:'warn', pending:'neutral', up:'' }[status]
  return `<div class="monitor-row" data-help="monitor-row"><input type="checkbox" class="row-select" data-select="${id}" data-help="select-row" aria-label="Отметить «${html(m.name)}»" ${selected.has(m.id) ? 'checked' : ''}><span class="monitor-icon">${icons[m.kind] || '•'}</span><div><strong class="monitor-name">${html(m.name)}</strong><div class="monitor-target">${html(m.target)} · каждые ${m.interval_seconds} сек · порог ${m.effectiveThreshold}${m.failure_threshold === null ? ' (из настроек)' : ''}</div>${m.tags.length ? `<div class="tags">${m.tags.map(tag => `<span class="tag" data-help="tag-chip">${html(tag)}</span>`).join('')}</div>` : ''}<div class="summary">${html(m.summary || 'Ожидается первое измерение')}${m.maintenance ? ` · обслуживание: ${html(m.maintenance.text)}` : ''}</div><div class="uptime" data-help="uptime">${html(uptimeLine(m))}</div></div><span class="pill ${pill}" data-help="status-${status}">${statusLabels[status]}</span><div class="row-actions"><button class="button secondary" data-operation="run" data-id="${id}" data-help="${paused ? 'run-paused' : 'run'}" aria-disabled="${paused}">Проверить</button><button class="button secondary" data-operation="${paused ? 'resume' : 'pause'}" data-id="${id}" data-help="${paused ? 'resume' : 'pause'}">${paused ? 'Возобновить' : 'Пауза'}</button><button class="button secondary" data-operation="edit" data-id="${id}" data-help="edit">Изменить</button><button class="button secondary" data-operation="history" data-id="${id}" data-help="history">История</button></div></div>`
}
function renderMonitors(force = false) {
  const list = $('#monitor-list')
  const visible = visibleMonitors()
  const key = JSON.stringify([state.monitors, filters, [...selected]])
  for (const id of [...selected]) if (!state.monitors.some(m => m.id === id)) selected.delete(id)
  if ((force || key !== lastMonitors) && (force || !list.contains(document.activeElement))) {
    const focused = list.contains(document.activeElement) ? { id: document.activeElement.dataset.id || document.activeElement.dataset.select, operation: document.activeElement.dataset.operation } : null
    if (tipTarget && list.contains(tipTarget)) hideTip()
    lastMonitors = key
    list.innerHTML = !state.monitors.length ? '<div class="empty"><strong>Возьмите первый сервис на радар</strong>Нажмите «Добавить проверку» (Ctrl+N) или выберите «Демонстрация», чтобы познакомиться с приложением.</div>'
      : visible.length ? visible.map(monitorRow).join('') : '<div class="empty"><strong>Ничего не найдено</strong>Измените поиск или фильтры — проверки никуда не делись.</div>'
    if (focused?.id) {
      const operation = focused.operation === 'pause' ? 'resume' : focused.operation === 'resume' ? 'pause' : focused.operation
      const replacement = focused.operation ? ($(`[data-id="${CSS.escape(focused.id)}"][data-operation="${focused.operation}"]`) || $(`[data-id="${CSS.escape(focused.id)}"][data-operation="${operation}"]`)) : $(`[data-select="${CSS.escape(focused.id)}"]`)
      replacement?.focus({ preventScroll: true })
    }
  }
  $('#monitor-count').textContent = visible.length === state.monitors.length ? state.monitors.length : `${visible.length} из ${state.monitors.length}`
  renderBulk(visible)
}
function renderBulk(visible = visibleMonitors()) {
  $('#selection-count').textContent = `Отмечено: ${selected.size}`
  const all = $('#select-all')
  all.checked = visible.length > 0 && visible.every(m => selected.has(m.id)); all.indeterminate = !all.checked && visible.some(m => selected.has(m.id))
  for (const [id, key] of [['#bulk-pause','bulk-pause'],['#bulk-resume','bulk-resume'],['#bulk-run','bulk-run']]) setAvailability($(id), selected.size === 0, key, 'bulk-empty')
}
function fillOptions(select, options, allLabel) {
  const value = select.value, key = JSON.stringify(options)
  // Rebuilding an unchanged list every refresh would close an open dropdown under the cursor.
  if (select.dataset.options === key) return value
  select.dataset.options = key
  select.innerHTML = `<option value="">${html(allLabel)}</option>${options.map(([v, t]) => `<option value="${html(v)}">${html(t)}</option>`).join('')}`
  select.value = options.some(([v]) => v === value) ? value : ''
  return select.value
}

// ---------- Main render ----------
function render(force = false) {
  const demo = state.profile === 'demo'
  $('#profile').value = state.profile; $('#demo-banner').hidden = !demo; $('#demo-panel').hidden = !demo
  setAvailability($('#add'), demo, 'add', 'add-demo')
  $('#status').textContent = '● Мониторинг работает'; $('#app-version').textContent = `PulseDesk ${state.version}`; $('#about-version').textContent = `PulseDesk Windows ${state.version} · Справка ${window.PULSE_HELP.version}`
  $('#metric-up').textContent = `${state.metrics.up} / ${state.metrics.active}`
  $('#metric-success').textContent = state.metrics.uptime === null ? '—' : pct(state.metrics.uptime)
  $('#sample-count').textContent = `${state.metrics.samples} сохранённых измерений`
  $('#metric-latency').textContent = state.metrics.averageLatency === null ? '—' : `${state.metrics.averageLatency} мс`
  $('#metric-incidents').textContent = state.metrics.openIncidents; $('#incident-badge').textContent = state.metrics.openIncidents
  $('#data-path').textContent = state.dataPath; $('#updated').textContent = `Обновлено ${date(state.timestamp)}`
  if (!$('#module-select').options.length) {
    $('#module-select').innerHTML = state.modules.map(m => `<option value="${m.id}">${html(m.title)}</option>`).join(''); moduleFields()
  }
  filters.kind = fillOptions($('#filter-kind'), state.modules.map(m => [m.id, m.title]), 'Все типы')
  filters.tag = fillOptions($('#filter-tag'), state.tags.map(tag => [tag, tag]), 'Все теги')
  renderMonitors(force)
  $('#maintenance-list').innerHTML = state.maintenanceWindows.length ? state.maintenanceWindows.map(w => `<div class="maintenance-row" data-help="maintenance-row"><div><strong>${html(w.target)}</strong>${w.active ? ' <span class="pill warn" data-help="maintenance-active">идёт сейчас</span>' : ''}<p>${html(w.text)}${w.note ? ` · ${html(w.note)}` : ''}</p></div><button class="button secondary" data-operation="maintenance-remove" data-id="${html(w.id)}" data-help="maintenance-remove">Удалить</button></div>`).join('')
    : '<div class="empty small"><strong>Окон обслуживания нет</strong>Добавьте окно, чтобы плановые работы не открывали инцидентов.</div>'
  if (!$('#incident-list').contains(document.activeElement) || force) $('#incident-list').innerHTML = state.incidents.length ? state.incidents.map(i => `<article class="event-row" data-help="incident-row"><div><strong>${html(i.monitor_name)}</strong> <span class="pill ${i.resolved_at ? '' : 'bad'}" data-help="${i.resolved_at ? 'incident-resolved' : 'incident-open'}">${i.resolved_at ? 'Восстановлено' : 'Открыт'}</span><p>${html(i.summary)}</p><small>Открыт: ${date(i.opened_at)}${i.acknowledged_at ? ` · Взят в работу: ${date(i.acknowledged_at)}` : ''}${i.resolved_at ? ` · Восстановлен: ${date(i.resolved_at)}` : ''}</small>${i.notes.length ? `<ul class="notes">${i.notes.map(n => `<li><time>${date(n.created_at)}</time> ${html(n.text)}</li>`).join('')}</ul>` : ''}</div><div class="row-actions">${!i.resolved_at && !i.acknowledged_at ? `<button class="button secondary" data-operation="ack" data-id="${html(i.id)}" data-help="ack">Беру в работу</button>` : ''}<button class="button secondary" data-operation="note" data-id="${html(i.id)}" data-help="note-add">Заметка</button></div></article>`).join('') : '<div class="empty"><strong>Пока без инцидентов</strong>Подтверждённые повторными измерениями сбои появятся здесь.</div>'
  const eventNames = { opened:'Открыт инцидент', resolved:'Восстановление', acknowledged:'Беру в работу' }, windows = { pending:'Ожидает обработки', disabled:'Выключены', accepted:'Принято ОС', failed:'Ошибка ОС', local:'Местная отметка' }
  $('#event-list').innerHTML = state.events.length ? state.events.map(e => `<article class="event-row" data-help="event-row"><div><strong>${html(eventNames[e.kind] || e.kind)} · ${html(e.payload.monitorName)}</strong><p>${html(e.payload.summary)}</p><span class="pill neutral" data-help="event-windows">Windows: ${html(windows[e.windows_state] || e.windows_state)}</span></div><time>${date(e.created_at)}</time></article>`).join('') : '<div class="empty"><strong>Событий пока нет</strong>Открытие, подтверждение и восстановление сохраняются здесь.</div>'
  $('#ai-status').textContent = state.ai.enabled ? `AI включён · ${state.ai.model} · запросов сегодня ${state.ai.usage.calls} / ${state.ai.limit}` : 'AI выключен · смысл не проверяется · доступен отчёт по шаблону'
  if (state.ai.lastReport) $('#report-text').textContent = state.ai.lastReport.text
  applyUi(state.ui)
}
function signalNewIncidents() {
  const open = new Set(state.incidents.filter(i => !i.resolved_at).map(i => i.id))
  if (knownOpen && knownProfile === state.profile && state.ui.sound && [...open].some(id => !knownOpen.has(id))) beep()
  knownOpen = open; knownProfile = state.profile
}
async function refresh(force = false) {
  if (refreshTask) { await refreshTask; if (force) return refresh(true); return }
  refreshTask = (async () => {
    try { state = await window.pulse.overview(); render(force); signalNewIncidents(); error('') } catch (cause) { $('#status').textContent = 'Ожидание backend'; if (!state) error(cause.message) }
  })()
  try { await refreshTask } finally { refreshTask = null }
}

// ---------- Add / edit form ----------
function moduleFields(values = {}) {
  const module = state.modules.find(m => m.id === $('#module-select').value)
  $('#module-fields').innerHTML = module.fields.map(field => {
    const key = html(field.key), value = values[field.key]
    if (field.type === 'select') return `<label data-help="${key}">${html(field.label)}<select name="${key}" data-help="${key}">${field.options.map(([v, t]) => `<option value="${html(v)}" ${String(value ?? field.options[0][0]) === v ? 'selected' : ''}>${html(t)}</option>`).join('')}</select></label>`
    if (field.type === 'checkbox') return `<label class="check" data-help="${key}"><input type="checkbox" name="${key}" ${value ? 'checked' : ''} data-help="${key}"> ${html(field.label)}</label>`
    return `<label data-help="${key}">${html(field.label)}<input name="${key}" type="${field.type === 'number' ? 'number' : 'text'}" ${field.required ? 'required' : ''} maxlength="1000" placeholder="${html(field.placeholder)}" value="${html(value ?? '')}" data-help="${key}"></label><p class="field-note">${html(help[field.key]?.[0] || module.description)}</p>`
  }).join('')
}
function prepareForm(monitor = null) {
  const form = $('#add-form'); editingId = monitor?.id || null
  form.reset(); $('#add-error').textContent = ''
  $('#add-eyebrow').textContent = monitor ? 'ИЗМЕНЕНИЕ ПРОВЕРКИ' : 'НОВАЯ ПРОВЕРКА'
  $('#add-heading').textContent = monitor ? `Изменить «${monitor.name}»` : 'Что берём на радар?'
  $('#add-submit').textContent = monitor ? 'Сохранить изменения' : 'Создать проверку'; $('#add-submit').dataset.help = monitor ? 'save-edit' : 'create'
  $('#templates').hidden = Boolean(monitor)
  const select = $('#module-select')
  select.setAttribute('aria-disabled', String(Boolean(monitor))); select.dataset.help = $('#module-label').dataset.help = monitor ? 'module-locked' : 'module'
  select.value = monitor?.kind || select.value
  moduleFields(monitor ? { ...monitor.config, target: monitor.target } : {})
  form.elements.name.value = monitor?.name || ''
  form.elements.intervalSeconds.value = monitor?.interval_seconds ?? ''; form.elements.intervalSeconds.placeholder = `по умолчанию ${state.settings.intervalSeconds}`
  form.elements.failureThreshold.value = monitor?.failure_threshold ?? ''; form.elements.failureThreshold.placeholder = `из настроек: ${state.settings.failureThreshold}`
  form.elements.tags.value = monitor?.tags.join(', ') || ''
}
function openAdd() {
  if (state?.profile === 'demo') { toast(help['add-demo'][0]); return }
  if ($('#add-dialog').open) return
  prepareForm(); $('#add-dialog').showModal()
}
function openEdit(id) { const monitor = state.monitors.find(m => m.id === id); if (!monitor) return; prepareForm(monitor); $('#add-dialog').showModal() }
const templates = {
  site: { kind:'http', name:'Сайт работает', target:'https://example.com', maxLatencyMs:'3000' },
  api: { kind:'json', name:'API здоровья', target:'https://example.com/status', pointer:'/status', expected:'"ok"' },
  cert: { kind:'tls', name:'Сертификат не истекает', target:'https://example.com', warningDays:'14' },
}
function applyTemplate(name) {
  const template = templates[name], form = $('#add-form')
  $('#module-select').value = template.kind; moduleFields(template)
  form.elements.name.value = template.name
  toast('Форма заполнена примером. Замените адрес на свой и нажмите «Создать проверку».')
  form.elements.target?.focus()
}

// ---------- Dialogs: history, notes, maintenance, import ----------
function showHistory(id) {
  const m = state.monitors.find(item => item.id === id)
  $('#history-title').textContent = m.name
  const points = m.history.filter(item => Number.isFinite(item.latency_ms))
  const max = Math.max(1, ...points.map(item => item.latency_ms))
  const poly = points.map((p,i) => `${i * 700 / Math.max(1,points.length-1)},${105-p.latency_ms/max*90}`).join(' ')
  const periods = [['24 часа','day'],['7 дней','week'],['30 дней','month']].map(([label, key]) => { const u = m.uptime[key]; return `<tr><td>${label}</td><td>${pct(u.uptime)}</td><td>${u.avgLatencyMs ?? '—'}${u.avgLatencyMs === null ? '' : ' мс'}</td><td>${u.p95LatencyMs === null ? '—' : `${u.p95Approximate ? '≤ ' : ''}${u.p95LatencyMs} мс`}</td><td>${u.coverage}%</td><td>${u.checks}</td></tr>` }).join('')
  $('#history-content').innerHTML = `<p>${html(m.target)} · последние ${m.history.length} измерений</p><table class="uptime-table" data-help="uptime-table" tabindex="0"><thead><tr><th>Период</th><th>Доступность</th><th>Средний отклик</th><th>p95</th><th>Покрытие</th><th>Измерений</th></tr></thead><tbody>${periods}</tbody></table><p class="field-note">Покрытие — доля периода, когда программа действительно измеряла. Время, когда программа была закрыта, компьютер спал или проверка стояла на паузе, не измерялось и не входит в доступность. Окна обслуживания доступность не снижают. p95 за 7 и 30 дней приблизительное: «≤ N» — верхняя граница интервала.</p>${points.length ? `<svg viewBox="0 0 700 120" role="img" aria-label="График отклика в миллисекундах" data-help="chart" tabindex="0"><polyline points="${poly}" fill="none" stroke="currentColor" stroke-width="2"/></svg>` : ''}${m.history.slice().reverse().map(h => `<div class="history-row"><time>${date(h.checked_at)}</time><span>${h.healthy ? '✓' : 'ϟ'} ${html(h.summary)}${h.maintenance ? ' · обслуживание' : ''}</span><span>${h.latency_ms === null ? '—' : `${h.latency_ms} мс`}</span></div>`).join('') || '<p>Измерений пока нет.</p>'}`
  $('#history-dialog').showModal()
}
function openNote(id) {
  const incident = state.incidents.find(i => i.id === id); if (!incident) return
  noteIncidentId = id; $('#note-form').reset(); $('#note-error').textContent = ''
  $('#note-incident').textContent = `${incident.monitor_name} · открыт ${date(incident.opened_at)}`
  $('#note-dialog').showModal()
}
function maintenanceRefs() {
  const scope = $('#mw-scope').value
  const options = scope === 'tag' ? state.tags.map(tag => [tag, tag]) : state.monitors.map(m => [m.id, m.name])
  $('#mw-ref').innerHTML = options.length ? options.map(([v, t]) => `<option value="${html(v)}">${html(t)}</option>`).join('') : `<option value="">${scope === 'tag' ? 'Тегов пока нет' : 'Проверок пока нет'}</option>`
}
function maintenanceKind() { const once = $('#mw-kind').value === 'once'; $('#mw-once').hidden = !once; $('#mw-weekly').hidden = once }
function openMaintenance() { $('#maintenance-form').reset(); $('#maintenance-error').textContent = ''; maintenanceRefs(); maintenanceKind(); $('#maintenance-dialog').showModal() }
function showImport(preview) {
  const names = { new:'Будет добавлена', duplicate:'Дубликат — пропуск', error:'Ошибка' }, classes = { new:'', duplicate:'neutral', error:'bad' }, helps = { new:'import-new', duplicate:'import-duplicate', error:'import-error' }
  $('#import-summary').textContent = `Файл «${preview.file}»: новых ${preview.counts.new}, дубликатов ${preview.counts.duplicate}, с ошибками ${preview.counts.error}.${preview.demo ? ' В демонстрации импорт не выполняется.' : ''}`
  $('#import-list').innerHTML = preview.items.map(item => `<div class="import-row" data-help="import-row"><span>№${item.index}</span><div><strong>${html(item.name)}</strong> <small>${html(item.kind)} · ${html(item.target)}</small>${item.reason ? `<p>${html(item.reason)}</p>` : ''}</div><span class="pill ${classes[item.state]}" data-help="${helps[item.state]}">${names[item.state]}</span></div>`).join('') || '<p>В файле нет записей.</p>'
  $('#import-error').textContent = ''
  const apply = $('#import-apply'); apply.hidden = false; apply.textContent = `Импортировать (${preview.counts.new})`
  setAvailability(apply, preview.demo || !preview.counts.new, 'import-apply', preview.demo ? 'import-apply-demo' : 'import-apply-empty')
  $('#import-cancel').textContent = 'Отмена'
  if (!$('#import-dialog').open) $('#import-dialog').showModal()
}

// ---------- Settings and interface preferences ----------
function fillSettings() {
  const form = $('#settings-form')
  for (const [key,value] of Object.entries(state.settings)) {
    const element = form.elements.namedItem(key)
    if (element) { if (element.type === 'checkbox') element.checked = value; else element.value = value }
  }
  form.elements.apiKey.value = ''; form.elements.clearKey.checked = false
  $('#key-status').textContent = `${state.settings.hasKey ? 'Ключ сохранён или доступен в сеансе.' : 'Ключ не задан.'} ${state.settings.secureStorage ? 'Защищённое хранение Windows доступно.' : 'Защищённое хранение недоступно: новый ключ только на время сеанса.'}`
}
function fillUi() {
  const form = $('#ui-form'), ui = state.ui
  form.elements.theme.value = ui.theme; form.elements.tooltips.checked = ui.tooltips; form.elements.tooltipDelay.value = ui.tooltipDelay
  form.elements.sound.checked = ui.sound; form.elements.volume.value = ui.volume; form.elements.tray.checked = ui.tray
}
const darkQuery = matchMedia('(prefers-color-scheme: dark)')
function applyUi(ui) {
  if (!ui) return
  document.documentElement.dataset.theme = ui.theme === 'system' ? (darkQuery.matches ? 'dark' : 'light') : ui.theme
}
darkQuery.addEventListener('change', () => applyUi(state?.ui))
async function saveUi(patch) {
  const form = $('#ui-form')
  const value = patch ? { ...state.ui, ...patch } : { ...state.ui, theme: form.elements.theme.value, tooltips: form.elements.tooltips.checked, tooltipDelay: form.elements.tooltipDelay.value, sound: form.elements.sound.checked, volume: Number(form.elements.volume.value), tray: form.elements.tray.checked }
  try { state.ui = await window.pulse.saveUi(value); applyUi(state.ui); $('#ui-error').textContent = ''; return true } catch (cause) { $('#ui-error').textContent = cause.message; fillUi(); return false }
}
function beep() {
  const volume = (state?.ui.volume ?? 60) / 100
  if (!volume) return
  try {
    audio ||= new AudioContext()
    const start = audio.currentTime
    for (const [index, frequency] of [[0, 880], [1, 660]]) {
      const oscillator = audio.createOscillator(), gain = audio.createGain(), t = start + index * 0.22
      oscillator.type = 'sine'; oscillator.frequency.value = frequency
      gain.gain.setValueAtTime(0.0001, t); gain.gain.exponentialRampToValueAtTime(0.3 * volume, t + 0.02); gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.2)
      oscillator.connect(gain).connect(audio.destination); oscillator.start(t); oscillator.stop(t + 0.21)
    }
  } catch {}
}

// ---------- Help ----------
function openHelp(id = 'start') { hideTip(); endTour(false); if (!$('#help-dialog').open) $('#help-dialog').showModal(); showTopic(id, false); $('#help-search').value = ''; renderTopics() }
function showTopic(id, remember = true) {
  if (remember && currentTopic !== id) helpTrail.push(currentTopic)
  const topic = topicById(id); currentTopic = topic.id
  const table = topic.table ? `<table class="help-table"><thead><tr>${topic.table[0].map(cell => `<th>${html(cell)}</th>`).join('')}</tr></thead><tbody>${topic.table.slice(1).map(row => `<tr>${row.map(cell => `<td>${html(cell)}</td>`).join('')}</tr>`).join('')}</tbody></table>` : ''
  $('#help-content').innerHTML = `<h1>${html(topic.title)}</h1><p>${html(topic.intro)}</p>${table}<h3>Шаги</h3><ol>${topic.steps.map(step => `<li>${html(step)}</li>`).join('')}</ol>${topic.example ? `<h3>Пример</h3><pre>${html(topic.example)}</pre>` : ''}<h3>Ожидаемый результат</h3><p>${html(topic.result)}</p><h3>Частые ошибки и решения</h3><p>${html(topic.errors)}</p><h3>Связанные темы</h3><div class="related">${topic.related.map(related => `<button class="button secondary" data-topic="${related}" data-help="help-topic">${html(topicById(related).title)}</button>`).join('')}</div>`
  $('.help-article').scrollTop = 0; renderTopics()
}
// Every word of the query must occur in the topic (title, keywords with synonyms, or text); title hits come first.
function renderTopics() {
  const words = $('#help-search').value.trim().toLocaleLowerCase('ru').split(/\s+/).filter(Boolean)
  const text = topic => JSON.stringify(topic).toLocaleLowerCase('ru')
  const matches = topics.filter(topic => words.every(word => text(topic).includes(word)))
    .sort((a, b) => Number(words.some(w => b.title.toLocaleLowerCase('ru').includes(w) || b.keywords.includes(w))) - Number(words.some(w => a.title.toLocaleLowerCase('ru').includes(w) || a.keywords.includes(w))))
  const list = matches.length ? matches : topics.filter(topic => ['guide','troubleshooting','glossary'].includes(topic.id))
  $('#help-topics').innerHTML = `${matches.length ? '' : '<p>Совпадений нет. Попробуйте другое слово или начните с этих тем.</p>'}${list.map(topic => `<button class="topic-button ${topic.id === currentTopic ? 'active' : ''}" data-topic="${topic.id}" data-help="help-topic">${html(topic.title)}</button>`).join('')}`
}

// ---------- Tour ----------
const tourSteps = [
  { target:'#main-nav', title:'Разделы программы', text:'Обзор — проверки и отчёт; Инциденты — сбои и заметки; События — журнал; Настройки — параметры, тема, данные. Справка открывается клавишей F1.' },
  { target:'#add', title:'Новая проверка', text:'Добавьте сайт или API: выберите тип и укажите публичный HTTPS-адрес. В форме есть шаблоны. Горячая клавиша — Ctrl+N.' },
  { target:'#monitor-toolbar', title:'Поиск и фильтры', text:'Найдите проверку по названию, адресу или тегу (Ctrl+F), отфильтруйте по статусу, типу и тегу, выберите сортировку.' },
  { target:'#monitor-list', title:'Строка проверки', text:'Статус, доступность за 24 ч / 7 / 30 дней и действия: «Проверить», «Пауза», «Изменить», «История». Флажки слева — для групповых действий.' },
  { target:'#profile', title:'Рабочий и демо-профиль', text:'«Демонстрация» — безопасная песочница с синтетическими сбоями. Реальные сайты проверяются в профиле «Рабочий».' },
  { target:'#help-nav', title:'Помощь всегда рядом', text:'Наведите мышь на любой элемент — появится подсказка. F1 открывает подробную тему. Тур можно повторить из настроек или справки.' },
]
let tourIndex = -1
function startTour() { if ($('#help-dialog').open) $('#help-dialog').close(); setPage('overview'); tourIndex = 0; showTourStep() }
function showTourStep() {
  $$('.tour-target').forEach(element => element.classList.remove('tour-target'))
  const step = tourSteps[tourIndex], target = $(step.target), card = $('#tour')
  target.classList.add('tour-target'); target.scrollIntoView({ block: 'nearest' })
  $('#tour-step').textContent = `ТУР · ШАГ ${tourIndex + 1} ИЗ ${tourSteps.length}`; $('#tour-heading').textContent = step.title; $('#tour-text').textContent = step.text
  $('#tour-prev').hidden = tourIndex === 0; $('#tour-next').textContent = tourIndex === tourSteps.length - 1 ? 'Готово' : 'Далее'
  card.hidden = false
  const rect = target.getBoundingClientRect(), width = card.offsetWidth, height = card.offsetHeight
  card.style.left = `${Math.max(12, Math.min(rect.left, innerWidth - width - 12))}px`
  card.style.top = `${rect.bottom + 12 + height <= innerHeight ? rect.bottom + 12 : Math.max(12, rect.top - height - 12)}px`
  $('#tour-next').focus({ preventScroll: true })
}
function endTour(remember = true) {
  if (tourIndex < 0) return
  tourIndex = -1; $('#tour').hidden = true; $$('.tour-target').forEach(element => element.classList.remove('tour-target'))
  if (remember && state && !state.ui.tourDone) saveUi({ tourDone: true })
}

// ---------- Events ----------
$$('[data-page]').forEach(button => button.addEventListener('click', () => setPage(button.dataset.page)))
$$('[data-close]').forEach(button => button.addEventListener('click', () => button.closest('dialog').close()))
$('#add').addEventListener('click', openAdd)
$('#module-select').addEventListener('change', event => { if (editingId) { event.currentTarget.value = state.monitors.find(m => m.id === editingId).kind; toast(help['module-locked'][0]); return } moduleFields() })
$('#templates').addEventListener('click', event => { const button = event.target.closest('[data-template]'); if (button) applyTemplate(button.dataset.template) })
$('#add-form').addEventListener('submit', async event => {
  event.preventDefault(); const form = event.currentTarget
  const { kind, name, target, intervalSeconds, failureThreshold, tags, ...config } = Object.fromEntries(new FormData(form))
  for (const box of form.querySelectorAll('#module-fields input[type=checkbox]')) config[box.name] = box.checked
  const input = { kind, name, target, config, intervalSeconds, failureThreshold, tags }
  const button = $('#add-submit'); button.disabled = true
  try {
    if (editingId) await window.pulse.update(editingId, input); else await window.pulse.add(input)
    const edited = Boolean(editingId); editingId = null; form.reset(); moduleFields(); $('#add-dialog').close(); toast(edited ? 'Изменения сохранены, история сохранена' : 'Проверка создана'); await refresh(true)
  } catch (cause) { $('#add-error').textContent = cause.message } finally { button.disabled = false }
})
$('#add-dialog').addEventListener('close', () => { editingId = null })
$('#settings-form').addEventListener('submit', async event => {
  event.preventDefault(); const form = event.currentTarget, values = Object.fromEntries(new FormData(form))
  for (const key of ['intervalSeconds','failureThreshold','dailyLimit']) values[key] = Number(values[key])
  for (const key of ['windowsNotifications','aiEnabled','clearKey']) values[key] = form.elements[key].checked
  const button = form.querySelector('[type=submit]'); button.disabled = true
  try { await window.pulse.saveSettings(values); await refresh(true); fillSettings(); $('#settings-error').textContent = ''; toast('Настройки сохранены') } catch (cause) { $('#settings-error').textContent = cause.message } finally { button.disabled = false }
})
$('#ui-form').addEventListener('change', () => saveUi())
$('#ui-form').addEventListener('submit', event => event.preventDefault())
$('#sound-test').addEventListener('click', () => { state.ui.volume = Number($('#ui-form').elements.volume.value); beep() })
$('#tour-start').addEventListener('click', startTour)
$('#help-tour').addEventListener('click', startTour)
$('#tour-next').addEventListener('click', () => { if (tourIndex >= tourSteps.length - 1) endTour(); else { tourIndex++; showTourStep() } })
$('#tour-prev').addEventListener('click', () => { if (tourIndex > 0) { tourIndex--; showTourStep() } })
$('#tour-skip').addEventListener('click', () => endTour())
$('#profile').addEventListener('change', async event => { const select = event.currentTarget; select.disabled = true; try { await window.pulse.profile(select.value); lastMonitors = ''; selected.clear(); knownOpen = null; await refresh(true); if (currentPage === 'settings') { fillSettings(); fillUi() } } catch (cause) { error(cause.message) } finally { select.disabled = false } })
$('#search').addEventListener('input', event => { filters.query = event.currentTarget.value; renderMonitors(true) })
for (const [id, key] of [['#filter-status','status'],['#filter-kind','kind'],['#filter-tag','tag'],['#sort','sort']]) $(id).addEventListener('change', event => { filters[key] = event.currentTarget.value; renderMonitors(true) })
$('#select-all').addEventListener('change', event => { for (const m of visibleMonitors()) { if (event.currentTarget.checked) selected.add(m.id); else selected.delete(m.id) } renderMonitors(true) })
$('#monitor-list').addEventListener('change', event => { const box = event.target.closest('[data-select]'); if (!box) return; if (box.checked) selected.add(box.dataset.select); else selected.delete(box.dataset.select); renderBulk() })
$$('[data-bulk]').forEach(button => button.addEventListener('click', event => {
  const operation = button.dataset.bulk, ids = [...selected]
  action(event.currentTarget, async () => {
    const result = await window.pulse.bulk(ids, operation)
    toast(operation === 'run' ? `Проверено: ${result.done}${result.skipped ? `, пропущено на паузе: ${result.skipped}` : ''}` : `${operation === 'pause' ? 'На паузе' : 'Возобновлено'}: ${result.changed}`)
  })
}))
// Unavailable controls keep their hover hint but must not act.
document.addEventListener('click', event => {
  const blocked = event.target.closest('[aria-disabled="true"]')
  if (blocked) { event.preventDefault(); event.stopImmediatePropagation(); const reason = help[blocked.dataset.help]; if (reason) toast(reason[0]) }
}, true)
document.addEventListener('click', async event => {
  const topic = event.target.closest('[data-topic]'); if (topic) { showTopic(topic.dataset.topic); return }
  const button = event.target.closest('[data-operation]'); if (!button) return
  const id = button.dataset.id, operation = button.dataset.operation
  if (operation === 'history') { showHistory(id); return }
  if (operation === 'edit') { openEdit(id); return }
  if (operation === 'note') { openNote(id); return }
  if (operation === 'maintenance-remove') { await action(button, () => window.pulse.removeMaintenance(id)); return }
  await action(button, () => operation === 'ack' ? window.pulse.acknowledge(id) : window.pulse[operation](id))
})
$('#note-form').addEventListener('submit', async event => {
  event.preventDefault(); const button = event.currentTarget.querySelector('[type=submit]'); button.disabled = true
  try { await window.pulse.note(noteIncidentId, event.currentTarget.elements.text.value); $('#note-dialog').close(); toast('Заметка сохранена'); await refresh(true) } catch (cause) { $('#note-error').textContent = cause.message } finally { button.disabled = false }
})
$('#maintenance-add').addEventListener('click', openMaintenance)
$('#mw-scope').addEventListener('change', maintenanceRefs)
$('#mw-kind').addEventListener('change', maintenanceKind)
$('#maintenance-form').addEventListener('submit', async event => {
  event.preventDefault(); const form = event.currentTarget, button = form.querySelector('[type=submit]'); button.disabled = true
  const value = { scope: form.elements.scope.value, ref: form.elements.ref.value, kind: form.elements.kind.value, start: form.elements.start.value, end: form.elements.end.value,
    time: form.elements.time.value, durationMinutes: Number(form.elements.durationMinutes.value), weekdays: [...form.querySelectorAll('[name=weekdays]:checked')].map(box => Number(box.value)), note: form.elements.note.value }
  try { await window.pulse.addMaintenance(value); $('#maintenance-dialog').close(); toast('Окно обслуживания сохранено'); await refresh(true) } catch (cause) { $('#maintenance-error').textContent = cause.message } finally { button.disabled = false }
})
$('#simulate').addEventListener('click', event => action(event.currentTarget, () => window.pulse.scenario($('#scenario').value)))
$('#recover').addEventListener('click', event => action(event.currentTarget, () => window.pulse.scenario('healthy')))
$('#refresh').addEventListener('click', async () => { await refresh(true); toast('Данные обновлены') })
$('#report').addEventListener('click', event => action(event.currentTarget, async () => { await window.pulse.report(7); toast('Отчёт поставлен в очередь') }))
const saved = file => { if (file) toast(`Сохранено: ${file}`) }
$('#report-html').addEventListener('click', event => action(event.currentTarget, async () => saved(await window.pulse.exportReport())))
$('#backup').addEventListener('click', event => action(event.currentTarget, async () => saved(await window.pulse.backup())))
$('#open-data').addEventListener('click', event => action(event.currentTarget, () => window.pulse.openData()))
$('#export-monitors').addEventListener('click', event => action(event.currentTarget, async () => saved(await window.pulse.exportMonitors())))
$('#export-checks').addEventListener('click', event => action(event.currentTarget, async () => saved(await window.pulse.exportCsv('checks'))))
$('#export-incidents').addEventListener('click', event => action(event.currentTarget, async () => saved(await window.pulse.exportCsv('incidents'))))
$('#import-monitors').addEventListener('click', event => action(event.currentTarget, async () => { const preview = await window.pulse.importPreview(); if (preview) showImport(preview) }))
$('#import-apply').addEventListener('click', async event => {
  const button = event.currentTarget; button.disabled = true
  try {
    const report = await window.pulse.importApply()
    $('#import-summary').textContent = `Готово: добавлено ${report.added}, пропущено ${report.skipped}, ошибок ${report.errors}.`
    $('#import-error').textContent = report.details.join('\n'); button.hidden = true; $('#import-cancel').textContent = 'Закрыть'
    toast(`Импорт: добавлено ${report.added}, пропущено ${report.skipped}, ошибок ${report.errors}`); await refresh(true)
  } catch (cause) { $('#import-error').textContent = cause.message } finally { button.disabled = false }
})
$('#import-cancel').addEventListener('click', () => $('#import-dialog').close())
$('#import-dialog').addEventListener('close', () => { window.pulse.importCancel().catch(() => {}) })
$('#help-nav').addEventListener('click', () => openHelp())
$('#context-help').addEventListener('click', () => openHelp(pageTopic(currentPage)))
$('#about-help').addEventListener('click', () => openHelp('about'))
$('#form-help').addEventListener('click', () => openHelp(editingId ? 'edit' : moduleTopic($('#module-select').value)))
$('#help-search').addEventListener('input', renderTopics)
$('#help-back').addEventListener('click', () => showTopic(helpTrail.pop() || 'start', false))

// ---------- Hotkeys ----------
const openDialog = () => $$('dialog').find(dialog => dialog.open)
document.addEventListener('keydown', event => {
  const ctrl = event.ctrlKey && !event.altKey && !event.metaKey, key = event.key.toLowerCase()
  if (event.key === 'F1') {
    event.preventDefault()
    const source = (tipTarget && !tip.hidden ? tipTarget : document.activeElement)?.closest?.('[data-help]')?.dataset.help
    openHelp(source && help[source] ? help[source][1] : $('#add-dialog').open ? moduleTopic($('#module-select').value) : pageTopic(currentPage))
    return
  }
  if (event.key === 'Escape' && tourIndex >= 0) { event.preventDefault(); endTour(); return }
  if (ctrl && (key === 'r' || event.code === 'KeyR') || event.key === 'F5') { event.preventDefault(); refresh(true).then(() => toast('Данные обновлены')); return }
  if (ctrl && key === 'f' || ctrl && event.code === 'KeyF') {
    event.preventDefault()
    if ($('#help-dialog').open) { $('#help-search').focus(); return }
    if (openDialog()) return
    setPage('overview'); $('#search').focus(); $('#search').select(); return
  }
  if (openDialog()) return
  if (ctrl && (key === 'n' || event.code === 'KeyN')) { event.preventDefault(); openAdd(); return }
  if (ctrl && (event.key === ',' || event.code === 'Comma')) { event.preventDefault(); setPage('settings'); $('#settings-form [name=intervalSeconds]').focus() }
})

// ---------- Tooltips: delegated events survive dynamic forms and refreshed rows ----------
let tipTarget, tipTimer, suppressed = false, lastPointer = { at: 0, element: null }
const tip = $('#tooltip')
const tipDelay = () => ({ fast: 200, normal: 450, slow: 900 })[state?.ui?.tooltipDelay] ?? 450
function hideTip() { clearTimeout(tipTimer); tip.hidden = true; if (tipTarget) { const ids = (tipTarget.getAttribute('aria-describedby') || '').split(' ').filter(id => id && id !== 'tooltip'); if (ids.length) tipTarget.setAttribute('aria-describedby',ids.join(' ')); else tipTarget.removeAttribute('aria-describedby') } }
function showTip(target) {
  if (state && state.ui?.tooltips === false) return
  if (target.disabled || !help[target.dataset.help]) return
  if (tipTarget === target && !tip.hidden) return
  hideTip(); tipTarget = target; suppressed = false
  tipTimer = setTimeout(() => {
    if (!target.isConnected || suppressed) return
    ;(target.closest('dialog') || document.body).append(tip)
    tip.textContent = `${help[target.dataset.help][0]} Подробнее: F1.`
    tip.hidden = false
    // Below the element if it fits, otherwise above; never off-screen and never over the element itself.
    const rect = target.getBoundingClientRect(), width = tip.offsetWidth, height = tip.offsetHeight
    tip.style.left = `${Math.max(8,Math.min(rect.left,innerWidth-width-8))}px`
    tip.style.top = `${rect.bottom+8+height <= innerHeight ? rect.bottom+8 : Math.max(8, rect.top-height-8)}px`
    target.setAttribute('aria-describedby',`${target.getAttribute('aria-describedby') || ''} tooltip`.trim())
  }, tipDelay())
}
document.addEventListener('pointerover', event => { const target = event.target.closest('[data-help]'); if (target && !target.contains(event.relatedTarget)) showTip(target) })
document.addEventListener('pointerout', event => { if (tipTarget && !tipTarget.contains(event.relatedTarget) && document.activeElement !== tipTarget) { hideTip(); tipTarget = null } })
document.addEventListener('pointerdown', event => { lastPointer = { at: Date.now(), element: event.target }; suppressed = true; hideTip() }, true)
// Focus caused by the click itself shows no tooltip; keyboard focus and a dialog's autofocus still do.
const clickedInto = target => Date.now() - lastPointer.at < 300 && lastPointer.element instanceof Node && target.contains(lastPointer.element)
document.addEventListener('focusin', event => { const target = event.target.closest('[data-help]'); if (target && !clickedInto(target)) showTip(target) })
document.addEventListener('focusout', () => { hideTip(); tipTarget = null })
document.addEventListener('keydown', event => { if (event.key === 'Escape' && !tip.hidden) { event.preventDefault(); event.stopImmediatePropagation(); suppressed = true; hideTip() } }, true)
// Focusing a field scrolls it into view; that scroll must not cancel the field's own pending keyboard tooltip.
document.addEventListener('scroll', () => { if (!tip.hidden || tipTarget !== document.activeElement) { suppressed = true; hideTip() } }, true);window.addEventListener('resize', () => hideTip())
$$('dialog').forEach(element => element.addEventListener('close', hideTip))

$('#help-version').textContent = `СПРАВКА / ВЕРСИЯ ${window.PULSE_HELP.version}`
refresh().then(() => { if (state && !state.ui.tourDone && !openDialog()) startTour() }); setInterval(() => refresh(), 4000)
