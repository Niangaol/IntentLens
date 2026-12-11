import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { openDatabase, createStore } from '../src/db.mjs';
import { normalizeEvent } from '../src/events.mjs';
import { createVibeTraceAdapter } from '../src/adapters/vibetrace.mjs';
import { aggregateSessions, summarizeDays, readUsageLines } from '../src/vibetrace.mjs';
import { tempDir } from './helpers.mjs';

const NOW = Date.parse('2026-11-28T21:00:00+08:00');

function row(overrides = {}) {
  return {
    start: '2026-11-23T09:00:00',
    end: '2026-11-23T09:10:00',
    duration_ms: 600000,
    exe: 'code.exe',
    app: 'VS Code',
    title: 'main.js',
    category: '编程',
    contact: null,
    ai_tool: null,
    active: true,
    window_state: 'normal',
    ...overrides,
  };
}

function writeDay(dir, day, rows) {
  const folder = path.join(dir, day);
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, 'usage.jsonl'), rows.map((item) => JSON.stringify(item)).join('\n') + '\n');
}

function appendDay(dir, day, rows) {
  fs.appendFileSync(path.join(dir, day, 'usage.jsonl'), rows.map((item) => JSON.stringify(item)).join('\n') + '\n');
}

test('会话按 exe 聚合成应用时长', () => {
  const apps = aggregateSessions([
    row(),
    row({ exe: 'chrome.exe', app: 'Chrome', category: '娱乐', duration_ms: 300000 }),
    row({ exe: 'code.exe', duration_ms: 60000 }),
  ]);
  assert.equal(apps.length, 2);
  assert.equal(apps[0].exe, 'code.exe');
  assert.equal(apps[0].seconds, 660);
  assert.equal(apps[0].sessions, 2);
  assert.equal(apps[1].seconds, 300);
});

test('最近若干天汇总按天倒序并带 top 应用', () => {
  const dir = tempDir('vt-sum');
  writeDay(dir, '2026-11-23', [row(), row({ exe: 'chrome.exe', app: 'Chrome', duration_ms: 300000 })]);
  writeDay(dir, '2026-11-25', [row({ start: '2026-11-25T20:00:00', end: '2026-11-25T20:30:00', duration_ms: 1800000 })]);
  const days = summarizeDays(dir, { limit: 7, maxApps: 3 });
  assert.equal(days.length, 2);
  assert.equal(days[0].day, '2026-11-25');
  assert.equal(days[0].totalSeconds, 1800);
  assert.equal(days[1].day, '2026-11-23');
  assert.equal(days[1].apps[0].app, 'VS Code');
});

test('按偏移增量读取 usage.jsonl，不完整的行留到下一轮', () => {
  const dir = tempDir('vt-read');
  writeDay(dir, '2026-11-23', [row()]);
  const file = path.join(dir, '2026-11-23', 'usage.jsonl');
  const first = readUsageLines(file, { offset: 0 });
  assert.equal(first.lines.length, 1);
  fs.appendFileSync(file, '{"partial":');
  const second = readUsageLines(file, { offset: first.offset, remainder: first.remainder });
  assert.equal(second.lines.length, 0);
  fs.appendFileSync(file, '"ok"}\n');
  const third = readUsageLines(file, { offset: second.offset, remainder: second.remainder });
  assert.equal(third.lines.length, 1);
  assert.equal(third.lines[0].ok, undefined);
  assert.equal(third.lines[0].partial, 'ok');
});

test('适配器首次回填最近几天，之后只追加新数据并可从断点续读', async () => {
  const dir = tempDir('vt-adapter');
  writeDay(dir, '2026-11-23', [row(), row({ exe: 'chrome.exe', app: 'Chrome', category: '娱乐', duration_ms: 300000 })]);
  writeDay(dir, '2026-11-24', [row({ start: '2026-11-24T10:00:00', end: '2026-11-24T10:10:00' })]);
  const db = openDatabase(':memory:');
  const store = createStore(db, { now: () => NOW });
  const collected = [];
  const ingest = async (raw) => {
    const accepted = raw
      .map((item) => normalizeEvent(item, { now: NOW, defaultApp: 'vibetrace' }))
      .filter((item) => item.ok)
      .map((item) => item.event);
    collected.push(...accepted);
    return store.insertEvents(accepted);
  };
  const adapter = createVibeTraceAdapter({
    dir, backfillDays: 7, minTotalSeconds: 30,
    onEvents: ingest, store, logger: { warn() {} }, now: () => NOW,
  });
  await adapter.poll();
  const baseline = collected.find((event) => event.kind === 'engine.baseline');
  assert.ok(baseline);
  assert.equal(baseline.payload.sessions, 3);
  const usage = collected.filter((event) => event.kind === 'system.usage');
  assert.equal(usage.length, 3);
  assert.ok(usage.every((event) => event.domain === 'device'));
  assert.equal(store.countEvents(), collected.length);

  collected.length = 0;
  appendDay(dir, '2026-11-24', [row({
    exe: 'wechat.exe', app: '微信', category: '社交', duration_ms: 120000,
    start: '2026-11-24T11:00:00', end: '2026-11-24T11:02:00',
  })]);
  await adapter.poll();
  assert.equal(collected.filter((event) => event.kind === 'system.usage').length, 1);
  const incremental = collected.find((event) => event.kind === 'system.usage');
  assert.equal(incremental.target, '微信');
  assert.equal(incremental.payload.seconds, 120);

  collected.length = 0;
  await adapter.poll();
  assert.equal(collected.length, 0);

  const restarted = createVibeTraceAdapter({
    dir, backfillDays: 7, minTotalSeconds: 30,
    onEvents: ingest, store, logger: { warn() {} }, now: () => NOW,
  });
  await restarted.poll();
  assert.equal(collected.length, 0);
  appendDay(dir, '2026-11-24', [row({
    exe: 'terminal.exe', app: 'Windows Terminal', category: '编程', duration_ms: 90000,
    start: '2026-11-24T12:00:00', end: '2026-11-24T12:01:30',
  })]);
  await restarted.poll();
  assert.equal(collected.filter((event) => event.kind === 'system.usage').length, 1);
  db.close();
});

test('缺结束时间的使用记录回退到当天中午，不会变成“现在”', async () => {
  const dir = tempDir('vt-time');
  writeDay(dir, '2026-11-23', [row({ start: '', end: '', duration_ms: 120000, exe: 'x.exe', app: 'X' })]);
  const db = openDatabase(':memory:');
  const store = createStore(db, { now: () => NOW });
  const collected = [];
  const adapter = createVibeTraceAdapter({
    dir, backfillDays: 3, minTotalSeconds: 0,
    onEvents: async (raw) => {
      const accepted = raw.map((item) => normalizeEvent(item, { now: NOW, defaultApp: 'vibetrace' })).filter((item) => item.ok).map((item) => item.event);
      collected.push(...accepted);
      return store.insertEvents(accepted);
    },
    store, logger: { warn() {} }, now: () => NOW,
  });
  await adapter.poll();
  const usage = collected.find((event) => event.kind === 'system.usage');
  assert.equal(usage.occurredAt, Date.parse('2026-11-23T12:00:00'));
  db.close();
});

test('目录不存在时安静空转', async () => {
  const dir = path.join(tempDir('vt-missing'), 'nope');
  const db = openDatabase(':memory:');
  const store = createStore(db);
  const adapter = createVibeTraceAdapter({
    dir, onEvents: async () => ({ inserted: 0 }), store, logger: { warn() {} }, now: () => NOW,
  });
  await adapter.poll();
  assert.equal(adapter.status().exists, false);
  assert.match(adapter.status().lastError, /不存在/);
  db.close();
});
