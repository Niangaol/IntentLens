import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createShunshouAdapter } from '../src/adapters/shunshouFiles.mjs';
import { projectRoot, tempDir } from './helpers.mjs';

const NOW = Date.parse('2026-11-28T19:06:00+08:00');
const fixtureDir = path.join(projectRoot, 'fixtures', 'shunshou');

test('仓库里的顺手样例能被适配器完整读入并建基线', async () => {
  const dir = tempDir('fixtures');
  for (const file of fs.readdirSync(fixtureDir)) {
    fs.copyFileSync(path.join(fixtureDir, file), path.join(dir, file));
  }
  const collected = [];
  const adapter = createShunshouAdapter({
    dir, pollMs: 100000, now: () => NOW,
    onEvents: async (events) => { collected.push(...events); return { inserted: events.length }; },
    logger: { warn() {}, info() {}, debug() {} },
  });
  await adapter.poll();
  assert.equal(collected.length, 1);
  const baseline = collected[0];
  assert.equal(baseline.kind, 'engine.baseline');
  assert.equal(baseline.payload.planner.revision, 12);
  assert.equal(baseline.payload.ledger.records, 2);
  assert.equal(baseline.payload.samples.count, 2);
  assert.equal(baseline.payload.audit.count, 2);
});

test('样例数据里的账本记录能产出可读事件', async () => {
  const dir = tempDir('fixtures');
  for (const file of fs.readdirSync(fixtureDir)) {
    fs.copyFileSync(path.join(fixtureDir, file), path.join(dir, file));
  }
  const collected = [];
  const adapter = createShunshouAdapter({
    dir, pollMs: 100000, now: () => NOW,
    onEvents: async (events) => { collected.push(...events); return { inserted: events.length }; },
    logger: { warn() {}, info() {}, debug() {} },
  });
  await adapter.poll();
  collected.length = 0;
  // 再写一版账本，加一条支出。
  const ledgerPath = path.join(dir, 'ledger.json');
  const ledger = JSON.parse(fs.readFileSync(ledgerPath, 'utf8'));
  ledger.ledger.records.push({
    id: 'record-demo-expense-2', type: 'expense', date: '2026-11-28',
    title: '地铁', amountCents: 400, category: '交通', source: 'manual',
  });
  ledger.updatedAt = '2026-11-28T09:10:00.000Z';
  fs.writeFileSync(ledgerPath, JSON.stringify(ledger));
  await adapter.poll();
  assert.equal(collected.length, 1);
  assert.equal(collected[0].kind, 'data.create');
  assert.equal(collected[0].domain, 'ledger');
  assert.equal(collected[0].payload.amountCents, 400);
  assert.equal(collected[0].payload.title, '地铁');
});
