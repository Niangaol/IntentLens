import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { openDatabase, createStore } from '../src/db.mjs';
import { defaultConfig, saveConfig } from '../src/config.mjs';
import { createServer } from '../src/server.mjs';
import { projectRoot, tempDir } from './helpers.mjs';

const NOW = Date.parse('2026-11-28T19:06:00+08:00');

async function startServer(options = {}) {
  const dir = tempDir('server');
  const config = defaultConfig();
  config.model.enabled = false;
  Object.assign(config, options.configPatch || {});
  const configPath = path.join(dir, 'config.json');
  saveConfig(config, configPath);
  const runtime = { config };
  const db = openDatabase(':memory:');
  const store = createStore(db, { now: () => NOW });
  const analyzed = [];
  const analyzer = {
    async analyzeWindow(id) {
      analyzed.push(id);
      return { analysisId: 'ana_test', status: 'ok', candidates: [], merged: [], dropped: [] };
    },
    async analyzeRange(range) {
      return { analysisId: 'ana_range', status: 'ok', candidates: [], merged: [], range };
    },
    inFlightCount: () => 0,
  };
  const scheduler = { status: () => ({ running: false, state: {} }) };
  const server = createServer({
    store,
    runtime,
    analyzer,
    scheduler,
    adapters: () => [{ name: 'shunshou', status: () => ({ name: 'shunshou', exists: false, lastError: null, emitted: 0 }) }],
    logger: { warn() {}, error() {}, info() {} },
    configPath,
    panelDir: path.join(projectRoot, 'src', 'panel'),
    onConfigChange: () => {},
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;
  const admin = { Authorization: `Bearer ${config.adminToken}` };
  const ingest = { Authorization: `Bearer ${config.ingestToken}` };
  return {
    base, admin, ingest, config, runtime, store, analyzed, db,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

function validEvent(id = 'evt_1') {
  return {
    id, app: 'shunshou', session: 'desktop', source: 'data', kind: 'data.create',
    domain: 'ledger', target: '午饭', occurredAt: NOW - 60000, payload: { amountCents: 1850 },
  };
}

test('健康检查与面板页面不需要 token', async (t) => {
  const ctx = await startServer();
  t.after(() => ctx.close());
  const health = await fetch(`${ctx.base}/health`).then((response) => response.json());
  assert.equal(health.ok, true);
  assert.equal(health.service, 'intent-lens');
  assert.equal(health.db.events, 0);
  const page = await fetch(`${ctx.base}/`);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /意图镜/);
});

test('测试前端 /demo 可以直接打开', async (t) => {
  const ctx = await startServer();
  t.after(() => ctx.close());
  const response = await fetch(`${ctx.base}/demo`);
  assert.equal(response.status, 200);
  const html = await response.text();
  assert.match(html, /顺手 · 试验台/);
  assert.match(html, /意图批注/);
});

test('埋点 SDK /intent-beacon.js 可以正常访问', async (t) => {
  const ctx = await startServer();
  t.after(() => ctx.close());
  const response = await fetch(`${ctx.base}/intent-beacon.js`);
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type') || '', /javascript/);
  const code = await response.text();
  assert.match(code, /IntentLens/);
});

test('缺少 token 的接口请求返回 401', async (t) => {
  const ctx = await startServer();
  t.after(() => ctx.close());
  const response = await fetch(`${ctx.base}/api/events`);
  assert.equal(response.status, 401);
  const body = await response.json();
  assert.equal(body.ok, false);
});

test('批量摄取部分成功，并逐条返回失败原因', async (t) => {
  const ctx = await startServer();
  t.after(() => ctx.close());
  const response = await fetch(`${ctx.base}/api/events`, {
    method: 'POST',
    headers: { ...ctx.ingest, 'Content-Type': 'application/json' },
    body: JSON.stringify({ events: [validEvent('evt_1'), { kind: 'nope' }] }),
  });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.accepted, 1);
  assert.equal(body.inserted, 1);
  assert.equal(body.rejected.length, 1);
  assert.match(body.rejected[0].error, /未知事件类型/);
  const listed = await fetch(`${ctx.base}/api/events`, { headers: ctx.admin }).then((item) => item.json());
  assert.equal(listed.events.length, 1);
  const single = await fetch(`${ctx.base}/api/events/evt_1`, { headers: ctx.admin }).then((item) => item.json());
  assert.equal(single.event.target, '午饭');
  const missing = await fetch(`${ctx.base}/api/events/evt_none`, { headers: ctx.admin });
  assert.equal(missing.status, 404);
});

test('读接口用 adminToken，摄取用 ingestToken，够不着对方', async (t) => {
  const ctx = await startServer();
  t.after(() => ctx.close());
  const readWithIngest = await fetch(`${ctx.base}/api/events`, { headers: ctx.ingest });
  assert.equal(readWithIngest.status, 401);
  const configWithIngest = await fetch(`${ctx.base}/api/config`, { headers: ctx.ingest });
  assert.equal(configWithIngest.status, 401);
  const ingestWithAdmin = await fetch(`${ctx.base}/api/events`, {
    method: 'POST', headers: { ...ctx.admin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ events: [validEvent('evt_admin')] }),
  });
  assert.equal(ingestWithAdmin.status, 200);
});

test('模型配置对外打码，改规则后实时生效', async (t) => {
  const ctx = await startServer();
  t.after(() => ctx.close());
  ctx.runtime.config.model.apiKey = 'sk-secret-123456789';
  const config = await fetch(`${ctx.base}/api/config`, { headers: ctx.admin }).then((response) => response.json());
  assert.equal(config.config.model.hasApiKey, true);
  assert.ok(!JSON.stringify(config.config).includes('sk-secret-123456789'));
  const saved = await fetch(`${ctx.base}/api/config`, {
    method: 'PUT', headers: { ...ctx.admin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ rules: { burstMinEvents: 11 }, privacy: { redactBeforeModel: false } }),
  });
  assert.equal(saved.status, 200);
  assert.equal(ctx.runtime.config.rules.burstMinEvents, 11);
  assert.equal(ctx.runtime.config.privacy.redactBeforeModel, false);
  const rejected = await fetch(`${ctx.base}/api/config`, {
    method: 'PUT', headers: { ...ctx.admin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ port: 1 }),
  });
  assert.equal(rejected.status, 400);
});

test('手动分析窗口与候选反馈', async (t) => {
  const ctx = await startServer();
  t.after(() => ctx.close());
  ctx.store.insertEvents([{
    id: 'evt_1', app: 'shunshou', session: '', source: 'data', kind: 'data.create',
    domain: 'ledger', target: '午饭', actor: 'app', occurredAt: NOW, recordedAt: NOW,
    payload: {}, dedupeKey: null, schemaVersion: 1,
  }]);
  ctx.store.insertWindow({
    id: 'win_1', app: 'shunshou', fromAt: NOW - 1000, toAt: NOW, eventCount: 1,
    trigger: 'burst', status: 'pending', createdAt: NOW,
  });
  const analyzed = await fetch(`${ctx.base}/api/analyze`, {
    method: 'POST', headers: { ...ctx.admin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ windowId: 'win_1' }),
  }).then((response) => response.json());
  assert.equal(analyzed.ok, true);
  assert.deepEqual(ctx.analyzed, ['win_1']);

  ctx.store.insertCandidate({
    id: 'cand_1', analysisId: 'ana_test', windowId: 'win_1', intent: 'ledger.capture_plan',
    label: '想补记账', rawConfidence: 0.6, confidence: 0.6, rationale: '看了两次账本',
    evidence: ['evt_1'], suggestedAction: {}, fingerprint: 'fp', status: 'new', feedback: null,
    createdAt: NOW, updatedAt: NOW, expiresAt: NOW + 1000,
  });
  const bad = await fetch(`${ctx.base}/api/candidates/cand_1/feedback`, {
    method: 'POST', headers: { ...ctx.admin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ verdict: 'whatever' }),
  });
  assert.equal(bad.status, 400);
  const good = await fetch(`${ctx.base}/api/candidates/cand_1/feedback`, {
    method: 'POST', headers: { ...ctx.admin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ verdict: 'useful' }),
  }).then((response) => response.json());
  assert.equal(good.candidate.status, 'accepted');
  const listed = await fetch(`${ctx.base}/api/candidates?status=accepted`, { headers: ctx.admin }).then((response) => response.json());
  assert.equal(listed.candidates.length, 1);
});

test('CORS 只放行本地来源', async (t) => {
  const ctx = await startServer();
  t.after(() => ctx.close());
  const preflight = await fetch(`${ctx.base}/api/events`, {
    method: 'OPTIONS',
    headers: { Origin: 'http://localhost:5173', 'Access-Control-Request-Method': 'POST' },
  });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), 'http://localhost:5173');
  const denied = await fetch(`${ctx.base}/api/events`, {
    method: 'POST',
    headers: { Origin: 'http://evil.example', ...ctx.ingest, 'Content-Type': 'application/json' },
    body: JSON.stringify({ events: [validEvent('evt_x')] }),
  });
  assert.equal(denied.status, 403);
});

test('请求体超限返回 413', async (t) => {
  const ctx = await startServer();
  t.after(() => ctx.close());
  const huge = { events: Array.from({ length: 1 }, () => validEvent('evt_big')) };
  huge.events[0].payload = { text: 'x'.repeat(300000) };
  const response = await fetch(`${ctx.base}/api/events`, {
    method: 'POST', headers: { ...ctx.ingest, 'Content-Type': 'application/json' },
    body: JSON.stringify(huge),
  });
  assert.equal(response.status, 413);
});

test('/api/vibetrace/days 汇总指定目录的使用数据', async (t) => {
  const dir = tempDir('vt-api');
  const day = '2026-11-23';
  fs.mkdirSync(path.join(dir, day), { recursive: true });
  const rows = [
    { start: '2026-11-23T09:00:00', end: '2026-11-23T09:10:00', duration_ms: 600000, exe: 'code.exe', app: 'VS Code', category: '编程', active: true },
    { start: '2026-11-23T09:10:00', end: '2026-11-23T09:15:00', duration_ms: 300000, exe: 'chrome.exe', app: 'Chrome', category: '娱乐', active: true },
  ];
  fs.writeFileSync(path.join(dir, day, 'usage.jsonl'), rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
  const ctx = await startServer({ configPatch: { adapters: { vibetrace: { enabled: false, dir } } } });
  t.after(() => ctx.close());
  const body = await fetch(`${ctx.base}/api/vibetrace/days?limit=7`, { headers: ctx.admin }).then((response) => response.json());
  assert.equal(body.ok, true);
  assert.equal(body.dir, dir);
  assert.equal(body.days.length, 1);
  assert.equal(body.days[0].day, day);
  assert.equal(body.days[0].totalSeconds, 900);
  assert.equal(body.days[0].apps[0].app, 'VS Code');
});

test('清空数据接口按 scope 生效', async (t) => {
  const ctx = await startServer();
  t.after(() => ctx.close());
  await fetch(`${ctx.base}/api/events`, {
    method: 'POST', headers: { ...ctx.ingest, 'Content-Type': 'application/json' },
    body: JSON.stringify({ events: [validEvent('evt_1')] }),
  });
  const cleared = await fetch(`${ctx.base}/api/data`, {
    method: 'DELETE', headers: { ...ctx.admin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ scope: 'all' }),
  }).then((response) => response.json());
  assert.equal(cleared.ok, true);
  const listed = await fetch(`${ctx.base}/api/events`, { headers: ctx.admin }).then((response) => response.json());
  assert.equal(listed.events.length, 0);
});

test('统计接口带出调用与费用估算字段', async (t) => {
  const ctx = await startServer();
  t.after(() => ctx.close());
  ctx.store.saveAnalysis({
    id: 'ana_1', windowId: null, model: 'demo', status: 'ok',
    latencyMs: 10, promptChars: 1600, candidatesCount: 1, raw: '', error: null, createdAt: NOW,
  });
  const stats = await fetch(`${ctx.base}/api/stats`, { headers: ctx.admin }).then((response) => response.json());
  assert.equal(stats.ok, true);
  assert.equal(stats.analyses24h, 1);
  assert.equal(stats.estimatedTokens24h, 1000);
  assert.equal(stats.estimatedCost24h, 0);
});

test('元信息、规则诊断、分析记录与拆分后的 /demo 静态资源均可正常访问', async (t) => {
  const ctx = await startServer();
  t.after(() => ctx.close());

  const [demoCss, demoJs, meta, gate, analyses] = await Promise.all([
    fetch(`${ctx.base}/demo.css`),
    fetch(`${ctx.base}/demo.js`),
    fetch(`${ctx.base}/api/meta`, { headers: ctx.admin }).then((r) => r.json()),
    fetch(`${ctx.base}/api/rules/status`, { headers: ctx.admin }).then((r) => r.json()),
    fetch(`${ctx.base}/api/analyses`, { headers: ctx.admin }).then((r) => r.json()),
  ]);
  assert.equal(demoCss.status, 200);
  assert.equal(demoJs.status, 200);
  assert.equal(meta.ok, true);
  assert.equal(meta.kindLabels['system.usage'], '使用记录');
  assert.equal(gate.ok, true);
  assert.equal(analyses.ok, true);
});
