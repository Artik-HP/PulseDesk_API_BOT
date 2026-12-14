'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const os = require('node:os')
const path = require('node:path')
const { DatabaseSync, backup } = require('node:sqlite')
const { createHash } = require('node:crypto')
const { DesktopService, defaults, validateSettings, copyDatabase } = require('../desktop/service.cjs')
const { Store } = require('../src/core/store.cjs')
async function setup(t, notify = async () => {}) {
  const data = await fs.mkdtemp(path.join(os.tmpdir(), 'PulseDesk тест '))
  const service = new DesktopService({ root: path.resolve(__dirname, '..'), data, notify, secrets: { available: () => true, encrypt: value => Buffer.from(value).toString('base64'), decrypt: value => Buffer.from(value,'base64').toString() } })
  t.after(async () => { await service.stop(); await fs.rm(data, { recursive:true, force:true }) })
  await service.start()
  return service
}
test('desktop starts without Telegram, HTTP listener, environment key or AI client', async t => {
  const s = await setup(t), a = s.application
  assert.equal(a.server,null); assert.equal(a.bot,null); assert.equal(a.telegram,null); assert.equal(a.ai.enabled,false)
  assert.equal(a.runtime.pollTask,null); assert.equal(a.runtime.config.mode,'desktop')
  assert.equal(s.settings().hasKey,false)
})
test('desktop events are atomic, deduplicated, survive reopen and are independent of failed OS signal', async t => {
  const s = await setup(t, async () => { throw new Error('OS blocked') }), a=s.application
  a.runtime.config.windowsNotifications = true
  let healthy = false
  a.monitoring.transport = { http: async () => ({ status: healthy ? 200 : 503, text:'ok',latencyMs:12 }) }
  const m = a.monitoring.add({kind:'http',name:'Test',target:'https://example.com',config:{}})
  await a.monitoring.run(m.id); await a.monitoring.run(m.id); await a.monitoring.run(m.id)
  assert.equal(a.store.events().length,1); assert.equal(a.store.incidents().length,1)
  await a.notifications.drain()
  assert.equal(a.store.events()[0].windows_state,'failed')
  assert.equal(a.store.acknowledge(a.store.incidents()[0].id,'tester'),true)
  assert.equal(a.store.acknowledge(a.store.incidents()[0].id,'tester'),false)
  assert.equal(a.store.incidents()[0].resolved_at,null)
  healthy=true; await a.monitoring.run(m.id); await a.monitoring.run(m.id)
  assert.equal(a.store.events().length,3); assert.equal(a.store.deliveries().length,0)
  await s.stop(); await s.start()
  assert.equal(s.application.store.events().length,3)
})
test('desktop demo and live are isolated, demo has five types and no fake subscriber or model', async t => {
  const s = await setup(t)
  s.application.monitoring.add({kind:'http',name:'Keep',target:'https://example.com',config:{}})
  s.application.store.db.prepare('UPDATE monitors SET enabled=0').run()
  await s.stop(); await s.start('demo')
  assert.equal(s.application.store.listMonitors().length,5)
  assert.deepEqual(s.application.store.subscribers(),[])
  assert.equal(s.application.ai.enabled,false)
  await s.scenario('outage'); assert.equal(s.application.store.incidents().length,1)
  await s.scenario('healthy'); assert.ok(s.application.store.incidents()[0].resolved_at)
  await s.stop(); await s.start('live')
  assert.equal(s.application.store.listMonitors()[0].name,'Keep')
  assert.equal(s.application.store.events().length,0)
})
test('settings validate before mutation and secrets are excluded from returned settings/overview', async t => {
  const s = await setup(t)
  assert.throws(() => validateSettings({...defaults,intervalSeconds:0}))
  const before=s.settings()
  await assert.rejects(s.saveSettings({...defaults,intervalSeconds:0}))
  assert.deepEqual(s.settings(),before)
  const key='sk-or-'+ 'x'.repeat(32)
  await s.saveSettings({...defaults,intervalSeconds:90,apiKey:key})
  assert.equal(s.settings().intervalSeconds,90)
  assert.equal(JSON.stringify(s.overview()).includes(key),false)
  await s.saveSettings({...defaults,clearKey:true})
  assert.equal(s.settings().hasKey,false)
})
test('settings cannot activate paid AI in demo and cannot enable live AI without a key', async t => {
  const s = await setup(t)
  await assert.rejects(s.saveSettings({...defaults,aiEnabled:true}),/ключ/)
  await s.stop(); await s.start('demo')
  await assert.rejects(s.saveSettings({...defaults,aiEnabled:true,apiKey:'sk-or-'+ 'x'.repeat(32)}),/demo/)
  assert.equal(s.application.ai.enabled,false)
})
test('desktop preserves old Telegram subscriptions and queued deliveries without trying to send', async t => {
  const s=await setup(t), a=s.application
  a.store.subscribe('42'); a.store.enqueueMessage('42','keep','message',{text:'keep'})
  await s.stop(); await s.start()
  await s.application.notifications.drain()
  assert.deepEqual(s.application.store.subscribers(),['42'])
  assert.equal(s.application.store.deliveries()[0].state,'pending')
})
test('migration 2 to 3 keeps a consistent backup, preserves data and rejects newer schema before writing', async t => {
  const s=await setup(t); await s.stop()
  const file=path.join(s.data,'pulsedesk-live.sqlite')
  let db=new DatabaseSync(file)
  db.exec('DROP TABLE local_events; DELETE FROM migrations WHERE version=3;')
  db.close()
  await s.start()
  const backups=await fs.readdir(path.join(s.data,'backups')); assert.equal(backups.length,1)
  db=new DatabaseSync(path.join(s.data,'backups',backups[0]),{readOnly:true})
  assert.equal(db.prepare('SELECT MAX(version) AS v FROM migrations').get().v,2); db.close()
  await s.stop(); db=new DatabaseSync(file); db.exec('INSERT INTO migrations VALUES(99,0)'); db.close()
  const digest=async()=>createHash('sha256').update(await fs.readFile(file)).digest('hex')
  const before=await digest(); assert.throws(()=>new Store(file),/новой/); assert.equal(await digest(),before)
})
test('consistent backup restores persisted state and refuses an existing destination', async t => {
  const s=await setup(t), destination=path.join(s.data,'backup.sqlite')
  s.application.store.setSetting('sentinel',{value:0})
  await copyDatabase(s.application.runtime.config.database,destination)
  const restored=new Store(destination)
  assert.deepEqual(restored.getSetting('sentinel'),{value:0}); restored.close()
  const before=await fs.readFile(destination)
  await assert.rejects(copyDatabase(s.application.runtime.config.database,destination),/EEXIST/)
  assert.deepEqual(await fs.readFile(destination),before)
})
test('stop waits for a cancelled manual probe and a competing lease cannot start a scheduler', async t => {
  const s=await setup(t), a=s.application
  const competitor=new Store(a.runtime.config.database)
  assert.equal(competitor.claimLease('other'),false); competitor.close()
  let entered
  const started=new Promise(resolve=>{entered=resolve})
  a.monitoring.transport={http:(_target,{signal})=>new Promise((_resolve,reject)=>{entered();signal.addEventListener('abort',()=>reject(new Error('cancelled')),{once:true})})}
  const m=a.monitoring.add({kind:'http',name:'Cancel',target:'https://example.com',config:{}})
  const task=a.monitoring.run(m.id); await started; await s.stop(); await task
  await s.start(); assert.equal(s.application.store.history(m.id).length,0)
})
