import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase, createStore } from '../src/db.mjs';
import { defaultConfig } from '../src/config.mjs';
import { createAnalyzer, adjustConfidence, computeFeedbackFactor } from '../src/analyze.mjs';
import { ModelError } from '../src/model.mjs';

const NOW = Date.parse('2026-11-28T19:06:00+08:00');
const ZONE = 'Asia/Shanghai';

function baseEvent(index, patch = {}) {
  return {
    id: `evt_${index}`,
    app: 'shunshou',
    session: 'desktop',
    source: 'data',
    kind: 'data.create',
    domain: 'ledger',
    target: '午饭',
    actor: 'app',
    occurredAt: NOW - 60000 - index * 1000,
    payload: { amountCents: 1850 },
    dedupeKey: `k${index}`,
    schemaVersion: 1,
    ...patch,
  };
}

function mode(content) {
  return () => ({
    complete: async () => ({
      content: typeof content === 'function' ? content() : content,
      latencyMs: 33,
      usage: { prompt_tokens: 100, completion_tokens: 20 },
      model: 'fake',
    }),
  });
}

function setup({ configPatch = {}, content = null, throwError = null, events: customEvents = null, contents = null } = {}) {
  const db = openDatabase(':memory:');
  const store = createStore(db, { now: () => NOW });
  const config = defaultConfig();
  Object.assign(config, configPatch);
  const events = customEvents ?? Array.from({ length: 6 }, (_, index) => baseEvent(index));
  store.insertEvents(events);
  store.insertWindow({
    id: 'win_1', app: 'shunshou', fromAt: NOW - 10 * 60000, toAt: NOW,
    eventCount: events.length, trigger: 'burst', status: 'pending', createdAt: NOW,
  });
  let calls = 0;
  const analyzer = createAnalyzer({
    store,
    getConfig: () => config,
    now: () => NOW,
    timeZone: ZONE,
    logger: { info() {}, warn() {}, error() {} },
    createModel: throwError
      ? () => ({ complete: async () => { throw throwError; } })
      : () => ({
        complete: async () => {
          const chosen = contents
            ? contents[Math.min(calls, contents.length - 1)]
            : (content ?? JSON.stringify({
              candidates: [{
                intent: 'ledger.capture_plan',
                confidence: 0.8,
                rationale: '十分钟内连着改了账本',
                evidence: [events[0].id, events[1].id],
                suggestedAction: { type: 'navigate', label: '去记账', target: 'ledger' },
              }],
            }));
          calls += 1;
          return {
            content: typeof chosen === 'string' ? chosen : JSON.stringify(chosen),
            latencyMs: 33,
            usage: { prompt_tokens: 100, completion_tokens: 20 },
            model: 'fake',
          };
        },
      }),
  });
  return { db, store, config, analyzer, events };
}

test('置信度按证据密度与新鲜度校准', () => {
  assert.equal(adjustConfidence({ raw: 1, evidenceCount: 6, total: 6, lastAt: NOW, now: NOW }), 1);
  const stale = adjustConfidence({ raw: 1, evidenceCount: 1, total: 10, lastAt: NOW - 3600000, now: NOW });
  assert.ok(stale < 0.9);
  assert.ok(stale > 0.7);
});

test('分析窗口后写入候选与分析记录', async () => {
  const { db, store, analyzer, events } = setup();
  const result = await analyzer.analyzeWindow('win_1');
  assert.equal(result.status, 'ok');
  assert.equal(result.candidates.length, 1);
  const candidate = result.candidates[0];
  assert.equal(candidate.intent, 'ledger.capture_plan');
  assert.equal(candidate.label, '想补记账');
  assert.deepEqual(candidate.evidence, [events[0].id, events[1].id]);
  assert.ok(candidate.confidence > 0.6 && candidate.confidence < 0.8);
  assert.equal(store.listCandidates().length, 1);
  const analysis = store.listAnalyses({ windowId: 'win_1' })[0];
  assert.equal(analysis.status, 'ok');
  assert.equal(analysis.candidatesCount, 1);
  assert.ok(analysis.promptChars > 0);
  db.close();
});

test('同一天同一证据的重复候选会被合并', async () => {
  const { db, store, analyzer } = setup();
  const first = await analyzer.analyzeWindow('win_1');
  const second = await analyzer.analyzeWindow('win_1');
  assert.equal(first.candidates.length, 1);
  assert.equal(second.candidates.length, 0);
  assert.equal(second.merged.length, 1);
  assert.equal(store.listCandidates().length, 1);
  const merged = store.listCandidates()[0];
  assert.ok(merged.confidence > first.candidates[0].confidence);
  assert.ok(merged.confidence <= 0.95);
  db.close();
});

test('两次分析证据重叠过半时合并为同一条候选', async () => {
  const events = [
    baseEvent(0),
    baseEvent(1, { target: '食堂' }),
    baseEvent(2, { target: '地铁' }),
    baseEvent(3), baseEvent(4), baseEvent(5),
  ];
  const first = {
    candidates: [{
      intent: 'ledger.capture_plan', confidence: 0.7, rationale: '第一次',
      evidence: [events[0].id, events[1].id], suggestedAction: { type: 'none' },
    }],
  };
  const second = {
    candidates: [{
      intent: 'ledger.capture_plan', confidence: 0.62, rationale: '第二次',
      evidence: [events[0].id, events[2].id], suggestedAction: { type: 'none' },
    }],
  };
  const { db, store, analyzer } = setup({ events, contents: [first, second] });
  const a = await analyzer.analyzeWindow('win_1');
  const b = await analyzer.analyzeWindow('win_1');
  assert.equal(a.candidates.length, 1);
  assert.equal(b.candidates.length, 0);
  assert.equal(b.merged.length, 1);
  const all = store.listCandidates();
  assert.equal(all.length, 1);
  assert.equal(all[0].evidence.length, 3);
  assert.ok(all[0].confidence > a.candidates[0].confidence);
  db.close();
});

test('十分钟内同一意图即使证据不重叠也合并', async () => {
  const events = [
    baseEvent(0), baseEvent(1, { target: '食堂' }),
    baseEvent(2, { target: '地铁' }), baseEvent(3), baseEvent(4), baseEvent(5),
  ];
  const first = {
    candidates: [{
      intent: 'ledger.capture_plan', confidence: 0.72, rationale: '先看到的一半',
      evidence: [events[0].id, events[1].id], suggestedAction: { type: 'none' },
    }],
  };
  const second = {
    candidates: [{
      intent: 'ledger.capture_plan', confidence: 0.64, rationale: '后来看到的一半',
      evidence: [events[2].id, events[3].id], suggestedAction: { type: 'none' },
    }],
  };
  const { db, store, analyzer } = setup({ events, contents: [first, second] });
  await analyzer.analyzeWindow('win_1');
  const b = await analyzer.analyzeWindow('win_1');
  assert.equal(b.candidates.length, 0);
  assert.equal(b.merged.length, 1);
  const all = store.listCandidates();
  assert.equal(all.length, 1);
  assert.equal(all[0].evidence.length, 4);
  db.close();
});

test('idle 候选一律丢弃', async () => {
  const events = Array.from({ length: 6 }, (_, index) => baseEvent(index));
  const content = {
    candidates: [
      { intent: 'idle', confidence: 0.42, evidence: [events[0].id, events[1].id], suggestedAction: { type: 'none' } },
      { intent: 'social.reply', confidence: 0.71, evidence: [events[2].id, events[3].id], suggestedAction: { type: 'navigate', label: '回消息', target: 'wechat' } },
    ],
  };
  const { db, store, analyzer } = setup({ events, content });
  const result = await analyzer.analyzeWindow('win_1');
  assert.equal(result.candidates.length, 1);
  assert.equal(result.candidates[0].intent, 'social.reply');
  assert.ok(result.dropped.some((item) => item.reason.includes('idle')));
  assert.equal(store.listCandidates().length, 1);
  db.close();
});

test('只有 idle 时也丢弃，不留空卡', async () => {
  const events = Array.from({ length: 6 }, (_, index) => baseEvent(index));
  const content = {
    candidates: [{ intent: 'idle', confidence: 0.9, evidence: [events[0].id], suggestedAction: { type: 'none' } }],
  };
  const { db, store, analyzer } = setup({ events, content });
  const result = await analyzer.analyzeWindow('win_1');
  assert.equal(result.candidates.length, 0);
  assert.equal(store.listCandidates().length, 0);
  assert.ok(result.dropped.some((item) => item.intent === 'idle'));
  db.close();
});

test('基线事件不进入分析，窗口只剩基线时判为空', async () => {
  const db = openDatabase(':memory:');
  const store = createStore(db, { now: () => NOW });
  store.insertEvents([{
    id: 'evt_base', app: 'vibetrace', session: 'desktop', source: 'engine', kind: 'engine.baseline',
    domain: 'system', target: '基线', actor: 'system', occurredAt: NOW - 1000,
    payload: { sessions: 1025, days: 7 }, dedupeKey: null, schemaVersion: 1,
  }]);
  store.insertWindow({
    id: 'win_base', app: null, fromAt: NOW - 10000, toAt: NOW,
    eventCount: 1, trigger: 'daily', status: 'pending', createdAt: NOW,
  });
  let called = false;
  const analyzer = createAnalyzer({
    store, getConfig: () => defaultConfig(), now: () => NOW, timeZone: ZONE,
    logger: { info() {}, warn() {}, error() {} },
    createModel: () => ({ complete: async () => { called = true; return { content: '{}', latencyMs: 1 }; } }),
  });
  const result = await analyzer.analyzeWindow('win_base');
  assert.equal(result.status, 'empty');
  assert.equal(called, false);
  db.close();
});

test('模型返回非 JSON 时记录 invalid_json 且不产生候选', async () => {
  const { db, store, analyzer } = setup({ content: '我觉得用户想记账' });
  const result = await analyzer.analyzeWindow('win_1');
  assert.equal(result.status, 'invalid_json');
  assert.equal(result.candidates.length, 0);
  assert.equal(store.listCandidates().length, 0);
  assert.equal(store.listAnalyses()[0].status, 'invalid_json');
  db.close();
});

test('模型报错时分析记录留档并向上抛出', async () => {
  const { db, store, analyzer } = setup({ throwError: new ModelError('timeout', '模型超时了') });
  await assert.rejects(() => analyzer.analyzeWindow('win_1'), /模型超时/);
  const analysis = store.listAnalyses()[0];
  assert.equal(analysis.status, 'error');
  assert.match(analysis.error, /timeout/);
  db.close();
});

test('模型未启用时只记录 disabled，不调用模型', async () => {
  const { db, store, analyzer, config } = setup({ configPatch: { model: { ...defaultConfig().model, enabled: false } } });
  const result = await analyzer.analyzeWindow('win_1');
  assert.equal(result.status, 'disabled');
  assert.equal(store.listCandidates().length, 0);
  assert.equal(store.listAnalyses()[0].status, 'disabled');
  assert.equal(config.model.enabled, false);
  db.close();
});

test('空窗口只记录 empty', async () => {
  const { db, store, analyzer } = setup();
  store.insertWindow({
    id: 'win_empty', app: 'shunshou', fromAt: NOW - 48 * 3600 * 1000, toAt: NOW - 47 * 3600 * 1000,
    eventCount: 0, trigger: 'manual', status: 'pending', createdAt: NOW,
  });
  const result = await analyzer.analyzeWindow('win_empty');
  assert.equal(result.status, 'empty');
  db.close();
});

test('手动分析会建一个 manual 窗口，范围非法时拒绝', async () => {
  const { db, store, analyzer } = setup();
  await assert.rejects(() => analyzer.analyzeRange({ from: NOW, to: NOW - 1000 }), (error) => error.code === 'invalid_range');
  await assert.rejects(() => analyzer.analyzeRange({ from: NOW - 48 * 3600 * 1000, to: NOW }), (error) => error.code === 'range_too_wide');
  const result = await analyzer.analyzeRange({ from: NOW - 10 * 60000, to: NOW });
  assert.equal(result.status, 'ok');
  const manual = store.listWindows({ status: 'analyzed' }).find((window) => window.trigger === 'manual');
  assert.ok(manual);
  db.close();
});

test('反馈校准因子根据历史有用率平滑调整置信度', () => {
  assert.equal(computeFeedbackFactor(null), 1);
  assert.equal(computeFeedbackFactor({ useful: 1, notUseful: 0 }), 1);
  assert.ok(computeFeedbackFactor({ useful: 8, notUseful: 0 }) > 1.05);
  assert.ok(computeFeedbackFactor({ useful: 0, notUseful: 8 }) < 0.9);
});

test('历史反馈会注入提示词并持久化真实 token 用量', async () => {
  const events = Array.from({ length: 4 }, (_, index) => baseEvent(index));
  const db = openDatabase(':memory:');
  const store = createStore(db, { now: () => NOW });
  store.insertEvents(events);
  store.insertWindow({
    id: 'win_fb', app: 'shunshou', fromAt: NOW - 10 * 60000, toAt: NOW,
    eventCount: events.length, trigger: 'burst', status: 'pending', createdAt: NOW,
  });
  store.insertCandidate({
    id: 'cand_old', analysisId: 'ana_old', windowId: null, intent: 'ledger.capture_plan',
    label: '想补记账', rawConfidence: 0.7, confidence: 0.7, rationale: '之前算对了',
    evidence: [events[0].id], suggestedAction: {}, fingerprint: 'fp_old', status: 'accepted',
    feedback: 'useful', createdAt: NOW - 3 * 3600 * 1000, updatedAt: NOW - 1000, expiresAt: NOW + 100000,
  });

  let capturedPrompt = '';
  const analyzer = createAnalyzer({
    store,
    getConfig: () => defaultConfig(),
    now: () => NOW,
    timeZone: ZONE,
    logger: { info() {}, warn() {}, error() {} },
    createModel: () => ({
      complete: async (messages) => {
        capturedPrompt = messages.map((m) => m.content).join('\n');
        return {
          content: JSON.stringify({
            candidates: [{ intent: 'ledger.capture_plan', confidence: 0.8, evidence: [events[0].id], rationale: '补记一笔' }],
          }),
          latencyMs: 25,
          usage: { prompt_tokens: 300, completion_tokens: 55 },
        };
      },
    }),
  });

  const res = await analyzer.analyzeWindow('win_fb');
  assert.match(capturedPrompt, /近期用户反馈参考/);
  assert.equal(res.promptTokens, 300);
  assert.equal(res.completionTokens, 55);
  const saved = store.listAnalyses({ windowId: 'win_fb' })[0];
  assert.equal(saved.promptTokens, 300);
  assert.equal(saved.completionTokens, 55);
  db.close();
});
