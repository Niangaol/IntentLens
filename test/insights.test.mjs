import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase, createStore } from '../src/db.mjs';
import { computeInsights, exportDataset } from '../src/insights.mjs';

test('insights：计算 24h 节律、领域占比、高频链路、校准系数与脱敏导出', () => {
  const NOW = Date.parse('2026-12-10T14:00:00+08:00');
  const db = openDatabase(':memory:');
  const store = createStore(db, { now: () => NOW });

  store.insertEvents([
    {
      id: 'evt_i1', app: 'shunshou', session: 'web', source: 'data', kind: 'data.update',
      domain: 'focus', target: '写周报', actor: 'app', occurredAt: NOW - 20 * 60000,
      payload: {}, dedupeKey: null, schemaVersion: 1,
    },
    {
      id: 'evt_i2', app: 'shunshou', session: 'web', source: 'data', kind: 'data.create',
      domain: 'ledger', target: '13800138000 午饭', actor: 'app', occurredAt: NOW - 15 * 60000,
      payload: { note: '内部备注' }, dedupeKey: null, schemaVersion: 1,
    },
    {
      id: 'evt_i3', app: 'shunshou', session: 'web', source: 'data', kind: 'data.update',
      domain: 'focus', target: '看论文', actor: 'app', occurredAt: NOW - 10 * 60000,
      payload: {}, dedupeKey: null, schemaVersion: 1,
    },
    {
      id: 'evt_i4', app: 'shunshou', session: 'web', source: 'data', kind: 'data.create',
      domain: 'ledger', target: '晚饭', actor: 'app', occurredAt: NOW - 5 * 60000,
      payload: {}, dedupeKey: null, schemaVersion: 1,
    },
  ]);

  store.insertCandidate({
    id: 'cand_i1', analysisId: 'ana_1', windowId: null, intent: 'ledger.capture_plan',
    label: '想补记账', rawConfidence: 0.7, confidence: 0.75, rationale: '测试',
    evidence: ['evt_i2'], suggestedAction: {}, fingerprint: 'fp1', status: 'accepted',
    feedback: 'useful', createdAt: NOW - 4 * 60000, updatedAt: NOW - 3 * 60000, expiresAt: NOW + 100000,
  });

  const insights = computeInsights(store, { days: 7, now: NOW, timeZone: 'Asia/Shanghai' });
  assert.equal(insights.summary.totalEvents, 4);
  assert.equal(insights.summary.peakHour, 13);
  assert.equal(insights.hourlyRhythm[13].events + insights.hourlyRhythm[14].events, 4);
  assert.equal(insights.domainShare.length, 2);
  assert.ok(insights.topSequences.some((s) => s.sequence.includes('修改数据·专注 → 新增数据·账本') && s.count === 2));
  assert.equal(insights.intentMatrix[0].intent, 'ledger.capture_plan');
  assert.equal(insights.intentMatrix[0].feedbackFactor, 1);

  const exported = exportDataset(store, {
    days: 7,
    redact: true,
    privacy: { patterns: ['phone'], stripKeys: ['note'] },
    now: NOW,
  });
  assert.equal(exported.counts.events, 4);
  const targetEvent = exported.events.find((e) => e.id === 'evt_i2');
  assert.ok(targetEvent.target.includes('[[PHONE:'));
  assert.equal(targetEvent.payload.note, undefined);
  db.close();
});
