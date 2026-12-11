import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS events (
  id TEXT PRIMARY KEY,
  app TEXT NOT NULL,
  session TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL,
  kind TEXT NOT NULL,
  domain TEXT,
  target TEXT NOT NULL DEFAULT '',
  actor TEXT NOT NULL DEFAULT 'system',
  occurred_at INTEGER NOT NULL,
  recorded_at INTEGER NOT NULL,
  payload TEXT NOT NULL DEFAULT '{}',
  dedupe_key TEXT,
  schema_version INTEGER NOT NULL DEFAULT 1
);
CREATE UNIQUE INDEX IF NOT EXISTS events_dedupe ON events(dedupe_key) WHERE dedupe_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS events_time ON events(occurred_at DESC);
CREATE INDEX IF NOT EXISTS events_kind ON events(kind, occurred_at DESC);
CREATE INDEX IF NOT EXISTS events_domain ON events(domain, occurred_at DESC);

CREATE TABLE IF NOT EXISTS windows (
  id TEXT PRIMARY KEY,
  app TEXT,
  from_at INTEGER NOT NULL,
  to_at INTEGER NOT NULL,
  event_count INTEGER NOT NULL,
  trigger TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS windows_time ON windows(created_at DESC);

CREATE TABLE IF NOT EXISTS analyses (
  id TEXT PRIMARY KEY,
  window_id TEXT,
  model TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL,
  latency_ms INTEGER NOT NULL DEFAULT 0,
  prompt_chars INTEGER NOT NULL DEFAULT 0,
  candidates_count INTEGER NOT NULL DEFAULT 0,
  raw TEXT NOT NULL DEFAULT '',
  error TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS analyses_time ON analyses(created_at DESC);

CREATE TABLE IF NOT EXISTS candidates (
  id TEXT PRIMARY KEY,
  analysis_id TEXT NOT NULL,
  window_id TEXT,
  intent TEXT NOT NULL,
  label TEXT NOT NULL DEFAULT '',
  raw_confidence REAL NOT NULL DEFAULT 0,
  confidence REAL NOT NULL DEFAULT 0,
  rationale TEXT NOT NULL DEFAULT '',
  evidence TEXT NOT NULL DEFAULT '[]',
  suggested_action TEXT NOT NULL DEFAULT '{}',
  fingerprint TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'new',
  feedback TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS candidates_time ON candidates(created_at DESC);
CREATE INDEX IF NOT EXISTS candidates_fingerprint ON candidates(fingerprint);

CREATE TABLE IF NOT EXISTS adapter_state (
  adapter TEXT PRIMARY KEY,
  payload TEXT NOT NULL DEFAULT '{}',
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS kv (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;

function nowMs() {
  return Date.now();
}

function toEvent(row) {
  if (!row) return null;
  return {
    id: row.id,
    app: row.app,
    session: row.session ?? '',
    source: row.source,
    kind: row.kind,
    domain: row.domain ?? null,
    target: row.target ?? '',
    actor: row.actor ?? 'system',
    occurredAt: row.occurred_at,
    recordedAt: row.recorded_at,
    payload: safeJson(row.payload, {}),
    dedupeKey: row.dedupe_key ?? null,
    schemaVersion: row.schema_version ?? 1,
  };
}

function toWindow(row) {
  if (!row) return null;
  return {
    id: row.id,
    app: row.app ?? null,
    fromAt: row.from_at,
    toAt: row.to_at,
    eventCount: row.event_count,
    trigger: row.trigger,
    status: row.status,
    createdAt: row.created_at,
  };
}

function toAnalysis(row) {
  if (!row) return null;
  return {
    id: row.id,
    windowId: row.window_id ?? null,
    model: row.model,
    status: row.status,
    latencyMs: row.latency_ms,
    promptChars: row.prompt_chars,
    candidatesCount: row.candidates_count,
    raw: row.raw,
    error: row.error ?? null,
    createdAt: row.created_at,
  };
}

function toCandidate(row) {
  if (!row) return null;
  return {
    id: row.id,
    analysisId: row.analysis_id,
    windowId: row.window_id ?? null,
    intent: row.intent,
    label: row.label,
    rawConfidence: row.raw_confidence,
    confidence: row.confidence,
    rationale: row.rationale,
    evidence: safeJson(row.evidence, []),
    suggestedAction: safeJson(row.suggested_action, {}),
    fingerprint: row.fingerprint,
    status: row.status,
    feedback: row.feedback ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    expiresAt: row.expires_at,
  };
}

function safeJson(text, fallback) {
  try {
    const value = JSON.parse(text);
    return value ?? fallback;
  } catch {
    return fallback;
  }
}

export function openDatabase(file) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA synchronous = NORMAL');
  db.exec('PRAGMA busy_timeout = 4000');
  db.exec(SCHEMA);
  return db;
}

export function createStore(db, { now = nowMs } = {}) {
  const statements = new Map();
  function statement(sql) {
    let cached = statements.get(sql);
    if (!cached) {
      cached = db.prepare(sql);
      statements.set(sql, cached);
    }
    return cached;
  }

  function insertEvents(events) {
    if (!events.length) return { inserted: 0, duplicates: 0, ids: [] };
    const sql = `INSERT OR IGNORE INTO events
      (id, app, session, source, kind, domain, target, actor, occurred_at, recorded_at, payload, dedupe_key, schema_version)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;
    const stmt = statement(sql);
    let inserted = 0;
    const ids = [];
    const stamp = now();
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const event of events) {
        const result = stmt.run(
          event.id,
          event.app,
          event.session ?? '',
          event.source,
          event.kind,
          event.domain ?? null,
          event.target ?? '',
          event.actor ?? 'system',
          event.occurredAt,
          stamp,
          JSON.stringify(event.payload ?? {}),
          event.dedupeKey ?? null,
          event.schemaVersion ?? 1,
        );
        if (result.changes > 0) {
          inserted += 1;
          ids.push(event.id);
        }
      }
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    return { inserted, duplicates: events.length - inserted, ids };
  }

  function getEvent(id) {
    return toEvent(statement('SELECT * FROM events WHERE id = ?').get(id));
  }

  function listEvents(options = {}) {
    const {
      since = null, until = null, app = null, source = null, kind = null,
      domain = null, session = null, q = null, limit = 100, offset = 0, order = 'desc',
    } = options;
    const where = [];
    const params = [];
    if (since !== null) { where.push('occurred_at >= ?'); params.push(since); }
    if (until !== null) { where.push('occurred_at <= ?'); params.push(until); }
    if (app) { where.push('app = ?'); params.push(app); }
    if (source) { where.push('source = ?'); params.push(source); }
    if (kind) { where.push('kind = ?'); params.push(kind); }
    if (domain) { where.push('domain = ?'); params.push(domain); }
    if (session) { where.push('session = ?'); params.push(session); }
    if (q) {
      where.push('(target LIKE ? OR payload LIKE ?)');
      params.push(`%${q}%`, `%${q}%`);
    }
    const safeLimit = Math.min(1000, Math.max(1, Math.trunc(limit) || 100));
    const safeOffset = Math.max(0, Math.trunc(offset) || 0);
    const direction = order === 'asc' ? 'ASC' : 'DESC';
    const sql = `SELECT * FROM events ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY occurred_at ${direction}, recorded_at ${direction} LIMIT ? OFFSET ?`;
    params.push(safeLimit, safeOffset);
    return statement(sql).all(...params).map(toEvent);
  }

  function eventsBetween(fromAt, toAt, app = null) {
    const rows = app
      ? statement('SELECT * FROM events WHERE occurred_at >= ? AND occurred_at <= ? AND app = ? ORDER BY occurred_at ASC, recorded_at ASC').all(fromAt, toAt, app)
      : statement('SELECT * FROM events WHERE occurred_at >= ? AND occurred_at <= ? ORDER BY occurred_at ASC, recorded_at ASC').all(fromAt, toAt);
    return rows.map(toEvent);
  }

  function lastEventAt() {
    const row = statement('SELECT MAX(occurred_at) AS at FROM events').get();
    return row?.at ?? null;
  }

  function countEvents({ since = null, until = null } = {}) {
    const where = [];
    const params = [];
    if (since !== null) { where.push('occurred_at >= ?'); params.push(since); }
    if (until !== null) { where.push('occurred_at <= ?'); params.push(until); }
    const row = statement(`SELECT COUNT(*) AS count FROM events ${where.length ? `WHERE ${where.join(' AND ')}` : ''}`).get(...params);
    return row?.count ?? 0;
  }

  function insertWindow(window) {
    statement(`INSERT INTO windows (id, app, from_at, to_at, event_count, trigger, status, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
      window.id, window.app ?? null, window.fromAt, window.toAt, window.eventCount,
      window.trigger, window.status ?? 'pending', window.createdAt ?? now(),
    );
    return window;
  }

  function updateWindowStatus(id, status) {
    statement('UPDATE windows SET status = ? WHERE id = ?').run(status, id);
  }

  function getWindow(id) {
    return toWindow(statement('SELECT * FROM windows WHERE id = ?').get(id));
  }

  function listWindows({ status = null, limit = 50, offset = 0 } = {}) {
    const params = [];
    const where = status ? 'WHERE status = ?' : '';
    if (status) params.push(status);
    params.push(Math.min(500, Math.max(1, Math.trunc(limit) || 50)), Math.max(0, Math.trunc(offset) || 0));
    return statement(`SELECT * FROM windows ${where} ORDER BY created_at DESC LIMIT ? OFFSET ?`)
      .all(...params).map(toWindow);
  }

  function saveAnalysis(record) {
    statement(`INSERT OR REPLACE INTO analyses
      (id, window_id, model, status, latency_ms, prompt_chars, candidates_count, raw, error, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      record.id, record.windowId ?? null, record.model ?? '', record.status,
      record.latencyMs ?? 0, record.promptChars ?? 0, record.candidatesCount ?? 0,
      record.raw ?? '', record.error ?? null, record.createdAt ?? now(),
    );
    return record;
  }

  function listAnalyses({ windowId = null, limit = 50 } = {}) {
    const params = [];
    const where = windowId ? 'WHERE window_id = ?' : '';
    if (windowId) params.push(windowId);
    params.push(Math.min(500, Math.max(1, Math.trunc(limit) || 50)));
    return statement(`SELECT * FROM analyses ${where} ORDER BY created_at DESC LIMIT ?`)
      .all(...params).map(toAnalysis);
  }

  function insertCandidate(candidate) {
    statement(`INSERT OR REPLACE INTO candidates
      (id, analysis_id, window_id, intent, label, raw_confidence, confidence, rationale, evidence,
       suggested_action, fingerprint, status, feedback, created_at, updated_at, expires_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      candidate.id, candidate.analysisId, candidate.windowId ?? null, candidate.intent,
      candidate.label ?? '', candidate.rawConfidence ?? 0, candidate.confidence ?? 0,
      candidate.rationale ?? '', JSON.stringify(candidate.evidence ?? []),
      JSON.stringify(candidate.suggestedAction ?? {}), candidate.fingerprint ?? '',
      candidate.status ?? 'new', candidate.feedback ?? null,
      candidate.createdAt ?? now(), candidate.updatedAt ?? now(), candidate.expiresAt ?? 0,
    );
    return candidate;
  }

  function getCandidate(id) {
    return toCandidate(statement('SELECT * FROM candidates WHERE id = ?').get(id));
  }

  function findRecentCandidate(fingerprint, since) {
    return toCandidate(statement(`SELECT * FROM candidates
      WHERE fingerprint = ? AND created_at >= ? AND status != 'dismissed'
      ORDER BY created_at DESC LIMIT 1`).get(fingerprint, since));
  }

  function findRecentCandidatesByIntent(intent, since) {
    return statement(`SELECT * FROM candidates
      WHERE intent = ? AND created_at >= ? AND status != 'dismissed'
      ORDER BY created_at DESC LIMIT 10`).all(intent, since).map(toCandidate);
  }

  function updateCandidate(id, changes) {
    const allowed = ['confidence', 'raw_confidence', 'evidence', 'rationale', 'status', 'feedback', 'updated_at', 'expires_at', 'suggested_action'];
    const fields = Object.keys(changes).filter((key) => allowed.includes(key));
    if (!fields.length) return getCandidate(id);
    const sets = fields.map((key) => `${key} = ?`).join(', ');
    const values = fields.map((key) => {
      const value = changes[key];
      if (key === 'evidence' || key === 'suggested_action') return JSON.stringify(value ?? (key === 'evidence' ? [] : {}));
      return value;
    });
    statement(`UPDATE candidates SET ${sets} WHERE id = ?`).run(...values, id);
    return getCandidate(id);
  }

  function listCandidates({ status = null, since = null, limit = 100, offset = 0 } = {}) {
    const where = [];
    const params = [];
    if (status && status !== 'all') { where.push('status = ?'); params.push(status); }
    if (since !== null) { where.push('created_at >= ?'); params.push(since); }
    params.push(Math.min(500, Math.max(1, Math.trunc(limit) || 100)), Math.max(0, Math.trunc(offset) || 0));
    return statement(`SELECT * FROM candidates ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY created_at DESC LIMIT ? OFFSET ?`).all(...params).map(toCandidate);
  }

  function getKV(key) {
    const row = statement('SELECT value FROM kv WHERE key = ?').get(key);
    if (!row) return null;
    return safeJson(row.value, null);
  }

  function setKV(key, value) {
    statement('INSERT OR REPLACE INTO kv (key, value) VALUES (?, ?)').run(key, JSON.stringify(value));
  }

  function getAdapterState(adapter) {
    const row = statement('SELECT payload FROM adapter_state WHERE adapter = ?').get(adapter);
    return row ? safeJson(row.payload, {}) : null;
  }

  function setAdapterState(adapter, payload) {
    statement('INSERT OR REPLACE INTO adapter_state (adapter, payload, updated_at) VALUES (?, ?, ?)')
      .run(adapter, JSON.stringify(payload), now());
  }

  function stats({ hours = 24 } = {}) {
    const since = now() - hours * 3600 * 1000;
    const dayAgo = now() - 24 * 3600 * 1000;
    const weekAgo = now() - 7 * 24 * 3600 * 1000;
    const events24h = countEvents({ since: dayAgo });
    const events7d = countEvents({ since: weekAgo });
    const analyses24h = statement('SELECT COUNT(*) AS count FROM analyses WHERE created_at >= ?').get(dayAgo)?.count ?? 0;
    const failures24h = statement(`SELECT COUNT(*) AS count FROM analyses WHERE created_at >= ? AND status != 'ok'`).get(dayAgo)?.count ?? 0;
    const candidates24h = statement('SELECT COUNT(*) AS count FROM candidates WHERE created_at >= ?').get(dayAgo)?.count ?? 0;
    const promptChars = statement('SELECT COALESCE(SUM(prompt_chars), 0) AS chars FROM analyses WHERE created_at >= ?').get(dayAgo)?.chars ?? 0;
    const byKind = statement(`SELECT kind, COUNT(*) AS count FROM events WHERE occurred_at >= ? GROUP BY kind ORDER BY count DESC`).all(since);
    const byDomain = statement(`SELECT COALESCE(domain, '') AS domain, COUNT(*) AS count FROM events WHERE occurred_at >= ? GROUP BY domain ORDER BY count DESC`).all(since);
    return {
      hours,
      events24h,
      events7d,
      analyses24h,
      failures24h,
      candidates24h,
      promptChars24h: promptChars,
      byKind,
      byDomain,
      totals: {
        events: countEvents(),
        windows: statement('SELECT COUNT(*) AS count FROM windows').get()?.count ?? 0,
        candidates: statement('SELECT COUNT(*) AS count FROM candidates').get()?.count ?? 0,
      },
    };
  }

  function purge({ retentionDays = 30, now: stamp = now() } = {}) {
    const cutoff = stamp - retentionDays * 24 * 3600 * 1000;
    const events = statement('DELETE FROM events WHERE occurred_at < ?').run(cutoff);
    const analyses = statement('DELETE FROM analyses WHERE created_at < ?').run(cutoff);
    const candidates = statement(`DELETE FROM candidates WHERE expires_at > 0 AND expires_at < ? AND status != 'accepted'`).run(stamp);
    const windows = statement(`DELETE FROM windows WHERE to_at < ? AND status != 'pending'`).run(cutoff);
    return {
      events: Number(events.changes ?? 0),
      analyses: Number(analyses.changes ?? 0),
      candidates: Number(candidates.changes ?? 0),
      windows: Number(windows.changes ?? 0),
    };
  }

  function clearAll({ scope = 'events' } = {}) {
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec('DELETE FROM candidates');
      db.exec('DELETE FROM analyses');
      db.exec('DELETE FROM windows');
      db.exec('DELETE FROM events');
      if (scope === 'all') {
        db.exec('DELETE FROM kv');
        db.exec('DELETE FROM adapter_state');
      }
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    return { scope };
  }

  function counts() {
    return {
      events: statement('SELECT COUNT(*) AS count FROM events').get()?.count ?? 0,
      windows: statement('SELECT COUNT(*) AS count FROM windows').get()?.count ?? 0,
      candidates: statement('SELECT COUNT(*) AS count FROM candidates').get()?.count ?? 0,
      analyses: statement('SELECT COUNT(*) AS count FROM analyses').get()?.count ?? 0,
    };
  }

  return {
    db,
    insertEvents,
    getEvent,
    listEvents,
    eventsBetween,
    lastEventAt,
    countEvents,
    insertWindow,
    updateWindowStatus,
    getWindow,
    listWindows,
    saveAnalysis,
    listAnalyses,
    insertCandidate,
    getCandidate,
    findRecentCandidate,
    findRecentCandidatesByIntent,
    updateCandidate,
    listCandidates,
    getKV,
    setKV,
    getAdapterState,
    setAdapterState,
    stats,
    purge,
    clearAll,
    counts,
  };
}
