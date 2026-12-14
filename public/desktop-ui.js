'use strict'
const $ = selector => document.querySelector(selector)
const html = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' })[c])
let state, currentPage = 'overview', refreshTask = null, currentTopic = 'start', helpTrail = [], toastTimer, lastMonitors = ''
const topics = window.PULSE_HELP.topics
const topicById = id => topics.find(topic => topic.id === id) || topics[0]
const help = {
  overview: ['Проверки и выборочная статистика. Откройте строку для истории; процент успехов относится к сохранённым измерениям.', 'reports'],
  incidents: ['Продолжающиеся и завершённые сбои. Подтвердите работу оператором; успешное измерение закрывает инцидент.', 'incidents'],
  events: ['Местная история открытия, подтверждения и восстановления. Статус Windows не доказывает, что человек увидел сигнал.', 'events'],
  settings: ['Параметры мониторинга, уведомления и AI. После сохранения backend перезапускается с новыми значениями.', 'settings'],
  help: ['Открыть подробную офлайн-справку. F1 открывает тему текущего поля; незавершённая форма сохраняется.', 'map'],
  profile: ['Рабочий профиль использует реальные сайты. Демонстрация имеет отдельную базу и синтетические ответы без платного AI.', 'demo'],
  add: ['Создать правило мониторинга. Выберите тип, публичный HTTPS-адрес и параметры. В demo добавление недоступно.', 'start'],
  'metric-up': ['Активные проверки со статусом «В норме». До подтверждения повторным сбоем статус может оставаться прежним; читайте последнюю сводку.', 'reports'],
  'metric-success': ['Доля успешных сохранённых checks в выборке до 48 на правило. Это не непрерывный SLA; сон и закрытие программы не измеряются.', 'reports'],
  'metric-latency': ['Среднее конечных значений отклика в последних измерениях, в миллисекундах. Ошибка без измеренного времени сюда не входит.', 'reports'],
  'metric-incidents': ['Число открытых инцидентов. «Беру в работу» подтверждает оператора, успех проверки закрывает проблему.', 'incidents'],
  scenario: ['Выберите синтетический сбой. Он меняет только demo-ответы, сохраняя рабочие данные.', 'demo'],
  simulate: ['Выполнить достаточно неудачных demo-измерений для порога и открыть инцидент. Реальная сеть не вызывается.', 'demo'],
  recover: ['Вернуть синтетические сервисы в норму и проверить восстановление. Реальные сайты эта кнопка не исправляет.', 'demo'],
  refresh: ['Обновить отображение сохранённых данных. Новые сетевые измерения запускает расписание или «Проверить».', 'reports'],
  report: ['Поставить семидневный отчёт в фоновую очередь. Без AI работает шаблон; при включённой модели возможен платный запрос.', 'reports'],
  interval: ['30–86400 секунд, стандартно 60. Применяется к новым правилам; интервалы уже созданных сохраняются.', 'settings'],
  threshold: ['1–10 неудачных измерений подряд до открытия инцидента, стандартно 2. Успех сбрасывает счётчик.', 'incidents'],
  timezone: ['IANA-часовой пояс, например Europe/Kyiv. Меняет отображение времени, а не системные часы.', 'settings'],
  notifications: ['Разрешить будущие системные сигналы Windows. История остаётся в приложении при отключении или ошибке ОС.', 'events'],
  'ai-enabled': ['Явно включает платные запросы OpenRouter. Передаются фрагменты страниц и данные мониторинга; в demo AI всегда выключен.', 'ai'],
  model: ['Идентификатор provider/model. Проверьте доступность и тариф у OpenRouter; наличие имени не доказывает доступность модели.', 'ai'],
  'ai-limit': ['Дневной предел количества запросов, 1–5000. Он не гарантирует фиксированную сумму расходов.', 'ai'],
  'api-key': ['Новый ключ OpenRouter sk-or-… . Пустое поле сохраняет прежний ключ. Он не показывается обратно и не попадает в подсказки.', 'ai'],
  'clear-key': ['При сохранении удалить прежний ключ из базы и сеанса. Для включённого AI одновременно нужен новый ключ.', 'ai'],
  'save-settings': ['Проверить и сохранить параметры. Backend перезапустится; текущие задачи завершатся или отменятся штатно.', 'settings'],
  backup: ['Создать согласованную SQLite-копию текущего профиля с учётом WAL. Выберите новый файл; существующий не перезаписывается.', 'data'],
  'open-data': ['Открыть только пользовательскую папку PulseDesk. Не заменяйте БД и её журналы при работающей программе.', 'data'],
  about: ['Версия, данные и безопасная диагностика. Не публикуйте ключи, БД, backup или рабочий env.', 'about'],
  close: ['Закрыть это окно и вернуться к работе. Закрытие формы не создаёт правило.', 'map'],
  module: ['Тип определяет условия и поля проверки. После смены типа заполните соответствующие параметры.', 'checks'],
  name: ['Понятное имя правила, от 1 до 70 символов. Оно появится в списке, событиях и инцидентах.', 'checks'],
  target: ['Полный публичный HTTPS:443 без пароля, query и #. Локальные и служебные IP блокируются.', 'security'],
  maxLatencyMs: ['Полный отклик в мс: целое 100–10000. Пусто означает отсутствие порога; превышение — неудача. Timeout задаёт другой предел.', 'http'],
  text: ['Точная фраза до 160 символов с учётом регистра в серверном ответе. JavaScript страницы не выполняется.', 'content'],
  warningDays: ['Целое 1–90 дней, стандартно 14. Равенство или меньше порога даёт неуспех.', 'tls'],
  pointer: ['JSON-путь через /, например /items/0/ready. Массив начинается с 0; / в имени кодируется ~1, а ~ — ~0.', 'json'],
  expected: ['JSON-scalar до 256 символов. Строка: "ok"; число/boolean/null: 0, false, null без кавычек. Типы сравниваются строго.', 'json'],
  expectation: ['Условие для модели, 5–300 символов. Без включённого AI смысл не проверяется даже при доступной странице.', 'ai'],
  'form-help': ['Открыть тему выбранного типа без потери полей формы. Крестик справки вернёт к заполнению.', 'checks'],
  create: ['Проверить поля и сохранить правило. При ошибке введённые значения останутся в форме.', 'start'],
  'help-close': ['Вернуться из справки к прежнему разделу или форме с сохранёнными полями и фокусом.', 'map'],
  'help-search': ['Поиск по заголовкам, содержанию и синонимам. Пустой запрос показывает оглавление.', 'map'],
  'help-back': ['Предыдущая открытая тема. История переходов сохраняется до закрытия окна.', 'map'],
  'help-topic': ['Открыть выбранную локальную статью с примерами и решениями проблем. Сеть не нужна.', 'map'],
  run: ['Выполнить внеплановое измерение по тем же условиям. Это не команда исправления сайта; на паузе запуск недоступен.', 'checks'],
  pause: ['Прекратить запланированные проверки, сохранив правило и историю. Уже начатое измерение может завершиться.', 'checks'],
  resume: ['Вернуть правило в расписание. Следующая доступная итерация выполнит проверку.', 'checks'],
  history: ['Последние до 48 измерений и график отклика. Полные сохранённые checks ограничены 720 на правило.', 'reports'],
  ack: ['Зафиксировать, что оператор взял проблему в работу. Инцидент остаётся открыт до успешной проверки.', 'incidents'],
  'monitor-row': ['Правило, последний результат и действия. Для AI читайте сводку: доступность не подтверждает смысл.', 'checks'],
  'incident-row': ['События одного продолжающегося сбоя: открытие, подтверждение, восстановление. Даты указаны в выбранном часовом поясе.', 'incidents'],
  'event-row': ['Канал и результат обработки сигнала. Местное событие сохраняется даже при ошибке Windows; прочтение человеком неизвестно.', 'events'],
  chart: ['Отклик последних измерений в миллисекундах. Отсутствующие значения не являются нулевой задержкой.', 'reports'],
}
window.PULSE_TOOLTIP_REGISTRY = help
const moduleTopic = kind => ({ http:'http', content:'content', tls:'tls', json:'json', 'ai-page':'ai' })[kind] || 'checks'
function date(value) { return value ? new Intl.DateTimeFormat('ru', { day:'2-digit', month:'short', hour:'2-digit', minute:'2-digit', second:'2-digit', timeZone: state?.settings.timezone || 'Europe/Kyiv' }).format(value) : '—' }
function toast(text) { clearTimeout(toastTimer); $('#toast').textContent = text; $('#toast').hidden = false; toastTimer = setTimeout(() => { $('#toast').hidden = true }, 5000) }
function error(text) { $('#error').textContent = text || ''; $('#error').hidden = !text }
async function action(button, work) {
  const locked = [...new Set([button, ...document.querySelectorAll('[data-operation]')])].map(element => ({ element, disabled: element.disabled }))
  locked.forEach(({ element }) => { element.disabled = true })
  try { await work(); await refresh(true); return true } catch (cause) { error(cause.message); return false }
  finally { locked.forEach(({ element, disabled }) => { if (element.isConnected) element.disabled = disabled }) }
}
function setPage(page) {
  currentPage = page
  const labels = { overview:['Контрольная комната','Состояние сайтов и API — в одном окне.','Обзор'], incidents:['Инциденты','От первого сбоя до восстановления.','Инциденты'], events:['События','История хранится локально, независимо от каналов уведомлений.','События'], settings:['Настройки','Параметры, данные и необязательные интеграции.','Настройки'] }
  const label = labels[page] || labels.overview
  $('#page-title').textContent = label[0]; $('#page-subtitle').textContent = label[1]; $('#breadcrumb').textContent = label[2]
  document.querySelectorAll('[data-view]').forEach(element => { element.hidden = element.dataset.view !== page })
  document.querySelectorAll('[data-page]').forEach(element => element.classList.toggle('selected', element.dataset.page === page))
}
function render(force = false) {
  const demo = state.profile === 'demo'
  $('#profile').value = state.profile; $('#demo-banner').hidden = !demo; $('#demo-panel').hidden = !demo; $('#add').disabled = demo
  $('#status').textContent = '● Мониторинг работает'; $('#app-version').textContent = `PulseDesk ${state.version}`; $('#about-version').textContent = `PulseDesk Windows ${state.version} · Справка ${window.PULSE_HELP.version}`
  $('#metric-up').textContent = `${state.metrics.up} / ${state.metrics.active}`
  $('#metric-success').textContent = state.metrics.uptime === null ? '—' : `${state.metrics.uptime}%`
  $('#sample-count').textContent = `${state.metrics.samples} сохранённых измерений`
  $('#metric-latency').textContent = state.metrics.averageLatency === null ? '—' : `${state.metrics.averageLatency} мс`
  $('#metric-incidents').textContent = state.metrics.openIncidents; $('#incident-badge').textContent = state.metrics.openIncidents; $('#monitor-count').textContent = state.monitors.length
  $('#data-path').textContent = state.dataPath; $('#updated').textContent = `Обновлено ${date(state.timestamp)}`
  const monitorKey = JSON.stringify(state.monitors)
  if ((force || monitorKey !== lastMonitors) && (force || !$('#monitor-list').contains(document.activeElement))) {
    const focused = $('#monitor-list').contains(document.activeElement) ? { id: document.activeElement.dataset.id, operation: document.activeElement.dataset.operation } : null
    hideTip()
    lastMonitors = monitorKey
    $('#monitor-list').innerHTML = state.monitors.length ? state.monitors.map(m => {
      const status = !m.enabled ? 'Пауза' : m.status === 'up' ? 'В норме' : m.status === 'down' ? 'Сбой' : 'Ожидание'
      const icon = { http:'⌁', content:'▣', tls:'♧', json:'{}', 'ai-page':'✦' }[m.kind]
      return `<div class="monitor-row" data-help="monitor-row"><span class="monitor-icon">${icon}</span><div><strong class="monitor-name">${html(m.name)}</strong><div class="monitor-target">${html(m.target)} · ${m.interval_seconds} сек</div><div class="summary">${html(m.summary || 'Ожидается первое измерение')}</div></div><span class="pill ${!m.enabled ? 'neutral' : m.status === 'down' ? 'bad' : ''}">${status}</span><div class="row-actions"><button class="button secondary" data-operation="run" data-id="${html(m.id)}" data-help="run" ${!m.enabled ? 'disabled' : ''}>Проверить</button><button class="button secondary" data-operation="${m.enabled ? 'pause' : 'resume'}" data-id="${html(m.id)}" data-help="${m.enabled ? 'pause' : 'resume'}">${m.enabled ? 'Пауза' : 'Возобновить'}</button><button class="button secondary" data-operation="history" data-id="${html(m.id)}" data-help="history">История</button></div></div>`
    }).join('') : '<div class="empty"><strong>Возьмите первый сервис на радар</strong>Нажмите «Добавить проверку» или выберите «Демонстрация», чтобы познакомиться с приложением.</div>'
    if (focused?.id) {
      const operation = focused.operation === 'pause' ? 'resume' : focused.operation === 'resume' ? 'pause' : focused.operation
      const replacement = $(`[data-id="${CSS.escape(focused.id)}"][data-operation="${focused.operation}"]`) || $(`[data-id="${CSS.escape(focused.id)}"][data-operation="${operation}"]`)
      replacement?.focus({ preventScroll: true })
    }
  }
  if (!$('#incident-list').contains(document.activeElement) || force) $('#incident-list').innerHTML = state.incidents.length ? state.incidents.map(i => `<article class="event-row" data-help="incident-row"><div><strong>${html(i.monitor_name)}</strong> <span class="pill ${i.resolved_at ? '' : 'bad'}">${i.resolved_at ? 'Восстановлено' : 'Открыт'}</span><p>${html(i.summary)}</p><small>Открыт: ${date(i.opened_at)}${i.acknowledged_at ? ` · Принят: ${date(i.acknowledged_at)}` : ''}${i.resolved_at ? ` · Восстановлен: ${date(i.resolved_at)}` : ''}</small></div>${!i.resolved_at && !i.acknowledged_at ? `<button class="button secondary" data-operation="ack" data-id="${html(i.id)}" data-help="ack">Беру в работу</button>` : ''}</article>`).join('') : '<div class="empty"><strong>Пока без инцидентов</strong>Подтверждённые повторными измерениями сбои появятся здесь.</div>'
  const eventNames = { opened:'Открыт инцидент', resolved:'Восстановление', acknowledged:'Беру в работу' }, windows = { pending:'Ожидает обработки', disabled:'Выключены', accepted:'Принято ОС', failed:'Ошибка ОС', local:'Местная отметка' }
  $('#event-list').innerHTML = state.events.length ? state.events.map(e => `<article class="event-row" data-help="event-row"><div><strong>${html(eventNames[e.kind] || e.kind)} · ${html(e.payload.monitorName)}</strong><p>${html(e.payload.summary)}</p><span class="pill neutral">Windows: ${html(windows[e.windows_state] || e.windows_state)}</span></div><time>${date(e.created_at)}</time></article>`).join('') : '<div class="empty"><strong>Событий пока нет</strong>Открытие, подтверждение и восстановление сохраняются здесь.</div>'
  $('#ai-status').textContent = state.ai.enabled ? `AI включён · ${state.ai.model} · запросов сегодня ${state.ai.usage.calls} / ${state.ai.limit}` : 'AI выключен · смысл не проверяется · доступен отчёт по шаблону'
  if (state.ai.lastReport) $('#report-text').textContent = state.ai.lastReport.text
  if (!$('#module-select').options.length) { $('#module-select').innerHTML = state.modules.map(m => `<option value="${m.id}">${html(m.title)}</option>`).join(''); moduleFields() }
}
async function refresh(force = false) {
  if (refreshTask) { await refreshTask; if (force) return refresh(true); return }
  refreshTask = (async () => {
    try { state = await window.pulse.overview(); render(force); error('') } catch (cause) { $('#status').textContent = 'Ожидание backend'; if (!state) error(cause.message) }
  })()
  try { await refreshTask } finally { refreshTask = null }
}
function moduleFields() {
  const module = state.modules.find(m => m.id === $('#module-select').value)
  $('#module-fields').innerHTML = module.fields.map(field => `<label>${html(field.label)}<input name="${html(field.key)}" type="${field.type === 'number' ? 'number' : 'text'}" ${field.required ? 'required' : ''} maxlength="1000" placeholder="${html(field.placeholder)}" data-help="${field.key}"></label><p class="field-note">${html(help[field.key]?.[0] || module.description)}</p>`).join('')
}
function fillSettings() {
  const form = $('#settings-form')
  for (const [key,value] of Object.entries(state.settings)) {
    const element = form.elements.namedItem(key)
    if (element) { if (element.type === 'checkbox') element.checked = value; else element.value = value }
  }
  form.elements.apiKey.value = ''; form.elements.clearKey.checked = false
  $('#key-status').textContent = `${state.settings.hasKey ? 'Ключ сохранён или доступен в сеансе.' : 'Ключ не задан.'} ${state.settings.secureStorage ? 'Защищённое хранение Windows доступно.' : 'Защищённое хранение недоступно: новый ключ только на время сеанса.'}`
}
function showHistory(id) {
  const m = state.monitors.find(item => item.id === id)
  $('#history-title').textContent = m.name
  const points = m.history.filter(item => Number.isFinite(item.latency_ms))
  const max = Math.max(1, ...points.map(item => item.latency_ms))
  const poly = points.map((p,i) => `${i * 700 / Math.max(1,points.length-1)},${105-p.latency_ms/max*90}`).join(' ')
  $('#history-content').innerHTML = `<p>${html(m.target)} · последние ${m.history.length} измерений</p>${points.length ? `<svg viewBox="0 0 700 120" role="img" aria-label="График отклика в миллисекундах" data-help="chart" tabindex="0"><polyline points="${poly}" fill="none" stroke="#43866a" stroke-width="2"/></svg>` : ''}${m.history.slice().reverse().map(h => `<div class="history-row"><time>${date(h.checked_at)}</time><span>${h.healthy ? '✓' : 'ϟ'} ${html(h.summary)}</span><span>${h.latency_ms === null ? '—' : `${h.latency_ms} мс`}</span></div>`).join('') || '<p>Измерений пока нет.</p>'}`
  $('#history-dialog').showModal()
}
function openHelp(id = 'start') { if (!$('#help-dialog').open) $('#help-dialog').showModal(); showTopic(id, false); $('#help-search').value = ''; renderTopics() }
function showTopic(id, remember = true) {
  if (remember && currentTopic !== id) helpTrail.push(currentTopic)
  const topic = topicById(id); currentTopic = topic.id
  $('#help-content').innerHTML = `<h1>${html(topic.title)}</h1><p>${html(topic.intro)}</p><h3>Шаги</h3><ol>${topic.steps.map(step => `<li>${html(step)}</li>`).join('')}</ol>${topic.example ? `<h3>Заполненный пример</h3><pre>${html(topic.example)}</pre>` : ''}<h3>Ожидаемый результат</h3><p>${html(topic.result)}</p><h3>Ошибки и исправление</h3><p>${html(topic.errors)}</p><h3>Связанные темы</h3><div class="related">${topic.related.map(related => `<button class="button secondary" data-topic="${related}" data-help="help-topic">${html(topicById(related).title)}</button>`).join('')}</div>`
  $('.help-article').scrollTop = 0; renderTopics()
}
function renderTopics() {
  const query = $('#help-search').value.trim().toLocaleLowerCase('ru')
  const matches = topics.filter(topic => JSON.stringify(topic).toLocaleLowerCase('ru').includes(query))
  const list = matches.length ? matches : topics.filter(topic => ['start','troubleshooting','glossary'].includes(topic.id))
  $('#help-topics').innerHTML = `${matches.length ? '' : '<p>Совпадений нет. Попробуйте другое слово или начните с этих тем.</p>'}${list.map(topic => `<button class="topic-button ${topic.id === currentTopic ? 'active' : ''}" data-topic="${topic.id}" data-help="help-topic">${html(topic.title)}</button>`).join('')}`
}
document.querySelectorAll('[data-page]').forEach(button => button.addEventListener('click', () => { setPage(button.dataset.page); if (currentPage === 'settings' && state) fillSettings() }))
document.querySelectorAll('[data-close]').forEach(button => button.addEventListener('click', () => button.closest('dialog').close()))
$('#add').addEventListener('click', () => { $('#add-error').textContent = ''; $('#add-dialog').showModal() })
$('#module-select').addEventListener('change', moduleFields)
$('#add-form').addEventListener('submit', async event => {
  event.preventDefault(); const form = event.currentTarget; const values = Object.fromEntries(new FormData(form)); const { kind,name,target,...config } = values
  const button = form.querySelector('[type=submit]'); button.disabled = true
  try { await window.pulse.add({ kind,name,target,config }); form.reset(); moduleFields(); $('#add-dialog').close(); toast('Проверка создана'); await refresh(true) } catch (cause) { $('#add-error').textContent = cause.message } finally { button.disabled = false }
})
$('#settings-form').addEventListener('submit', async event => {
  event.preventDefault(); const form = event.currentTarget, values = Object.fromEntries(new FormData(form))
  for (const key of ['intervalSeconds','failureThreshold','dailyLimit']) values[key] = Number(values[key])
  for (const key of ['windowsNotifications','aiEnabled','clearKey']) values[key] = form.elements[key].checked
  const button = form.querySelector('[type=submit]'); button.disabled = true
  try { await window.pulse.saveSettings(values); await refresh(true); fillSettings(); $('#settings-error').textContent = ''; toast('Настройки сохранены') } catch (cause) { $('#settings-error').textContent = cause.message } finally { button.disabled = false }
})
$('#profile').addEventListener('change', async event => { const select = event.currentTarget; select.disabled = true; try { await window.pulse.profile(select.value); lastMonitors = ''; await refresh(true); if (currentPage === 'settings') fillSettings() } catch (cause) { error(cause.message) } finally { select.disabled = false } })
document.addEventListener('click', async event => {
  const topic = event.target.closest('[data-topic]'); if (topic) { showTopic(topic.dataset.topic); return }
  const button = event.target.closest('[data-operation]'); if (!button) return
  const id = button.dataset.id, operation = button.dataset.operation
  if (operation === 'history') { showHistory(id); return }
  await action(button, () => operation === 'ack' ? window.pulse.acknowledge(id) : window.pulse[operation](id))
})
$('#simulate').addEventListener('click', event => action(event.currentTarget, () => window.pulse.scenario($('#scenario').value)))
$('#recover').addEventListener('click', event => action(event.currentTarget, () => window.pulse.scenario('healthy')))
$('#refresh').addEventListener('click', () => refresh(true))
$('#report').addEventListener('click', event => action(event.currentTarget, async () => { await window.pulse.report(7); toast('Отчёт поставлен в очередь') }))
$('#backup').addEventListener('click', event => action(event.currentTarget, async () => { const file = await window.pulse.backup(); if (file) toast(`Копия сохранена: ${file}`) }))
$('#open-data').addEventListener('click', event => action(event.currentTarget, () => window.pulse.openData()))
$('#help-nav').addEventListener('click', () => openHelp())
$('#context-help').addEventListener('click', () => openHelp({ overview:'reports', incidents:'incidents', events:'events', settings:'settings' }[currentPage]))
$('#about-help').addEventListener('click', () => openHelp('about'))
$('#form-help').addEventListener('click', () => openHelp(moduleTopic($('#module-select').value)))
$('#help-search').addEventListener('input', renderTopics)
$('#help-back').addEventListener('click', () => showTopic(helpTrail.pop() || 'start', false))
document.addEventListener('keydown', event => {
  if (event.key === 'F1') { event.preventDefault(); const key = document.activeElement.closest('[data-help]')?.dataset.help; openHelp(key ? help[key]?.[1] : $('#add-dialog').open ? moduleTopic($('#module-select').value) : { overview:'start',incidents:'incidents',events:'events',settings:'settings' }[currentPage]) }
})
// Delegated tooltip events survive dynamic forms and refreshed rows.
let tipTarget, tipTimer, suppressed = false
const tip = $('#tooltip')
function hideTip() { clearTimeout(tipTimer); tip.hidden = true; if (tipTarget) { const ids = (tipTarget.getAttribute('aria-describedby') || '').split(' ').filter(id => id && id !== 'tooltip'); if (ids.length) tipTarget.setAttribute('aria-describedby',ids.join(' ')); else tipTarget.removeAttribute('aria-describedby') } }
function showTip(target) {
  if (target.disabled || !help[target.dataset.help]) return
  if (tipTarget === target && !tip.hidden) return
  hideTip(); tipTarget = target; suppressed = false
  tipTimer = setTimeout(() => {
    if (!target.isConnected || suppressed) return
    ;(target.closest('dialog') || document.body).append(tip)
    tip.textContent = `${help[target.dataset.help][0]} Подробнее: F1.`
    tip.hidden = false
    const rect = target.getBoundingClientRect(), width = tip.offsetWidth, height = tip.offsetHeight
    tip.style.left = `${Math.max(8,Math.min(rect.left,innerWidth-width-8))}px`
    tip.style.top = `${Math.max(8,rect.bottom+8+height <= innerHeight ? rect.bottom+8 : rect.top-height-8)}px`
    target.setAttribute('aria-describedby',`${target.getAttribute('aria-describedby') || ''} tooltip`.trim())
  }, 450)
}
document.addEventListener('pointerover', event => { const target = event.target.closest('[data-help]'); if (target && !target.contains(event.relatedTarget)) showTip(target) })
document.addEventListener('pointerout', event => { if (tipTarget && !tipTarget.contains(event.relatedTarget) && document.activeElement !== tipTarget) { hideTip(); tipTarget = null } })
document.addEventListener('focusin', event => { const target = event.target.closest('[data-help]'); if (target) showTip(target) })
document.addEventListener('focusout', () => { hideTip(); tipTarget = null })
document.addEventListener('keydown', event => { if (event.key === 'Escape' && !tip.hidden) { event.preventDefault(); event.stopImmediatePropagation(); suppressed = true; hideTip() } }, true)
function repositionTip() {
  const target = tipTarget
  if (target && target === document.activeElement && !suppressed) { hideTip(); showTip(target) } else hideTip()
}
document.addEventListener('scroll', repositionTip, true); window.addEventListener('resize', repositionTip)
document.querySelectorAll('dialog').forEach(element => element.addEventListener('close', hideTip))
refresh(); setInterval(() => refresh(), 4000)
