import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase, createStore } from '../src/db.mjs';

const NOW = Date.parse('2026-11-28T19:06:00+08:00');

function makeStore() {
  const db = openDatabase(':memory:');
  return { db, store: createStore(db, { now: () => NOW }) };
}

function event(id, patch = {}) {
  return {
    id,
    app: 'shunshou',
    session: 'desktop',
    source: 'data',
    kind: 'data.create',
    domain: 'ledger',
    target: '午饭',
    actor: 'app',
    occurredAt: NOW,
    payload: { amountCents: 1850 },
    dedupeKey: null,
    schemaVersion: 1,
    ...patch,
  };
}

test('写入事件后可以按 id 取回，字段完整', () => {
  const { db, store } = makeStore();
  const result = store.insertEvents([event('evt_1')]);
  assert.equal(result.inserted, 1);
  const found = store.getEvent('evt_1');
  assert.equal(found.kind, 'data.create');
  assert.deepEqual(found.payload, { amountCents: 1850 });
  assert.equal(found.recordedAt, NOW);
  db.close();
});

test('重复 id 与重复 dedupeKey 都不会写两遍', () => {
  const { db, store } = makeStore();
  store.insertEvents([event('evt_1', { dedupeKey: 'k1' })]);
  const second = store.insertEvents([
    event('evt_1'),
    event('evt_2', { dedupeKey: 'k1' }),
    event('evt_3', { dedupeKey: 'k2' }),
  ]);
  assert.equal(second.inserted, 1);
  assert.equal(second.duplicates, 2);
  assert.equal(store.countEvents(), 2);
  db.close();
});

test('列表支持类型、领域、关键字与时间过滤', () => {
  const { db, store } = makeStore();
  store.insertEvents([
    event('evt_1', { occurredAt: NOW - 60000 }),
    event('evt_2', { kind: 'ui.click', source: 'ui', domain: null, target: '保存', payload: {}, occurredAt: NOW + 1000 }),
    event('evt_3', { domain: 'schedule', target: '复习', occurredAt: NOW + 2000 }),
  ]);
  assert.equal(store.listEvents({ kind: 'ui.click' }).length, 1);
  assert.equal(store.listEvents({ domain: 'schedule' }).length, 1);
  assert.equal(store.listEvents({ q: '午饭' }).length, 1);
  const asc = store.listEvents({ order: 'asc' });
  assert.deepEqual(asc.map((item) => item.id), ['evt_1', 'evt_2', 'evt_3']);
  assert.equal(store.listEvents({ since: NOW }).length, 2);
  db.close();
});

test('窗口可以创建、查询并更新状态', () => {
  const { db, store } = makeStore();
  store.insertWindow({
    id: 'win_1', app: 'shunshou', fromAt: NOW - 60000, toAt: NOW,
    eventCount: 3, trigger: 'burst', status: 'pending', createdAt: NOW,
  });
  assert.equal(store.getWindow('win_1').trigger, 'burst');
  store.updateWindowStatus('win_1', 'analyzed');
  assert.equal(store.getWindow('win_1').status, 'analyzed');
  assert.equal(store.listWindows({ status: 'analyzed' }).length, 1);
  assert.equal(store.listWindows({ status: 'pending' }).length, 0);
  db.close();
});

test('分析记录与候选可以写入、查重与更新', () => {
  const { db, store } = makeStore();
  store.saveAnalysis({
    id: 'ana_1', windowId: 'win_1', model: 'demo', status: 'ok',
    latencyMs: 120, promptChars: 900, candidatesCount: 1, raw: '{}', error: null, createdAt: NOW,
  });
  store.insertCandidate({
    id: 'cand_1', analysisId: 'ana_1', windowId: 'win_1', intent: 'ledger.capture_plan',
    label: '想补记账', rawConfidence: 0.6, confidence: 0.55, rationale: '看了两次账本',
    evidence: ['evt_1'], suggestedAction: { type: 'navigate', label: '去记账', target: 'ledger' },
    fingerprint: 'fp1', status: 'new', feedback: null, createdAt: NOW, updatedAt: NOW, expiresAt: NOW + 1000,
  });
  const found = store.findRecentCandidate('fp1', NOW - 1000);
  assert.equal(found.id, 'cand_1');
  assert.deepEqual(found.evidence, ['evt_1']);
  assert.equal(store.findRecentCandidate('fp1', NOW + 10), null);
  const updated = store.updateCandidate('cand_1', { confidence: 0.8, status: 'accepted', feedback: 'useful', updated_at: NOW + 5 });
  assert.equal(updated.confidence, 0.8);
  assert.equal(updated.status, 'accepted');
  assert.equal(store.listCandidates({ status: 'accepted' }).length, 1);
  assert.equal(store.listCandidates({ status: 'new' }).length, 0);
  const analysis = store.listAnalyses({ windowId: 'win_1' });
  assert.equal(analysis.length, 1);
  assert.equal(analysis[0].promptChars, 900);
  db.close();
});

test('可以按意图找最近的候选', () => {
  const { db, store } = makeStore();
  for (const [id, intent, fingerprint] of [['cand_1', 'ledger.capture_plan', 'fp1'], ['cand_2', 'ledger.capture_plan', 'fp2'], ['cand_3', 'focus.start', 'fp3']]) {
    store.insertCandidate({
      id, analysisId: 'ana_1', windowId: null, intent, label: intent,
      rawConfidence: 0.5, confidence: 0.5, rationale: '', evidence: [],
      suggestedAction: {}, fingerprint, status: 'new', feedback: null,
      createdAt: NOW, updatedAt: NOW, expiresAt: 0,
    });
  }
  const found = store.findRecentCandidatesByIntent('ledger.capture_plan', NOW - 1000);
  assert.equal(found.length, 2);
  assert.equal(store.findRecentCandidatesByIntent('ledger.capture_plan', NOW + 1000).length, 0);
  db.close();
});

test('KV 与适配器状态可持久化', () => {
  const { db, store } = makeStore();
  store.setKV('scheduler', { lastAnalysisAt: NOW });
  store.setAdapterState('shunshou', { planner: { revision: 3 } });
  assert.equal(store.getKV('scheduler').lastAnalysisAt, NOW);
  assert.equal(store.getAdapterState('shunshou').planner.revision, 3);
  assert.equal(store.getKV('missing'), null);
  db.close();
});

test('保留期清理会删掉过期事件', () => {
  const { db, store } = makeStore();
  store.insertEvents([
    event('evt_old', { occurredAt: NOW - 40 * 24 * 3600 * 1000 }),
    event('evt_new', { occurredAt: NOW }),
  ]);
  const result = store.purge({ retentionDays: 30, now: NOW });
  assert.equal(result.events, 1);
  assert.equal(store.countEvents(), 1);
  db.close();
});

test('清空数据分事件级与全量级', () => {
  const { db, store } = makeStore();
  store.insertEvents([event('evt_1')]);
  store.setKV('x', 1);
  store.clearAll({ scope: 'events' });
  assert.equal(store.countEvents(), 0);
  assert.equal(store.getKV('x'), 1);
  store.setKV('y', 2);
  store.clearAll({ scope: 'all' });
  assert.equal(store.getKV('y'), null);
  db.close();
});

test('统计能按时间窗汇总事件与调用', () => {
  const { db, store } = makeStore();
  store.insertEvents([event('evt_1'), event('evt_2', { kind: 'ui.click', source: 'ui', domain: null })]);
  store.saveAnalysis({
    id: 'ana_1', windowId: null, model: 'demo', status: 'ok',
    latencyMs: 10, promptChars: 100, promptTokens: 80, completionTokens: 20,
    dropped: [{ intent: 'idle', reason: '无行动价值' }],
    candidatesCount: 0, raw: '', error: null, createdAt: NOW,
  });
  const stats = store.stats();
  assert.equal(stats.totals.events, 2);
  assert.equal(stats.analyses24h, 1);
  assert.equal(stats.promptTokens24h, 80);
  assert.equal(stats.completionTokens24h, 20);
  assert.equal(stats.totals.windows, 0);
  assert.ok(stats.byKind.some((item) => item.kind === 'data.create'));
  assert.equal(store.listAnalyses()[0].dropped.length, 1);
  db.close();
});

test('旧版 analyses 表可自动迁移且反馈统计与窗口联查正常', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const fs = await import('node:fs');
  const path = await import('node:path');
  const { tempDir } = await import('./helpers.mjs');
  const dir = tempDir('db-migrate');
  const dbFile = path.join(dir, 'legacy.db');
  const legacy = new DatabaseSync(dbFile);
  legacy.exec(`CREATE TABLE analyses (
    id TEXT PRIMARY KEY, window_id TEXT, model TEXT NOT NULL DEFAULT '', status TEXT NOT NULL,
    latency_ms INTEGER NOT NULL DEFAULT 0, prompt_chars INTEGER NOT NULL DEFAULT 0,
    candidates_count INTEGER NOT NULL DEFAULT 0, raw TEXT NOT NULL DEFAULT '', error TEXT, created_at INTEGER NOT NULL
  )`);
  legacy.close();

  const db = openDatabase(dbFile);
  const store = createStore(db, { now: () => NOW });
  store.insertWindow({
    id: 'win_m', app: null, fromAt: NOW - 1000, toAt: NOW,
    eventCount: 2, trigger: 'burst', status: 'analyzed', createdAt: NOW,
  });
  store.saveAnalysis({
    id: 'ana_m', windowId: 'win_m', model: 'demo', status: 'ok',
    latencyMs: 12, promptChars: 200, promptTokens: 90, completionTokens: 30,
    dropped: [{ intent: 'bad', reason: 'test' }], candidatesCount: 1, raw: '{}', error: null, createdAt: NOW,
  });
  const wins = store.listWindowsWithAnalyses();
  assert.equal(wins[0].latestAnalysis.promptTokens, 90);
  assert.equal(wins[0].latestAnalysis.dropped[0].intent, 'bad');

  store.insertCandidate({
    id: 'cand_u', analysisId: 'ana_m', windowId: 'win_m', intent: 'ledger.capture_plan',
    label: '想补记账', rawConfidence: 0.8, confidence: 0.8, rationale: '测试理由',
    evidence: ['evt_1'], suggestedAction: {}, fingerprint: 'fp1', status: 'accepted',
    feedback: 'useful', createdAt: NOW, updatedAt: NOW, expiresAt: NOW + 1000,
  });
  const fb = store.feedbackStats();
  assert.equal(fb.useful, 1);
  assert.equal(fb.precisionRate, 1);
  assert.equal(store.recentFeedback().length, 1);
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});
