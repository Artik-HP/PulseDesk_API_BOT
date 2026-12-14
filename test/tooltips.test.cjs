'use strict'
// Static coverage of hover hints and help. The desktop smoke test repeats the check on the live DOM in every section and dialog.
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const { createRegistry } = require('../src/modules/index.cjs')

const root = path.resolve(__dirname, '..')
const read = file => fs.readFileSync(path.join(root, file), 'utf8')
function load(file, name) { const sandbox = { window: {} }; vm.runInNewContext(read(file), sandbox); return sandbox.window[name] }
const tooltips = load('public/tooltips.js', 'PULSE_TOOLTIPS')
const help = load('public/help-data.js', 'PULSE_HELP')
const markup = read('public/desktop.html'), ui = read('public/desktop-ui.js')
const topicIds = new Set(help.topics.map(topic => topic.id))
const moduleKeys = createRegistry().list().flatMap(module => module.fields.map(field => field.key))
const statuses = Object.keys(Function(`return ${/statusLabels = (\{[^}]+\})/.exec(ui)[1]}`)())

test('every literal data-help in markup and script has a tooltip text', () => {
  const literals = [...`${markup}\n${ui}`.matchAll(/data-help="([^"$]+)"/g)].map(match => match[1])
  assert.ok(literals.length > 80)
  assert.deepEqual([...new Set(literals.filter(key => !tooltips[key]))], [])
})

test('every tooltip key is used: literally, through setAvailability/dataset, as a module field or a status', () => {
  const used = key => markup.includes(`data-help="${key}"`) || ui.includes(`'${key}'`) || ui.includes(`"${key}"`)
    || moduleKeys.includes(key) || key.startsWith('status-') && statuses.includes(key.slice(7))
  assert.deepEqual(Object.keys(tooltips).filter(key => !used(key)), [])
})

test('every module field of every check type has a tooltip, including fields added in 0.3.0', () => {
  assert.deepEqual(moduleKeys.filter(key => !tooltips[key]), [])
  for (const key of ['expectedStatus', 'method', 'followRedirects', 'mode']) assert.ok(moduleKeys.includes(key), key)
})

test('tooltip texts are short, plain, point to an existing help topic and contain no secrets or paths', () => {
  for (const [key, [text, topic]] of Object.entries(tooltips)) {
    assert.ok(topicIds.has(topic), `${key} → ${topic}`)
    assert.ok(text.length >= 20 && text.length <= 220, `${key}: ${text.length}`)
    assert.ok((text.match(/[.!?](\s|$)/g) || []).length <= 2, `${key}: не больше двух предложений`)
    assert.doesNotMatch(text, /sk-or-[\w-]{8,}|[A-Z]:\\|\/Users\/|AppData/, key)
  }
  for (const key of ['add-demo', 'run-paused', 'bulk-empty', 'import-apply-demo', 'import-apply-empty', 'module-locked']) assert.match(tooltips[key][0], /недоступн|нельзя/, key)
  assert.match(tooltips['clear-key'][0], /Внимание/)
})

test('help 0.3.0 has the required guides, a full structure in every topic and valid links', () => {
  assert.match(help.version, /^0\.3\.0 /)
  for (const id of ['whats-new', 'guide', 'hotkeys', 'interface', 'examples', 'edit', 'filters', 'tags', 'intervals', 'uptime', 'transfer', 'csv', 'notes', 'maintenance', 'appearance', 'sound', 'tray', 'tour', 'html-report', 'templates']) assert.ok(topicIds.has(id), id)
  assert.equal(topicIds.size, help.topics.length)
  for (const topic of help.topics) {
    for (const field of ['title', 'keywords', 'intro', 'example', 'result', 'errors']) assert.ok(typeof topic[field] === 'string' && topic[field].length > 10, `${topic.id}.${field}`)
    assert.ok(topic.steps.length >= 2, `${topic.id}.steps`)
    assert.ok(topic.related.length >= 2 && topic.related.every(id => topicIds.has(id)), `${topic.id}.related`)
  }
  const hotkeys = help.topics.find(topic => topic.id === 'hotkeys').table.flat().join(' ')
  for (const key of ['Ctrl+N', 'Ctrl+F', 'Ctrl+R', 'F5', 'Ctrl+,', 'F1', 'Esc']) assert.ok(hotkeys.includes(key), key)
  assert.match(help.topics.find(topic => topic.id === 'guide').steps.join(' '), /Установка.*Первая проверка.*статусов.*инцидент.*Отчёт.*Резервная копия/s)
  assert.ok(help.topics.find(topic => topic.id === 'examples').steps.length >= 4)
  assert.match(help.topics.find(topic => topic.id === 'tray').result, /пока процесс/)
})

test('help search finds topics by everyday synonyms', () => {
  const search = query => help.topics.filter(topic => query.toLocaleLowerCase('ru').split(/\s+/).every(word => JSON.stringify(topic).toLocaleLowerCase('ru').includes(word))).map(topic => topic.id)
  for (const [query, id] of [['не работает', 'troubleshooting'], ['ошибка', 'troubleshooting'], ['красный', 'incidents'], ['тёмная', 'appearance'], ['excel', 'csv'], ['ночью', 'maintenance'], ['перенос', 'transfer']]) assert.ok(search(query).includes(id), `${query} → ${id}`)
})

test('stale 0.2.0 statements are gone from help and the about text names 0.3.0', () => {
  const all = JSON.stringify(help)
  assert.doesNotMatch(all, /Редактор и удаление правил в этой версии не поставлены|ограничены 720|Скрытого трея/)
  assert.match(help.topics.find(topic => topic.id === 'about').intro, /0\.3\.0/)
})
