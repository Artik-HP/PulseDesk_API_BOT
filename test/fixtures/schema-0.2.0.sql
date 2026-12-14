-- Schema of a PulseDesk 0.2.0 database (migrations 1–3), captured from the 0.2.0 Store for migration tests.
CREATE TABLE migrations(version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL);
CREATE TABLE settings(key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE monitors(
        id TEXT PRIMARY KEY, kind TEXT NOT NULL, name TEXT NOT NULL, target TEXT NOT NULL,
        config TEXT NOT NULL DEFAULT '{}', interval_seconds INTEGER NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1, status TEXT NOT NULL DEFAULT 'unknown', failures INTEGER NOT NULL DEFAULT 0,
        last_checked INTEGER, next_due INTEGER NOT NULL DEFAULT 0, latency_ms INTEGER, summary TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL
      );
CREATE UNIQUE INDEX monitor_identity ON monitors(kind, target, config);
CREATE TABLE checks(
        id INTEGER PRIMARY KEY, monitor_id TEXT NOT NULL REFERENCES monitors(id) ON DELETE CASCADE,
        checked_at INTEGER NOT NULL, healthy INTEGER NOT NULL, latency_ms INTEGER, summary TEXT NOT NULL, meta TEXT NOT NULL DEFAULT '{}'
      );
CREATE INDEX checks_by_monitor ON checks(monitor_id, id DESC);
CREATE TABLE incidents(
        id TEXT PRIMARY KEY, monitor_id TEXT NOT NULL REFERENCES monitors(id), opened_at INTEGER NOT NULL,
        resolved_at INTEGER, acknowledged_at INTEGER, acknowledged_by TEXT, summary TEXT NOT NULL
      , analysis TEXT);
CREATE UNIQUE INDEX one_open_incident ON incidents(monitor_id) WHERE resolved_at IS NULL;
CREATE TABLE subscribers(chat_id TEXT PRIMARY KEY, created_at INTEGER NOT NULL);
CREATE TABLE outbox(
        id TEXT PRIMARY KEY, dedupe_key TEXT NOT NULL UNIQUE, chat_id TEXT NOT NULL, kind TEXT NOT NULL, payload TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0, next_attempt INTEGER NOT NULL,
        locked_at INTEGER, sent_at INTEGER, last_error TEXT, created_at INTEGER NOT NULL
      );
CREATE INDEX delivery_queue ON outbox(state, next_attempt);
CREATE TABLE telegram_updates(
        update_id INTEGER PRIMARY KEY, payload TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL
      );
CREATE TABLE demo_messages(id INTEGER PRIMARY KEY, direction TEXT NOT NULL, text TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE leases(name TEXT PRIMARY KEY, owner TEXT NOT NULL, expires_at INTEGER NOT NULL);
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
CREATE TABLE local_events(
      id TEXT PRIMARY KEY, dedupe_key TEXT NOT NULL UNIQUE, incident_id TEXT NOT NULL,
      kind TEXT NOT NULL, payload TEXT NOT NULL, created_at INTEGER NOT NULL,
      windows_state TEXT NOT NULL DEFAULT 'pending', windows_error TEXT
    );
