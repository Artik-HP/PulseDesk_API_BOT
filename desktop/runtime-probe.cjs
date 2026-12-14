'use strict'
const { app } = require('electron')
const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
app.whenReady().then(async () => {
  const { DatabaseSync, backup } = require('node:sqlite')
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'PulseDesk SQLite проба '))
  const file = path.join(directory, 'probe.sqlite')
  let db = new DatabaseSync(file)
  db.exec('PRAGMA journal_mode=WAL; CREATE TABLE probe(value TEXT); BEGIN IMMEDIATE; INSERT INTO probe VALUES (\'Проверено\'); COMMIT;')
  await backup(db, path.join(directory, 'backup.sqlite'))
  db.close(); db = new DatabaseSync(file)
  if (db.prepare('SELECT value FROM probe').get().value !== 'Проверено') throw new Error('SQLite reopen failed')
  db.close()
  const result = { ok: true, versions: process.versions, arch: process.arch, directory }
  fs.writeFileSync(path.join(process.cwd(), 'artifacts/local/windows-20261118/runtime-probe.json'), JSON.stringify(result, null, 2))
  app.quit()
}).catch(error => { console.error(error); app.exit(1) })
