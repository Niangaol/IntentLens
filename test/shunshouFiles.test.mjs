import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createShunshouAdapter } from '../src/adapters/shunshouFiles.mjs';
import { tempDir, writeJson } from './helpers.mjs';

const NOW = Date.parse('2026-11-28T19:06:00+08:00');

function plannerDoc(eventIds = []) {
  return {
    state: {
      version: 1,
      events: eventIds,
      courseRules: [],
      focusSessions: [],
      countdowns: [],
      trips: [],
      serviceEntries: [],
      preferences: { focusMinutes: 25 },
      reminderReceipts: [],
    },
    revision: 1,
    serverId: 'server-1',
    entityVersions: {},
    receipts: [],
  };
}

function ledgerDoc(records = []) {
  return {
    ledger: { version: 1, records, workplaces: [], settings: { hourlyRateCents: 3000 } },
    updatedAt: '2026-11-28T10:00:00.000Z',
  };
}

function scheduleEvent(id) {
  return {
    id,
    title: '复习高数',
    kind: 'event',
    location: '图书馆',
    start: NOW + 3600000,
    end: NOW + 7200000,
    allDay: false,
    timeZone: 'Asia/Shanghai',
    source: 'manual',
    sourceId: '',
  };
}

function ledgerRecord(id) {
  return {
    id,
    type: 'expense',
    date: '2026-11-28',
    title: '午饭',
    amountCents: 1850,
    category: '吃饭',
    source: 'manual',
  };
}

function paymentSample(id) {
  return {
    id,
    packageName: 'com.eg.android.AlipayGphone',
    title: '支付宝',
    text: '付款成功 18.50 元',
    at: NOW - 60000,
    amountCents: 1850,
    direction: 'EXPENSE',
    merchant: '食堂',
    source: 'NOTIFICATION',
    note: '',
  };
}

function seed(dir) {
  writeJson(path.join(dir, 'planner.json'), plannerDoc());
  writeJson(path.join(dir, 'ledger.json'), ledgerDoc());
  writeJson(path.join(dir, 'samples.json'), []);
  writeJson(path.join(dir, 'agent-audit.json'), []);
}

test('首次观察只发一条基线事件，不补历史', async () => {
  const dir = tempDir('shunshou');
  seed(dir);
  const collected = [];
  const adapter = createShunshouAdapter({
    dir, pollMs: 100000, now: () => NOW,
    onEvents: async (events) => { collected.push(...events); return { inserted: events.length }; },
    logger: { warn() {}, info() {}, debug() {} },
  });
  await adapter.poll();
  assert.equal(collected.length, 1);
  assert.equal(collected[0].kind, 'engine.baseline');
  assert.equal(adapter.status().exists, true);
  assert.equal(adapter.status().baselineAt, NOW);
});

test('数据发生变化后产出对应的事件，且重复轮询不重复发', async () => {
  const dir = tempDir('shunshou');
  seed(dir);
  const collected = [];
  const adapter = createShunshouAdapter({
    dir, pollMs: 100000, now: () => NOW,
    onEvents: async (events) => { collected.push(...events); return { inserted: events.length }; },
    logger: { warn() {}, info() {}, debug() {} },
  });
  await adapter.poll();
  collected.length = 0;

  const planner = plannerDoc([scheduleEvent('evt-schedule-1')]);
  planner.revision = 2;
  writeJson(path.join(dir, 'planner.json'), planner);
  writeJson(path.join(dir, 'ledger.json'), ledgerDoc([ledgerRecord('rec-1')]));
  writeJson(path.join(dir, 'samples.json'), [paymentSample('sample-1')]);
  writeJson(path.join(dir, 'agent-audit.json'), [{
    at: '2026-11-28T11:05:00.000Z', actor: '内置助手', actorKind: 'session',
    tool: 'ledger_add_expense', summary: '{"amountYuan":18.5}', ok: true, error: null, revision: 3,
  }]);

  await adapter.poll();
  const kinds = collected.map((event) => event.kind).sort();
  assert.deepEqual(kinds, ['agent.call', 'data.create', 'data.create', 'system.payment']);
  const schedule = collected.find((event) => event.domain === 'schedule');
  assert.equal(schedule.target, '复习高数');
  assert.equal(schedule.payload.revision, 2);
  const payment = collected.find((event) => event.kind === 'system.payment');
  assert.equal(payment.payload.amountCents, 1850);
  assert.equal(payment.occurredAt, NOW - 60000);
  const audit = collected.find((event) => event.kind === 'agent.call');
  assert.equal(audit.payload.tool, 'ledger_add_expense');

  collected.length = 0;
  await adapter.poll();
  assert.equal(collected.length, 0);
});

test('专注状态变化被算成 data.update', async () => {
  const dir = tempDir('shunshou');
  seed(dir);
  const collected = [];
  const adapter = createShunshouAdapter({
    dir, pollMs: 100000, now: () => NOW,
    onEvents: async (events) => { collected.push(...events); return { inserted: events.length }; },
    logger: { warn() {}, info() {}, debug() {} },
  });
  await adapter.poll();
  collected.length = 0;

  const base = plannerDoc();
  base.state.focusSessions = [{
    id: 'focus-1', task: '写代码', minutes: 25, startedAt: NOW - 1500000,
    status: 'running', segments: [{ start: NOW - 1500000, end: null }], owner: 'me', epoch: 1,
  }];
  base.revision = 2;
  writeJson(path.join(dir, 'planner.json'), base);
  await adapter.poll();
  assert.equal(collected.length, 1);
  assert.equal(collected[0].kind, 'data.create');
  assert.equal(collected[0].domain, 'focus');

  collected.length = 0;
  const done = structuredClone(base);
  done.state.focusSessions[0].status = 'completed';
  done.state.focusSessions[0].segments[0].end = NOW - 60000;
  done.revision = 3;
  writeJson(path.join(dir, 'planner.json'), done);
  await adapter.poll();
  assert.equal(collected.length, 1);
  assert.equal(collected[0].kind, 'data.update');
  assert.equal(collected[0].payload.statusBefore, 'running');
  assert.equal(collected[0].payload.statusAfter, 'completed');
});

test('目录不存在时安静空转，不抛异常', async () => {
  const dir = path.join(tempDir('missing'), 'not-there');
  const adapter = createShunshouAdapter({
    dir, pollMs: 100000, now: () => NOW,
    onEvents: async () => ({ inserted: 0 }),
    logger: { warn() {}, info() {}, debug() {} },
  });
  await adapter.poll();
  assert.equal(adapter.status().exists, false);
  assert.equal(adapter.status().lastPollAt, NOW);
});

test('坏 JSON 不会让适配器崩掉，修好后继续工作', async () => {
  const dir = tempDir('shunshou');
  seed(dir);
  fs.writeFileSync(path.join(dir, 'ledger.json'), '{坏掉的');
  const collected = [];
  const adapter = createShunshouAdapter({
    dir, pollMs: 100000, now: () => NOW,
    onEvents: async (events) => { collected.push(...events); return { inserted: events.length }; },
    logger: { warn() {}, info() {}, debug() {} },
  });
  await adapter.poll();
  assert.ok(adapter.status().lastError.includes('ledger.json'));
  writeJson(path.join(dir, 'ledger.json'), ledgerDoc([ledgerRecord('rec-1')]));
  collected.length = 0;
  await adapter.poll();
  assert.ok(collected.some((event) => event.domain === 'ledger'));
});
