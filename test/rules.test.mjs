import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_RULES } from '../src/config.mjs';
import { localClock, detectTrigger, computeFeatures, sequenceHits, createScheduler } from '../src/rules.mjs';
import { openDatabase, createStore } from '../src/db.mjs';

const NOW = Date.parse('2026-11-28T19:06:00+08:00');
const ZONE = 'Asia/Shanghai';

function event(index, patch = {}) {
  return {
    id: `evt_${index}`,
    app: 'shunshou',
    kind: 'data.create',
    domain: 'ledger',
    target: '午饭',
    source: 'data',
    occurredAt: NOW - (10 - index) * 60 * 1000,
    payload: {},
    ...patch,
  };
}

test('本地时钟按指定时区输出日期与时刻', () => {
  const clock = localClock(NOW, ZONE);
  assert.equal(clock.date, '2026-11-28');
  assert.equal(clock.hhmm, '19:06');
  assert.equal(clock.minutes, 19 * 60 + 6);
});

test('突发有效操作会触发 burst', () => {
  const events = Array.from({ length: 6 }, (_, index) => event(index));
  const result = detectTrigger({ events, now: NOW, rules: DEFAULT_RULES, state: {}, timeZone: ZONE });
  assert.equal(result.trigger, 'burst');
});

test('纯页面浏览不算有效操作，不触发', () => {
  const events = Array.from({ length: 8 }, (_, index) => event(index, { kind: 'ui.route.enter', source: 'ui', domain: null }));
  const result = detectTrigger({ events, now: NOW, rules: DEFAULT_RULES, state: {}, timeZone: ZONE });
  assert.equal(result, null);
});

test('重复出现的操作序列触发 sequence', () => {
  const events = [
    event(0, { kind: 'data.create' }),
    event(1, { kind: 'ui.click', source: 'ui', domain: null }),
    event(2, { kind: 'data.create', occurredAt: NOW - 2 * 60 * 1000 }),
    event(3, { kind: 'ui.click', source: 'ui', domain: null, occurredAt: NOW - 60 * 1000 }),
  ];
  const hits = sequenceHits(events);
  assert.equal(hits[0].count, 2);
  const result = detectTrigger({ events, now: NOW, rules: DEFAULT_RULES, state: {}, timeZone: ZONE });
  assert.equal(result.trigger, 'sequence');
});

test('表单放弃、报错、连续搜索都会触发 residue', () => {
  const abandoned = detectTrigger({
    events: [event(0), event(1, { kind: 'ui.form.abandon', source: 'ui', domain: null })],
    now: NOW, rules: DEFAULT_RULES, state: {}, timeZone: ZONE,
  });
  assert.equal(abandoned.trigger, 'residue');
  const searches = detectTrigger({
    events: [event(0, { kind: 'ui.search', source: 'ui' }), event(1, { kind: 'ui.search', source: 'ui' }), event(2, { kind: 'ui.search', source: 'ui' })],
    now: NOW, rules: DEFAULT_RULES, state: {}, timeZone: ZONE,
  });
  assert.equal(searches.trigger, 'residue');
});

test('晚间到点触发每日复盘', () => {
  const late = Date.parse('2026-11-28T22:30:00+08:00');
  const events = [event(0, { occurredAt: late - 60000 }), event(1, { occurredAt: late - 30000 })];
  const result = detectTrigger({ events, now: late, rules: DEFAULT_RULES, state: { dailyKey: '2026-11-27' }, timeZone: ZONE });
  assert.equal(result.trigger, 'daily');
  const again = detectTrigger({ events, now: late, rules: DEFAULT_RULES, state: { dailyKey: '2026-11-28' }, timeZone: ZONE });
  assert.notEqual(again?.trigger, 'daily');
});

test('早间窗口只到中午', () => {
  const morning = Date.parse('2026-11-28T08:30:00+08:00');
  const events = [event(0, { occurredAt: morning - 60000 }), event(1, { occurredAt: morning - 30000 })];
  assert.equal(detectTrigger({ events, now: morning, rules: DEFAULT_RULES, state: {}, timeZone: ZONE }).trigger, 'morning');
  const evening = Date.parse('2026-11-28T14:00:00+08:00');
  const eveningEvents = [event(0, { occurredAt: evening - 60000 }), event(1, { occurredAt: evening - 30000 })];
  assert.notEqual(detectTrigger({ events: eveningEvents, now: evening, rules: DEFAULT_RULES, state: {}, timeZone: ZONE })?.trigger, 'morning');
});

test('长时间没有分析且有一定操作量会走静默梳理', () => {
  const events = [event(0), event(1), event(2)];
  const result = detectTrigger({
    events, now: NOW, rules: DEFAULT_RULES,
    state: { lastAnalysisAt: NOW - 3 * 3600 * 1000 }, timeZone: ZONE,
  });
  assert.equal(result.trigger, 'quiet');
});

test('特征汇总给出类型、领域与序列', () => {
  const features = computeFeatures([
    event(0), event(1, { domain: 'schedule' }), event(2, { kind: 'ui.click', source: 'ui', domain: null }),
  ]);
  assert.equal(features.total, 3);
  assert.equal(features.informative, 3);
  assert.ok(features.byDomain.some((item) => item[0] === 'ledger'));
  assert.ok(Array.isArray(features.sequences));
});

test('调度器在触发后建窗并调用分析器', async () => {
  const db = openDatabase(':memory:');
  const store = createStore(db, { now: () => NOW });
  const events = Array.from({ length: 6 }, (_, index) => ({
    id: `evt_${index}`, app: 'shunshou', session: 'desktop', source: 'data', kind: 'data.create',
    domain: 'ledger', target: '午饭', actor: 'app',
    occurredAt: NOW - 60000 - index * 1000, payload: {}, dedupeKey: null, schemaVersion: 1,
  }));
  store.insertEvents(events);
  const calls = [];
  const analyzer = {
    async analyzeWindow(id) { calls.push(id); return { status: 'ok', candidates: [] }; },
  };
  const scheduler = createScheduler({
    store,
    getConfig: () => ({ model: { enabled: true }, rules: DEFAULT_RULES, retentionDays: 30 }),
    analyzer,
    logger: { warn() {}, info() {} },
    now: () => NOW,
    tickMs: 100000,
    timeZone: ZONE,
  });
  const first = await scheduler.tick();
  assert.equal(first.trigger, 'burst');
  assert.equal(calls.length, 1);
  const window = store.listWindows()[0];
  assert.equal(window.status, 'analyzed');
  assert.equal(window.app, null);
  const state = store.getKV('scheduler');
  assert.equal(state.lastAnalysisAt, NOW);
  assert.equal(state.calls.length, 1);
  const second = await scheduler.tick();
  assert.ok(second.skipped);
  db.close();
});

test('模型未启用时调度器不建窗', async () => {
  const db = openDatabase(':memory:');
  const store = createStore(db, { now: () => NOW });
  const scheduler = createScheduler({
    store,
    getConfig: () => ({ model: { enabled: false }, rules: DEFAULT_RULES, retentionDays: 30 }),
    analyzer: { async analyzeWindow() { throw new Error('不该被调用'); } },
    logger: { warn() {}, info() {} },
    now: () => NOW,
    tickMs: 100000,
    timeZone: ZONE,
  });
  const result = await scheduler.tick();
  assert.equal(result.skipped, 'model_disabled');
  assert.equal(store.listWindows().length, 0);
  db.close();
});
