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
  prompt_tokens INTEGER NOT NULL DEFAULT 0,
  completion_tokens INTEGER NOT NULL DEFAULT 0,
  candidates_count INTEGER NOT NULL DEFAULT 0,
  dropped_json TEXT NOT NULL DEFAULT '[]',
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

CREATE TABLE IF NOT EXISTS deliveries (
  id TEXT PRIMARY KEY,
  webhook_id TEXT NOT NULL,
  webhook_name TEXT NOT NULL DEFAULT '',
  event_type TEXT NOT NULL,
  target_id TEXT,
  url TEXT NOT NULL,
  status TEXT NOT NULL,
  http_status INTEGER NOT NULL DEFAULT 0,
  latency_ms INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS deliveries_time ON deliveries(created_at DESC);

CREATE TABLE IF NOT EXISTS eval_runs (
  id TEXT PRIMARY KEY,
  mode TEXT NOT NULL,
  model TEXT NOT NULL DEFAULT '',
  total_scenarios INTEGER NOT NULL DEFAULT 0,
  passed_scenarios INTEGER NOT NULL DEFAULT 0,
  top1_accuracy REAL NOT NULL DEFAULT 0,
  recall3 REAL NOT NULL DEFAULT 0,
  negative_fp_rate REAL NOT NULL DEFAULT 0,
  evidence_rate REAL NOT NULL DEFAULT 0,
  avg_latency_ms INTEGER NOT NULL DEFAULT 0,
  total_tokens INTEGER NOT NULL DEFAULT 0,
  report_json TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS eval_runs_time ON eval_runs(created_at DESC);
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
    promptTokens: row.prompt_tokens ?? 0,
    completionTokens: row.completion_tokens ?? 0,
    candidatesCount: row.candidates_count,
    dropped: safeJson(row.dropped_json, []),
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

function ensureMigrations(db) {
  const columns = new Set(db.prepare('PRAGMA table_info(analyses)').all().map((col) => col.name));
  if (!columns.has('prompt_tokens')) db.exec('ALTER TABLE analyses ADD COLUMN prompt_tokens INTEGER NOT NULL DEFAULT 0');
  if (!columns.has('completion_tokens')) db.exec('ALTER TABLE analyses ADD COLUMN completion_tokens INTEGER NOT NULL DEFAULT 0');
  if (!columns.has('dropped_json')) db.exec("ALTER TABLE analyses ADD COLUMN dropped_json TEXT NOT NULL DEFAULT '[]'");
}

export function openDatabase(file) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA synchronous = NORMAL');
  db.exec('PRAGMA busy_timeout = 4000');
  db.exec(SCHEMA);
  ensureMigrations(db);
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

  function listWindowsWithAnalyses(options = {}) {
    const rows = listWindows(options);
    const latestStmt = statement('SELECT * FROM analyses WHERE window_id = ? ORDER BY created_at DESC LIMIT 1');
    return rows.map((win) => ({
      ...win,
      latestAnalysis: toAnalysis(latestStmt.get(win.id)),
    }));
  }

  function saveAnalysis(record) {
    statement(`INSERT OR REPLACE INTO analyses
      (id, window_id, model, status, latency_ms, prompt_chars, prompt_tokens, completion_tokens, candidates_count, dropped_json, raw, error, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      record.id, record.windowId ?? null, record.model ?? '', record.status,
      record.latencyMs ?? 0, record.promptChars ?? 0,
      record.promptTokens ?? 0, record.completionTokens ?? 0,
      record.candidatesCount ?? 0, JSON.stringify(record.dropped ?? []),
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

  function saveDelivery(record) {
    statement(`INSERT OR REPLACE INTO deliveries
      (id, webhook_id, webhook_name, event_type, target_id, url, status, http_status, latency_ms, error, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      record.id, record.webhookId, record.webhookName ?? '', record.eventType,
      record.targetId ?? null, record.url, record.status,
      record.httpStatus ?? 0, record.latencyMs ?? 0, record.error ?? null, record.createdAt ?? now(),
    );
    return record;
  }

  function listDeliveries({ webhookId = null, limit = 50 } = {}) {
    const params = [];
    const where = webhookId ? 'WHERE webhook_id = ?' : '';
    if (webhookId) params.push(webhookId);
    params.push(Math.min(200, Math.max(1, Math.trunc(limit) || 50)));
    return statement(`SELECT * FROM deliveries ${where} ORDER BY created_at DESC LIMIT ?`).all(...params).map((row) => ({
      id: row.id,
      webhookId: row.webhook_id,
      webhookName: row.webhook_name,
      eventType: row.event_type,
      targetId: row.target_id ?? null,
      url: row.url,
      status: row.status,
      httpStatus: row.http_status,
      latencyMs: row.latency_ms,
      error: row.error ?? null,
      createdAt: row.created_at,
    }));
  }

  function saveEvalRun(record) {
    statement(`INSERT OR REPLACE INTO eval_runs
      (id, mode, model, total_scenarios, passed_scenarios, top1_accuracy, recall3,
       negative_fp_rate, evidence_rate, avg_latency_ms, total_tokens, report_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      record.id, record.mode, record.model ?? '', record.totalScenarios ?? 0, record.passedScenarios ?? 0,
      record.top1Accuracy ?? 0, record.recall3 ?? 0, record.negativeFpRate ?? 0,
      record.evidenceRate ?? 0, record.avgLatencyMs ?? 0, record.totalTokens ?? 0,
      JSON.stringify(record.report ?? {}), record.createdAt ?? now(),
    );
    return record;
  }

  function listEvalRuns({ limit = 20 } = {}) {
    const safeLimit = Math.min(100, Math.max(1, Math.trunc(limit) || 20));
    return statement('SELECT * FROM eval_runs ORDER BY created_at DESC LIMIT ?').all(safeLimit).map((row) => ({
      id: row.id,
      mode: row.mode,
      model: row.model,
      totalScenarios: row.total_scenarios,
      passedScenarios: row.passed_scenarios,
      top1Accuracy: row.top1_accuracy,
      recall3: row.recall3,
      negativeFpRate: row.negative_fp_rate,
      evidenceRate: row.evidence_rate,
      avgLatencyMs: row.avg_latency_ms,
      totalTokens: row.total_tokens,
      report: safeJson(row.report_json, {}),
      createdAt: row.created_at,
    }));
  }

  function feedbackStats() {
    const rows = statement('SELECT intent, feedback, COUNT(*) AS count FROM candidates WHERE feedback IS NOT NULL GROUP BY intent, feedback').all();
    let useful = 0;
    let notUseful = 0;
    let dismissed = 0;
    const byIntent = {};
    for (const row of rows) {
      const count = Number(row.count ?? 0);
      const entry = byIntent[row.intent] ?? { useful: 0, notUseful: 0, dismissed: 0, total: 0, precisionRate: null };
      if (row.feedback === 'useful') {
        useful += count;
        entry.useful += count;
      } else if (row.feedback === 'not_useful') {
        notUseful += count;
        entry.notUseful += count;
      } else if (row.feedback === 'dismissed') {
        dismissed += count;
        entry.dismissed += count;
      }
      entry.total = entry.useful + entry.notUseful + entry.dismissed;
      const intentJudged = entry.useful + entry.notUseful;
      entry.precisionRate = intentJudged > 0 ? Math.round((entry.useful / intentJudged) * 1000) / 1000 : null;
      byIntent[row.intent] = entry;
    }
    const judged = useful + notUseful;
    return {
      useful,
      notUseful,
      dismissed,
      total: judged + dismissed,
      judged,
      precisionRate: judged > 0 ? Math.round((useful / judged) * 1000) / 1000 : null,
      byIntent,
    };
  }

  function recentFeedback(limit = 6) {
    const safeLimit = Math.min(20, Math.max(1, Math.trunc(limit) || 6));
    return statement(`SELECT intent, label, feedback, rationale, updated_at FROM candidates
      WHERE feedback IN ('useful', 'not_useful')
      ORDER BY updated_at DESC LIMIT ?`).all(safeLimit).map((row) => ({
      intent: row.intent,
      label: row.label,
      feedback: row.feedback,
      rationale: row.rationale,
      updatedAt: row.updated_at,
    }));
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
    const usageRow = statement(`SELECT
      COALESCE(SUM(prompt_chars), 0) AS chars,
      COALESCE(SUM(prompt_tokens), 0) AS prompt_tokens,
      COALESCE(SUM(completion_tokens), 0) AS completion_tokens
      FROM analyses WHERE created_at >= ?`).get(dayAgo);
    const promptChars = usageRow?.chars ?? 0;
    const promptTokens24h = usageRow?.prompt_tokens ?? 0;
    const completionTokens24h = usageRow?.completion_tokens ?? 0;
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
      promptTokens24h,
      completionTokens24h,
      byKind,
      byDomain,
      feedback: feedbackStats(),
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
    statement('DELETE FROM deliveries WHERE created_at < ?').run(cutoff);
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
        db.exec('DELETE FROM deliveries');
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
    listWindowsWithAnalyses,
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
    saveDelivery,
    listDeliveries,
    saveEvalRun,
    listEvalRuns,
    feedbackStats,
    recentFeedback,
    stats,
    purge,
    clearAll,
    counts,
  };
}
