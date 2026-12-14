'use strict'

const { DatabaseSync } = require('node:sqlite')
const { randomUUID } = require('node:crypto')
const { mkdirSync, existsSync } = require('node:fs')
const path = require('node:path')

const SCHEMA_VERSION = 4
const RAW_CHECKS_PER_MONITOR = 3000
// Bucket upper bounds (ms) for an approximate p95 over days whose raw checks were already trimmed.
const LATENCY_BUCKETS = [50, 100, 150, 200, 300, 400, 500, 750, 1000, 1500, 2000, 3000, 5000, 7500, 10000, Infinity]

class Store {
  constructor(file = ':memory:') {
    if (file !== ':memory:' && existsSync(file)) {
      const probe = new DatabaseSync(file, { readOnly: true })
      try {
        if (probe.prepare("SELECT name FROM sqlite_master WHERE name='migrations'").get()) {
          const version = probe.prepare('SELECT MAX(version) AS version FROM migrations').get().version
          if (version > SCHEMA_VERSION) throw new Error('База создана более новой версией PulseDesk. Используйте совместимую версию; оригинал не изменён.')
        }
      } finally { probe.close() }
    }
    if (file !== ':memory:') mkdirSync(path.dirname(file), { recursive: true })
    this.db = new DatabaseSync(file)
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS migrations(version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS monitors(
        id TEXT PRIMARY KEY, kind TEXT NOT NULL, name TEXT NOT NULL, target TEXT NOT NULL,
        config TEXT NOT NULL DEFAULT '{}', interval_seconds INTEGER NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1, status TEXT NOT NULL DEFAULT 'unknown', failures INTEGER NOT NULL DEFAULT 0,
        last_checked INTEGER, next_due INTEGER NOT NULL DEFAULT 0, latency_ms INTEGER, summary TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS monitor_identity ON monitors(kind, target, config);
      CREATE TABLE IF NOT EXISTS checks(
        id INTEGER PRIMARY KEY, monitor_id TEXT NOT NULL REFERENCES monitors(id) ON DELETE CASCADE,
        checked_at INTEGER NOT NULL, healthy INTEGER NOT NULL, latency_ms INTEGER, summary TEXT NOT NULL, meta TEXT NOT NULL DEFAULT '{}'
      );
      CREATE INDEX IF NOT EXISTS checks_by_monitor ON checks(monitor_id, id DESC);
      CREATE TABLE IF NOT EXISTS incidents(
        id TEXT PRIMARY KEY, monitor_id TEXT NOT NULL REFERENCES monitors(id), opened_at INTEGER NOT NULL,
        resolved_at INTEGER, acknowledged_at INTEGER, acknowledged_by TEXT, summary TEXT NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS one_open_incident ON incidents(monitor_id) WHERE resolved_at IS NULL;
      CREATE TABLE IF NOT EXISTS subscribers(chat_id TEXT PRIMARY KEY, created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS outbox(
        id TEXT PRIMARY KEY, dedupe_key TEXT NOT NULL UNIQUE, chat_id TEXT NOT NULL, kind TEXT NOT NULL, payload TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0, next_attempt INTEGER NOT NULL,
        locked_at INTEGER, sent_at INTEGER, last_error TEXT, created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS delivery_queue ON outbox(state, next_attempt);
      CREATE TABLE IF NOT EXISTS telegram_updates(
        update_id INTEGER PRIMARY KEY, payload TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS demo_messages(id INTEGER PRIMARY KEY, direction TEXT NOT NULL, text TEXT NOT NULL, created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS leases(name TEXT PRIMARY KEY, owner TEXT NOT NULL, expires_at INTEGER NOT NULL);
    `)
    this.db.prepare('INSERT OR IGNORE INTO migrations VALUES (1, ?)').run(Date.now())
    this.migrate(2, `ALTER TABLE incidents ADD COLUMN analysis TEXT;
      CREATE TABLE daily_stats(
        monitor_id TEXT NOT NULL REFERENCES monitors(id) ON DELETE CASCADE, day TEXT NOT NULL,
        checks INTEGER NOT NULL DEFAULT 0, ok INTEGER NOT NULL DEFAULT 0,
        latency_sum INTEGER NOT NULL DEFAULT 0, latency_count INTEGER NOT NULL DEFAULT 0, latency_max INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY(monitor_id, day)
      );
      CREATE TABLE ai_jobs(
        id TEXT PRIMARY KEY, dedupe_key TEXT NOT NULL UNIQUE, kind TEXT NOT NULL, payload TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0, next_attempt INTEGER NOT NULL,
        locked_at INTEGER, result TEXT, error TEXT, created_at INTEGER NOT NULL, finished_at INTEGER
      );
      CREATE INDEX ai_queue ON ai_jobs(state, next_attempt);
      CREATE TABLE ai_usage(day TEXT PRIMARY KEY, calls INTEGER NOT NULL DEFAULT 0, prompt_tokens INTEGER NOT NULL DEFAULT 0,
        completion_tokens INTEGER NOT NULL DEFAULT 0, cost REAL NOT NULL DEFAULT 0, skipped INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE ai_cache(key TEXT PRIMARY KEY, value TEXT NOT NULL, created_at INTEGER NOT NULL);
    `)
    this.migrate(3, `CREATE TABLE local_events(
      id TEXT PRIMARY KEY, dedupe_key TEXT NOT NULL UNIQUE, incident_id TEXT NOT NULL,
      kind TEXT NOT NULL, payload TEXT NOT NULL, created_at INTEGER NOT NULL,
      windows_state TEXT NOT NULL DEFAULT 'pending', windows_error TEXT
    );`)
    // 0.3.0: per-monitor threshold and tags, maintenance marks, latency histogram, operator notes, maintenance windows.
    // Only additive changes: a 0.2.0 database keeps every row, and the desktop service backs the file up first.
    this.migrate(4, `ALTER TABLE monitors ADD COLUMN failure_threshold INTEGER;
      ALTER TABLE monitors ADD COLUMN tags TEXT NOT NULL DEFAULT '[]';
      ALTER TABLE checks ADD COLUMN maintenance INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE daily_stats ADD COLUMN maintenance INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE daily_stats ADD COLUMN latency_hist TEXT NOT NULL DEFAULT '[]';
      CREATE INDEX checks_by_time ON checks(monitor_id, checked_at);
      CREATE TABLE incident_notes(
        id TEXT PRIMARY KEY, incident_id TEXT NOT NULL REFERENCES incidents(id) ON DELETE CASCADE,
        text TEXT NOT NULL, author TEXT NOT NULL, created_at INTEGER NOT NULL
      );
      CREATE INDEX notes_by_incident ON incident_notes(incident_id, created_at);
      CREATE TABLE maintenance_windows(
        id TEXT PRIMARY KEY, scope TEXT NOT NULL, ref TEXT NOT NULL, kind TEXT NOT NULL,
        starts_at INTEGER, ends_at INTEGER, start_minute INTEGER, duration_minutes INTEGER, weekdays TEXT NOT NULL DEFAULT '[]',
        note TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL
      );`)
  }

  migrate(version, sql) {
    if (this.db.prepare('SELECT 1 FROM migrations WHERE version=?').get(version)) return
    this.transaction(() => { this.db.exec(sql); this.db.prepare('INSERT INTO migrations VALUES (?, ?)').run(version, Date.now()) })
  }
  transaction(fn) {
    this.db.exec('BEGIN IMMEDIATE')
    try { const value = fn(); this.db.exec('COMMIT'); return value } catch (error) { this.db.exec('ROLLBACK'); throw error }
  }
  close() { this.db.close() }
  getSetting(key, fallback = null) { const row = this.db.prepare('SELECT value FROM settings WHERE key=?').get(key); return row ? JSON.parse(row.value) : fallback }
  setSetting(key, value) { this.db.prepare('INSERT INTO settings VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, JSON.stringify(value)) }
  listMonitors() { return this.db.prepare('SELECT * FROM monitors ORDER BY created_at, rowid').all().map(monitorRow) }
  getMonitor(id) { const row = this.db.prepare('SELECT * FROM monitors WHERE id=?').get(id); return row ? monitorRow(row) : undefined }
  addMonitor(input, now = Date.now()) {
    const id = input.id || randomUUID()
    this.db.prepare('INSERT INTO monitors(id,kind,name,target,config,interval_seconds,failure_threshold,tags,enabled,created_at) VALUES (?,?,?,?,?,?,?,?,?,?)')
      .run(id, input.kind, input.name, input.target, JSON.stringify(input.config || {}), input.intervalSeconds, input.failureThreshold ?? null,
        JSON.stringify(input.tags || []), input.enabled === false ? 0 : 1, now)
    return this.getMonitor(id)
  }
  // Editing keeps the id, so checks, daily stats and incidents stay attached to the monitor.
  updateMonitor(id, input) {
    const changed = this.db.prepare('UPDATE monitors SET name=?, target=?, config=?, interval_seconds=?, failure_threshold=?, tags=?, failures=0, next_due=0 WHERE id=?')
      .run(input.name, input.target, JSON.stringify(input.config || {}), input.intervalSeconds, input.failureThreshold ?? null, JSON.stringify(input.tags || []), id).changes
    if (!changed) throw new Error('Проверка не найдена')
    return this.getMonitor(id)
  }
  setEnabled(id, enabled) { return this.db.prepare('UPDATE monitors SET enabled=?, next_due=0 WHERE id=?').run(Number(enabled), id).changes > 0 }
  setEnabledMany(ids, enabled) { return this.transaction(() => ids.reduce((count, id) => count + Number(this.setEnabled(id, enabled)), 0)) }
  subscribe(chatId) { this.db.prepare('INSERT OR IGNORE INTO subscribers VALUES (?,?)').run(String(chatId), Date.now()) }
  unsubscribe(chatId) {
    this.transaction(() => {
      this.db.prepare('DELETE FROM subscribers WHERE chat_id=?').run(String(chatId))
      this.db.prepare("UPDATE outbox SET state='cancelled' WHERE chat_id=? AND state IN ('pending','sending')").run(String(chatId))
    })
  }
  queue(kind, incident, monitor, now) {
    const payload = JSON.stringify({ incidentId: incident.id, monitorName: monitor.name, summary: incident.summary, openedAt: incident.opened_at, resolvedAt: incident.resolved_at || null })
    this.db.prepare('INSERT OR IGNORE INTO local_events(id,dedupe_key,incident_id,kind,payload,created_at) VALUES(?,?,?,?,?,?)')
      .run(randomUUID(), `${incident.id}:${kind}`, incident.id, kind, payload, now)
    const insert = this.db.prepare('INSERT OR IGNORE INTO outbox(id,dedupe_key,chat_id,kind,payload,next_attempt,created_at) VALUES(?,?,?,?,?,?,?)')
    for (const { chat_id } of this.db.prepare('SELECT chat_id FROM subscribers').all()) {
      insert.run(randomUUID(), `${incident.id}:${kind}:${chat_id}`, chat_id, kind, payload, now, now)
    }
  }
  recordCheck(id, result, threshold, now = Date.now(), { maintenance = false } = {}) {
    return this.transaction(() => {
      const monitor = this.getMonitor(id)
      if (!monitor) throw new Error('Проверка не найдена')
      const limit = monitor.failure_threshold ?? threshold
      // During maintenance a failure is stored, but it neither counts toward the threshold nor opens an incident.
      const muted = maintenance && !result.healthy
      const failures = result.healthy ? 0 : muted ? monitor.failures : monitor.failures + 1
      const status = result.healthy ? 'up' : muted ? monitor.status : (failures >= limit ? 'down' : monitor.status)
      this.db.prepare('INSERT INTO checks(monitor_id,checked_at,healthy,latency_ms,summary,meta,maintenance) VALUES(?,?,?,?,?,?,?)')
        .run(id, now, Number(result.healthy), result.latencyMs ?? null, result.summary.slice(0, 500), JSON.stringify(result.meta || {}), Number(maintenance))
      this.db.prepare('UPDATE monitors SET status=?, failures=?, last_checked=?, next_due=?, latency_ms=?, summary=? WHERE id=?')
        .run(status, failures, now, now + monitor.interval_seconds * 1000, result.latencyMs ?? null, result.summary.slice(0, 500), id)
      this.recordDaily(id, result, maintenance, now)
      let incident = this.db.prepare('SELECT * FROM incidents WHERE monitor_id=? AND resolved_at IS NULL').get(id)
      let transition = null
      if (!result.healthy && !muted && failures >= limit && !incident) {
        incident = { id: randomUUID(), monitor_id: id, opened_at: now, summary: result.summary.slice(0, 500) }
        this.db.prepare('INSERT INTO incidents(id,monitor_id,opened_at,summary) VALUES(?,?,?,?)').run(incident.id, id, now, incident.summary)
        this.queue('opened', incident, monitor, now)
        transition = 'opened'
      } else if (result.healthy && incident) {
        this.db.prepare('UPDATE incidents SET resolved_at=? WHERE id=?').run(now, incident.id)
        incident.resolved_at = now
        this.queue('resolved', incident, monitor, now)
        transition = 'resolved'
      }
      // 3000 raw checks cover a full day even at the minimum 30-second interval.
      this.db.prepare('DELETE FROM checks WHERE monitor_id=? AND id NOT IN (SELECT id FROM checks WHERE monitor_id=? ORDER BY id DESC LIMIT ?)').run(id, id, RAW_CHECKS_PER_MONITOR)
      return { monitor: this.getMonitor(id), incident, transition }
    })
  }
  recordDaily(id, result, maintenance, now) {
    const day = new Date(now).toISOString().slice(0, 10)
    // Maintenance checks are counted apart so planned work does not lower availability.
    if (maintenance) {
      this.db.prepare('INSERT INTO daily_stats(monitor_id,day,maintenance) VALUES(?,?,1) ON CONFLICT(monitor_id,day) DO UPDATE SET maintenance=maintenance+1').run(id, day)
      return
    }
    const latency = Number.isFinite(result.latencyMs) ? Math.round(result.latencyMs) : null
    const row = this.db.prepare('SELECT latency_hist FROM daily_stats WHERE monitor_id=? AND day=?').get(id, day)
    const hist = row ? JSON.parse(row.latency_hist) : []
    if (latency !== null) { const bucket = LATENCY_BUCKETS.findIndex(edge => latency <= edge); hist[bucket] = (hist[bucket] || 0) + 1 }
    this.db.prepare(`INSERT INTO daily_stats(monitor_id,day,checks,ok,latency_sum,latency_count,latency_max,latency_hist) VALUES(?,?,1,?,?,?,?,?)
      ON CONFLICT(monitor_id,day) DO UPDATE SET checks=checks+1, ok=ok+excluded.ok, latency_sum=latency_sum+excluded.latency_sum,
      latency_count=latency_count+excluded.latency_count, latency_max=MAX(latency_max,excluded.latency_max), latency_hist=excluded.latency_hist`)
      .run(id, day, Number(result.healthy), latency ?? 0, latency === null ? 0 : 1, latency ?? 0, JSON.stringify(Array.from(hist, value => value || 0)))
  }
  // Last 24 h come from raw checks (exact p95); 7 and 30 days from daily rollups by UTC day (p95 by histogram bucket).
  uptime(id, now = Date.now()) {
    const monitor = this.getMonitor(id)
    if (!monitor) return null
    const age = Math.max(1, now - monitor.created_at)
    const raw = this.db.prepare('SELECT healthy, latency_ms FROM checks WHERE monitor_id=? AND checked_at>? AND maintenance=0').all(id, now - 86400000)
    const latencies = raw.map(check => check.latency_ms).filter(Number.isFinite).sort((a, b) => a - b)
    const periods = {
      day: summarize(raw.length, raw.filter(check => check.healthy).length, latencies.reduce((sum, n) => sum + n, 0), latencies.length,
        latencies.length ? latencies[Math.ceil(latencies.length * 0.95) - 1] : null, false, coverage(raw.length, monitor.interval_seconds, Math.min(86400000, age))),
    }
    for (const [key, days] of [['week', 7], ['month', 30]]) {
      const from = new Date(now - (days - 1) * 86400000).toISOString().slice(0, 10)
      const rows = this.db.prepare('SELECT checks, ok, latency_sum, latency_count, latency_hist FROM daily_stats WHERE monitor_id=? AND day>=?').all(id, from)
      const hist = []
      for (const row of rows) JSON.parse(row.latency_hist).forEach((count, index) => { hist[index] = (hist[index] || 0) + count })
      const checks = rows.reduce((sum, row) => sum + row.checks, 0)
      periods[key] = summarize(checks, rows.reduce((sum, row) => sum + row.ok, 0), rows.reduce((sum, row) => sum + row.latency_sum, 0),
        rows.reduce((sum, row) => sum + row.latency_count, 0), histogramP95(hist), true, coverage(checks, monitor.interval_seconds, Math.min(days * 86400000, age)))
    }
    return periods
  }
  addIncidentNote(incidentId, text, author = 'оператор', now = Date.now()) {
    if (typeof text !== 'string' || !text.trim() || text.trim().length > 500) throw new Error('Заметка: от 1 до 500 символов')
    if (!this.db.prepare('SELECT 1 FROM incidents WHERE id=?').get(incidentId)) throw new Error('Инцидент не найден')
    const note = { id: randomUUID(), incident_id: incidentId, text: text.trim(), author: String(author).slice(0, 80), created_at: now }
    this.db.prepare('INSERT INTO incident_notes(id,incident_id,text,author,created_at) VALUES(?,?,?,?,?)').run(note.id, note.incident_id, note.text, note.author, note.created_at)
    return note
  }
  incidentNotes(incidentId) { return this.db.prepare('SELECT * FROM incident_notes WHERE incident_id=? ORDER BY created_at, rowid').all(incidentId) }
  maintenanceWindows() { return this.db.prepare('SELECT * FROM maintenance_windows ORDER BY created_at, rowid').all().map(row => ({ ...row, weekdays: JSON.parse(row.weekdays) })) }
  addMaintenanceWindow(window, now = Date.now()) {
    const id = randomUUID()
    this.db.prepare('INSERT INTO maintenance_windows(id,scope,ref,kind,starts_at,ends_at,start_minute,duration_minutes,weekdays,note,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)')
      .run(id, window.scope, window.ref, window.kind, window.startsAt ?? null, window.endsAt ?? null, window.startMinute ?? null, window.durationMinutes ?? null,
        JSON.stringify(window.weekdays || []), window.note || '', now)
    return this.maintenanceWindows().find(item => item.id === id)
  }
  removeMaintenanceWindow(id) { return this.db.prepare('DELETE FROM maintenance_windows WHERE id=?').run(id).changes > 0 }
  allChecks() {
    return this.db.prepare('SELECT c.checked_at, c.healthy, c.latency_ms, c.summary, c.maintenance, m.name, m.kind, m.target FROM checks c JOIN monitors m ON m.id=c.monitor_id ORDER BY c.checked_at, c.id').all()
  }
  acknowledge(id, actor, now = Date.now()) {
    return this.transaction(() => {
      const changed = this.db.prepare('UPDATE incidents SET acknowledged_at=?, acknowledged_by=? WHERE id=? AND resolved_at IS NULL AND acknowledged_at IS NULL').run(now, String(actor).slice(0, 80), id).changes > 0
      if (changed) {
        const incident = this.getIncident(id)
        this.db.prepare('INSERT OR IGNORE INTO local_events(id,dedupe_key,incident_id,kind,payload,created_at,windows_state) VALUES(?,?,?,?,?,?,?)')
          .run(randomUUID(), `${id}:acknowledged`, id, 'acknowledged', JSON.stringify({ incidentId: id, monitorName: incident.monitor_name, summary: 'Оператор взял инцидент в работу' }), now, 'local')
      }
      return changed
    })
  }
  events(limit = 200) { return this.db.prepare('SELECT * FROM local_events ORDER BY created_at DESC,rowid DESC LIMIT ?').all(limit).map(row => ({ ...row, payload: JSON.parse(row.payload) })) }
  incidents(limit = 60) { return this.db.prepare('SELECT i.*,m.name AS monitor_name,m.kind FROM incidents i JOIN monitors m ON m.id=i.monitor_id ORDER BY (i.resolved_at IS NOT NULL),i.opened_at DESC LIMIT ?').all(limit).map(incidentRow) }
  getIncident(id) { const row = this.db.prepare('SELECT i.*,m.name AS monitor_name,m.kind FROM incidents i JOIN monitors m ON m.id=i.monitor_id WHERE i.id=?').get(id); return row ? incidentRow(row) : null }
  incidentsSince(from) { return this.db.prepare('SELECT i.*,m.name AS monitor_name,m.kind FROM incidents i JOIN monitors m ON m.id=i.monitor_id WHERE i.opened_at>=? OR i.resolved_at IS NULL OR i.resolved_at>=? ORDER BY i.opened_at').all(from, from).map(incidentRow) }
  setIncidentAnalysis(id, analysis) { this.db.prepare('UPDATE incidents SET analysis=? WHERE id=?').run(JSON.stringify(analysis), id) }
  dailyStats(fromDay, toDay) {
    return this.db.prepare('SELECT monitor_id, SUM(checks) AS checks, SUM(ok) AS ok, SUM(latency_sum) AS latency_sum, SUM(latency_count) AS latency_count, MAX(latency_max) AS latency_max FROM daily_stats WHERE day BETWEEN ? AND ? GROUP BY monitor_id').all(fromDay, toDay)
  }
  subscribers() { return this.db.prepare('SELECT chat_id FROM subscribers ORDER BY created_at').all().map(row => row.chat_id) }
  enqueueMessage(chatId, dedupeKey, kind, payload, now = Date.now()) {
    return this.db.prepare('INSERT OR IGNORE INTO outbox(id,dedupe_key,chat_id,kind,payload,next_attempt,created_at) VALUES(?,?,?,?,?,?,?)')
      .run(randomUUID(), dedupeKey, String(chatId), kind, JSON.stringify(payload), now, now).changes > 0
  }
  broadcast(kind, dedupeBase, payload, now = Date.now()) { for (const chatId of this.subscribers()) this.enqueueMessage(chatId, `${dedupeBase}:${chatId}`, kind, payload, now) }
  enqueueAiJob(kind, dedupeKey, payload, now = Date.now()) {
    return this.db.prepare('INSERT OR IGNORE INTO ai_jobs(id,dedupe_key,kind,payload,next_attempt,created_at) VALUES(?,?,?,?,?,?)')
      .run(randomUUID(), dedupeKey, kind, JSON.stringify(payload), now, now).changes > 0
  }
  claimAiJob(now = Date.now()) {
    return this.transaction(() => {
      const job = this.db.prepare("SELECT * FROM ai_jobs WHERE (state='pending' AND next_attempt<=?) OR (state='running' AND locked_at<?) ORDER BY created_at LIMIT 1").get(now, now - 180000)
      if (!job) return null
      this.db.prepare("UPDATE ai_jobs SET state='running', attempts=attempts+1, locked_at=? WHERE id=?").run(now, job.id)
      return { ...job, attempts: job.attempts + 1, payload: JSON.parse(job.payload) }
    })
  }
  finishAiJob(id, result, now = Date.now()) { this.db.prepare("UPDATE ai_jobs SET state='done', result=?, error=NULL, finished_at=? WHERE id=?").run(JSON.stringify(result ?? null), now, id) }
  skipAiJob(id, code, now = Date.now()) { this.db.prepare("UPDATE ai_jobs SET state='skipped', error=?, finished_at=? WHERE id=?").run(String(code).slice(0, 60), now, id) }
  failAiJob(job, code, now = Date.now()) {
    this.db.prepare('UPDATE ai_jobs SET state=?, next_attempt=?, error=?, finished_at=? WHERE id=?')
      .run(job.attempts >= 3 ? 'failed' : 'pending', now + 30000 * 2 ** job.attempts, String(code).slice(0, 60), job.attempts >= 3 ? now : null, job.id)
  }
  releaseAiJob(id) { this.db.prepare("UPDATE ai_jobs SET state='pending', attempts=MAX(0,attempts-1), locked_at=NULL WHERE id=? AND state='running'").run(id) }
  aiJobs(limit = 12) {
    return this.db.prepare('SELECT id,kind,payload,state,attempts,result,error,created_at,finished_at FROM ai_jobs ORDER BY created_at DESC LIMIT ?').all(limit)
      .map(row => ({ ...row, payload: JSON.parse(row.payload), result: row.result ? JSON.parse(row.result) : null }))
  }
  aiUsage(day) { return this.db.prepare('SELECT * FROM ai_usage WHERE day=?').get(day) || { day, calls: 0, prompt_tokens: 0, completion_tokens: 0, cost: 0, skipped: 0 } }
  recordAiUsage(day, usage) {
    this.db.prepare(`INSERT INTO ai_usage(day,calls,prompt_tokens,completion_tokens,cost) VALUES(?,1,?,?,?) ON CONFLICT(day) DO UPDATE SET
      calls=calls+1, prompt_tokens=prompt_tokens+excluded.prompt_tokens, completion_tokens=completion_tokens+excluded.completion_tokens, cost=cost+excluded.cost`)
      .run(day, usage.prompt || 0, usage.completion || 0, usage.cost || 0)
  }
  recordAiSkip(day) { this.db.prepare('INSERT INTO ai_usage(day,skipped) VALUES(?,1) ON CONFLICT(day) DO UPDATE SET skipped=skipped+1').run(day) }
  aiCacheGet(key) { const row = this.db.prepare('SELECT value FROM ai_cache WHERE key=?').get(key); return row ? JSON.parse(row.value) : null }
  aiCacheSet(key, value, now = Date.now()) { this.db.prepare('INSERT INTO ai_cache VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, created_at=excluded.created_at').run(key, JSON.stringify(value), now) }
  history(id, limit = 48) { return this.db.prepare('SELECT checked_at,healthy,latency_ms,summary,maintenance FROM checks WHERE monitor_id=? ORDER BY id DESC LIMIT ?').all(id, limit).reverse() }
  claimDelivery(now = Date.now()) {
    return this.transaction(() => {
      const item = this.db.prepare("SELECT * FROM outbox WHERE (state='pending' AND next_attempt<=?) OR (state='sending' AND locked_at<?) ORDER BY created_at LIMIT 1").get(now, now - 60000)
      if (!item) return null
      this.db.prepare("UPDATE outbox SET state='sending', attempts=attempts+1, locked_at=? WHERE id=?").run(now, item.id)
      return { ...item, attempts: item.attempts + 1, payload: JSON.parse(item.payload) }
    })
  }
  finishDelivery(id, now = Date.now()) { this.db.prepare("UPDATE outbox SET state='sent', sent_at=?, last_error=NULL WHERE id=?").run(now, id) }
  failDelivery(item, errorCode, retrySeconds = 0, now = Date.now()) {
    const delay = Math.max(retrySeconds * 1000, Math.min(300000, 1000 * 2 ** item.attempts))
    this.db.prepare('UPDATE outbox SET state=?, next_attempt=?, last_error=? WHERE id=?')
      .run(item.attempts >= 5 ? 'dead' : 'pending', now + delay, String(errorCode).slice(0, 120), item.id)
  }
  deliveries(limit = 30) { return this.db.prepare('SELECT id,kind,payload,state,attempts,created_at,sent_at,last_error FROM outbox ORDER BY created_at DESC LIMIT ?').all(limit).map(row => ({ ...row, payload: JSON.parse(row.payload) })) }
  retryDelivery(id, now = Date.now()) { return this.db.prepare("UPDATE outbox SET state='pending', attempts=0, next_attempt=?, last_error=NULL WHERE id=? AND state='dead'").run(now, id).changes > 0 }
  acceptUpdate(update, now = Date.now()) {
    if (!Number.isSafeInteger(update.update_id) || update.update_id < 0) return false
    const result = this.db.prepare('INSERT OR IGNORE INTO telegram_updates(update_id,payload,created_at) VALUES(?,?,?)').run(update.update_id, JSON.stringify(update), now)
    return result.changes > 0
  }
  nextUpdate() { const row = this.db.prepare("SELECT * FROM telegram_updates WHERE state='pending' AND attempts<3 ORDER BY update_id LIMIT 1").get(); return row ? JSON.parse(row.payload) : null }
  finishUpdate(id) { this.db.prepare("UPDATE telegram_updates SET state='done' WHERE update_id=?").run(id) }
  failUpdate(id) { this.db.prepare('UPDATE telegram_updates SET attempts=attempts+1 WHERE update_id=?').run(id) }
  offset() { return (this.db.prepare('SELECT MAX(update_id) AS last FROM telegram_updates').get().last ?? -1) + 1 }
  addDemoMessage(direction, text) {
    this.db.prepare('INSERT INTO demo_messages(direction,text,created_at) VALUES(?,?,?)').run(direction, text, Date.now())
    this.db.exec('DELETE FROM demo_messages WHERE id NOT IN (SELECT id FROM demo_messages ORDER BY id DESC LIMIT 60)')
  }
  demoMessages() { return this.db.prepare('SELECT * FROM demo_messages ORDER BY id').all() }
  claimLease(owner, now = Date.now()) {
    return this.transaction(() => {
      const current = this.db.prepare("SELECT * FROM leases WHERE name='runtime'").get()
      if (current && current.owner !== owner && current.expires_at > now) return false
      this.db.prepare("INSERT INTO leases VALUES('runtime',?,?) ON CONFLICT(name) DO UPDATE SET owner=excluded.owner,expires_at=excluded.expires_at").run(owner, now + 60000)
      return true
    })
  }
  releaseLease(owner) { this.db.prepare("DELETE FROM leases WHERE name='runtime' AND owner=?").run(owner) }
  maintenance(now = Date.now()) {
    const cutoff = now - 30 * 86400000
    this.db.prepare("DELETE FROM telegram_updates WHERE created_at<? AND (state='done' OR attempts>=3)").run(cutoff)
    this.db.prepare("DELETE FROM outbox WHERE created_at<? AND state IN ('sent','cancelled')").run(cutoff)
    this.db.prepare('DELETE FROM incidents WHERE resolved_at<?').run(cutoff)
    this.db.prepare("DELETE FROM ai_jobs WHERE created_at<? AND state IN ('done','failed','skipped')").run(cutoff)
    this.db.prepare('DELETE FROM ai_cache WHERE created_at<?').run(cutoff)
    const statsCutoff = new Date(now - 120 * 86400000).toISOString().slice(0, 10)
    this.db.prepare('DELETE FROM daily_stats WHERE day<?').run(statsCutoff)
    this.db.prepare('DELETE FROM ai_usage WHERE day<?').run(statsCutoff)
  }
}

function incidentRow(row) { return { ...row, analysis: row.analysis ? JSON.parse(row.analysis) : null } }
function monitorRow(row) { return { ...row, enabled: Boolean(row.enabled), config: JSON.parse(row.config), tags: JSON.parse(row.tags ?? '[]') } }
function summarize(checks, ok, latencySum, latencyCount, p95, approximate, measured) {
  return { checks, uptime: checks ? Math.round(ok / checks * 10000) / 100 : null, avgLatencyMs: latencyCount ? Math.round(latencySum / latencyCount) : null,
    p95LatencyMs: p95, p95Approximate: approximate && p95 !== null, coverage: measured }
}
// Share of the period that was actually measured: a closed app, sleep and pauses lower it instead of counting as uptime.
function coverage(checks, intervalSeconds, periodMs) { return Math.min(100, Math.round(checks * intervalSeconds * 1000 / periodMs * 100)) }
function histogramP95(hist) {
  const total = hist.reduce((sum, n) => sum + (n || 0), 0)
  if (!total) return null
  let seen = 0
  for (let index = 0; index < hist.length; index++) {
    seen += hist[index] || 0
    if (seen >= total * 0.95) return Number.isFinite(LATENCY_BUCKETS[index]) ? LATENCY_BUCKETS[index] : LATENCY_BUCKETS[index - 1]
  }
  return null
}

module.exports = { Store, SCHEMA_VERSION, LATENCY_BUCKETS }
