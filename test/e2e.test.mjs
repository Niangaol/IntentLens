import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { openDatabase, createStore } from '../src/db.mjs';
import { defaultConfig } from '../src/config.mjs';
import { normalizeEvent } from '../src/events.mjs';
import { createAnalyzer } from '../src/analyze.mjs';
import { createShunshouAdapter } from '../src/adapters/shunshouFiles.mjs';
import { projectRoot, tempDir } from './helpers.mjs';

const fixtureDir = path.join(projectRoot, 'fixtures', 'shunshou');

function mockModelServer() {
  const server = http.createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => { body += chunk; });
    request.on('end', () => {
      let ids = [];
      try {
        const parsed = JSON.parse(body);
        const user = parsed.messages?.find((message) => message.role === 'user')?.content ?? '';
        ids = [...new Set([...user.matchAll(/evt_[a-z0-9_]+/gi)].map((match) => match[0]))];
      } catch { /* 忽略。 */ }
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({
        model: 'e2e-mock',
        choices: [{
          message: {
            content: JSON.stringify({
              candidates: [{
                intent: 'ledger.capture_plan',
                confidence: 0.66,
                rationale: '新增了一笔午饭支出',
                evidence: ids.slice(0, 2),
                suggestedAction: { type: 'navigate', label: '去记账', target: 'ledger' },
              }],
            }),
          },
        }],
        usage: { prompt_tokens: 120, completion_tokens: 12 },
      }));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({
      server,
      baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    }));
  });
}

test('端到端：采集适配器 → 事件表 → 真模型客户端 → 候选落库', async (t) => {
  const dir = tempDir('e2e-data');
  for (const file of fs.readdirSync(fixtureDir)) {
    fs.copyFileSync(path.join(fixtureDir, file), path.join(dir, file));
  }
  const mock = await mockModelServer();
  t.after(() => new Promise((resolve) => mock.server.close(resolve)));

  const config = defaultConfig();
  config.dataDir = dir;
  config.model.baseUrl = mock.baseUrl;
  config.model.model = 'e2e-mock';
  config.model.enabled = true;
  const db = openDatabase(path.join(dir, 'intent.db'));
  const store = createStore(db);

  const ingest = async (rawEvents) => {
    const stamp = Date.now();
    const accepted = rawEvents
      .map((raw) => normalizeEvent(raw, { now: stamp, defaultApp: 'shunshou' }))
      .filter((item) => item.ok)
      .map((item) => item.event);
    return store.insertEvents(accepted);
  };

  const adapter = createShunshouAdapter({
    dir, pollMs: 100000, now: () => Date.now(),
    onEvents: ingest,
    logger: { warn() {}, info() {}, debug() {} },
  });

  await adapter.poll();
  assert.equal(store.listEvents({ kind: 'engine.baseline' }).length, 1);
  assert.equal(store.countEvents(), 1);

  // 模拟用户在顺手补了一笔支出。
  const ledgerPath = path.join(dir, 'ledger.json');
  const ledger = JSON.parse(fs.readFileSync(ledgerPath, 'utf8'));
  const at = new Date().toISOString();
  ledger.ledger.records.push({
    id: 'record-e2e-1', type: 'expense', date: '2026-11-28',
    title: '地铁', amountCents: 400, category: '交通', source: 'manual',
  });
  ledger.updatedAt = at;
  fs.writeFileSync(ledgerPath, JSON.stringify(ledger));

  await adapter.poll();
  const dataEvents = store.listEvents({ since: Date.now() - 60000, limit: 20 })
    .filter((item) => item.kind !== 'engine.baseline');
  assert.equal(dataEvents.length, 1);
  assert.equal(dataEvents[0].kind, 'data.create');
  assert.equal(dataEvents[0].target, '地铁');

  const analyzer = createAnalyzer({
    store,
    getConfig: () => config,
    logger: { warn() {}, info() {}, error() {} },
  });
  const event = dataEvents[0];
  const result = await analyzer.analyzeRange({
    from: event.occurredAt - 1000,
    to: event.occurredAt + 1000,
  });
  assert.equal(result.status, 'ok');
  assert.equal(result.candidates.length, 1);
  const candidate = result.candidates[0];
  assert.equal(candidate.intent, 'ledger.capture_plan');
  assert.ok(candidate.evidence.includes(event.id));
  assert.ok(candidate.evidence.length <= 2);
  assert.ok(candidate.confidence > 0.5);

  const stored = store.listCandidates();
  assert.equal(stored.length, 1);
  assert.equal(store.listAnalyses()[0].status, 'ok');
  db.close();
});
