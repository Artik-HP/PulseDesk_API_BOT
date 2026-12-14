'use strict'

// Maintenance windows silence incidents for a monitor or a tag. Wall-clock values use the settings timezone,
// so "every night 02:00–03:00" follows the operator's clock rather than UTC.
const WEEK_MINUTES = 7 * 1440
const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']

function localParts(now, timezone) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: timezone, weekday: 'short', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' })
    .formatToParts(now).map(part => [part.type, part.value]))
  return { weekday: WEEKDAYS.indexOf(parts.weekday) + 1, minute: Number(parts.hour) * 60 + Number(parts.minute),
    utcGuess: Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day), Number(parts.hour), Number(parts.minute), Number(parts.second)) }
}

// Converts "YYYY-MM-DDTHH:mm" read as a wall clock in the timezone into epoch milliseconds (two passes settle DST edges).
function zonedTimeToEpoch(value, timezone) {
  const match = typeof value === 'string' && /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(value)
  if (!match) throw new Error('Дата и время: формат ГГГГ-ММ-ДДTЧЧ:ММ')
  const wall = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]), Number(match[4]), Number(match[5]))
  if (!Number.isFinite(wall)) throw new Error('Некорректная дата')
  let epoch = wall
  for (let pass = 0; pass < 2; pass++) epoch = wall - (localParts(epoch, timezone).utcGuess - epoch)
  return epoch
}

function parseClock(value) {
  const match = typeof value === 'string' && /^([01]\d|2[0-3]):([0-5]\d)$/.exec(value)
  if (!match) throw new Error('Время начала: ЧЧ:ММ, например 02:00')
  return Number(match[1]) * 60 + Number(match[2])
}

function validateWindow(input, { timezone, now = Date.now(), monitors = [], tags = [] } = {}) {
  if (!input || typeof input !== 'object') throw new Error('Нужно описание окна обслуживания')
  const scope = input.scope
  if (scope !== 'monitor' && scope !== 'tag') throw new Error('Окно применяется к проверке или тегу')
  if (scope === 'monitor' && !monitors.some(monitor => monitor.id === input.ref)) throw new Error('Проверка для окна не найдена')
  if (scope === 'tag' && !tags.includes(input.ref)) throw new Error('Такого тега нет ни у одной проверки')
  const note = typeof input.note === 'string' ? input.note.trim().slice(0, 120) : ''
  if (input.kind === 'once') {
    const startsAt = zonedTimeToEpoch(input.start, timezone), endsAt = zonedTimeToEpoch(input.end, timezone)
    if (endsAt <= startsAt) throw new Error('Окончание окна должно быть позже начала')
    if (endsAt - startsAt > 30 * 86400000) throw new Error('Разовое окно: не длиннее 30 дней')
    if (endsAt <= now) throw new Error('Это окно уже закончилось: укажите будущее время')
    return { scope, ref: input.ref, kind: 'once', startsAt, endsAt, note }
  }
  if (input.kind === 'weekly') {
    const startMinute = parseClock(input.time)
    const durationMinutes = Number(input.durationMinutes)
    if (!Number.isInteger(durationMinutes) || durationMinutes < 5 || durationMinutes > 1440) throw new Error('Длительность: целое число минут от 5 до 1440')
    const weekdays = [...new Set(input.weekdays || [])].map(Number).sort()
    if (!weekdays.length || weekdays.some(day => !Number.isInteger(day) || day < 1 || day > 7)) throw new Error('Выберите хотя бы один день недели')
    return { scope, ref: input.ref, kind: 'weekly', startMinute, durationMinutes, weekdays, note }
  }
  throw new Error('Тип окна: разово или по расписанию')
}

function isWindowActive(window, now, timezone) {
  if (window.kind === 'once') return window.starts_at <= now && now < window.ends_at
  const local = localParts(now, timezone)
  const minuteOfWeek = (local.weekday - 1) * 1440 + local.minute
  // A window may cross midnight or the Sunday→Monday boundary, so distances wrap around the week.
  return window.weekdays.some(day => (minuteOfWeek - ((day - 1) * 1440 + window.start_minute) + WEEK_MINUTES) % WEEK_MINUTES < window.duration_minutes)
}

function activeWindow(monitor, windows, now, timezone) {
  return windows.find(window => (window.scope === 'monitor' ? window.ref === monitor.id : monitor.tags.includes(window.ref)) && isWindowActive(window, now, timezone)) || null
}

function describeWindow(window, timezone) {
  const clock = minute => `${String(Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}`
  if (window.kind === 'once') {
    const format = new Intl.DateTimeFormat('ru', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: timezone })
    return `разово: ${format.format(window.starts_at)} — ${format.format(window.ends_at)}`
  }
  const names = ['пн', 'вт', 'ср', 'чт', 'пт', 'сб', 'вс']
  const days = window.weekdays.length === 7 ? 'ежедневно' : window.weekdays.map(day => names[day - 1]).join(', ')
  return `${days} с ${clock(window.start_minute)}, ${window.duration_minutes} мин.`
}

module.exports = { validateWindow, isWindowActive, activeWindow, describeWindow, zonedTimeToEpoch, localParts }
