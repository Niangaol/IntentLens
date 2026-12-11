#!/usr/bin/env node
import http from 'node:http';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { openDatabase, createStore } from '../src/db.mjs';
import { defaultConfig } from '../src/config.mjs';
import { createAnalyzer } from '../src/analyze.mjs';
import { detectTrigger } from '../src/rules.mjs';
import { normalizeEvent } from '../src/events.mjs';

const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const useReal = process.argv.includes('--real');
const NOW = Date.now();

function makeId(prefix) {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

function synthEvents(app) {
  const base = NOW - 70 * 60 * 1000;
  const specs = [
    ['ui.session.start', 'ui', 'app', '顺 homepage', 0, { sdk: 'demo' }],
    ['ui.route.enter', 'ui', 'app', '首页', 2 * 60 * 1000, {}],
    ['ui.route.enter', 'ui', 'app', '专注', 6 * 60 * 1000, {}],
    ['data.update', 'data', 'focus', '写周报', 22 * 60 * 1000, { statusBefore: 'running', statusAfter: 'completed', minutes: 25 }],
    ['ui.route.enter', 'ui', 'app', '账本', 25 * 60 * 1000, {}],
    ['ui.click', 'ui', 'ledger', '记一笔', 26 * 60 * 1000, {}],
    ['ui.input', 'ui', 'ledger', '金额', 27 * 60 * 1000, {}],
    ['ui.form.abandon', 'ui', 'ledger', '新增支出', 28 * 60 * 1000, { reason: '切走了' }],
    ['ui.route.enter', 'ui', 'app', '账本', 40 * 60 * 1000, {}],
    ['ui.click', 'ui', 'ledger', '记一笔', 41 * 60 * 1000, {}],
    ['data.create', 'data', 'ledger', '食堂午饭', 42 * 60 * 1000, { amountCents: 1850, category: '吃饭' }],
    ['system.payment', 'system', 'ledger', '食堂', 42 * 60 * 1000 + 5000, { amountCents: 1850, direction: 'EXPENSE', merchant: '食堂' }],
    ['ui.route.enter', 'ui', 'app', '专注', 55 * 60 * 1000, {}],
    ['ui.click', 'ui', 'focus', '开始专注', 56 * 60 * 1000, { minutes: 25 }],
  ];
  return specs.map(([kind, source, domain, target, offset, payload], index) => ({
    id: `evt_demo_${index}`,
    app,
    session: 'demo-web',
    source,
    kind,
    domain,
    target,
    actor: source === 'ui' ? 'user' : source === 'system' ? 'system' : 'app',
    occurredAt: base + offset,
    payload,
    dedupeKey: `demo:${index}`,
    schemaVersion: 1,
  }));
}

function mockModelServer() {
  const server = http.createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => { body += chunk; });
    request.on('end', () => {
      let ids = [];
      try {
        const parsed = JSON.parse(body);
        const user = parsed.messages?.find((message) => message.role === 'user')?.content ?? '';
        const lines = user.split('\n').filter((line) => /evt_[a-z0-9_]+/i.test(line));
        const important = lines
          .filter((line) => /新增数据|修改数据|删除数据|付款通知|放弃填写/.test(line))
          .map((line) => line.match(/evt_[a-z0-9_]+/i)[0]);
        const all = lines.map((line) => line.match(/evt_[a-z0-9_]+/i)[0]);
        ids = [...new Set(important.length ? important : all)];
      } catch { /* 忽略。 */ }
      const candidates = [{
        intent: 'ledger.capture_plan',
        confidence: 0.78,
        rationale: '专注结束后两次打开账本、填到一半又重来，最后补了一笔午饭',
        evidence: ids.slice(0, 3),
        suggestedAction: { type: 'navigate', label: '去记账', target: 'ledger' },
      }];
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({
        model: 'demo-mock',
        choices: [{ message: { content: JSON.stringify({ candidates }) } }],
        usage: { prompt_tokens: 900, completion_tokens: 90 },
      }));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, baseUrl: `http://127.0.0.1:${server.address().port}/v1` });
    });
  });
}

const workDir = path.join(root, '.tmp-demo');
fs.rmSync(workDir, { recursive: true, force: true });
fs.mkdirSync(workDir, { recursive: true });

const config = defaultConfig();
config.model.enabled = true;
config.model.model = 'demo-mock';
config.model.timeoutMs = 10000;
config.dataDir = workDir;

const configFile = path.join(root, 'config.json');
const realAvailable = useReal && fs.existsSync(configFile);
let mock = null;
if (realAvailable) {
  const loaded = JSON.parse(fs.readFileSync(configFile, 'utf8'));
  Object.assign(config.model, loaded.model ?? {});
  console.log(`使用 config.json 里的真实模型：${config.model.model} @ ${config.model.baseUrl}`);
} else {
  if (useReal) console.log('没有 config.json，退回内置 mock 模型。');
  mock = await mockModelServer();
  config.model.baseUrl = mock.baseUrl;
}

const db = openDatabase(path.join(workDir, 'demo.db'));
const store = createStore(db);
const events = synthEvents('demo-app');
const normalized = events.map((event) => normalizeEvent(event, { now: NOW })).filter((item) => item.ok).map((item) => item.event);
store.insertEvents(normalized);

const window = {
  id: makeId('win'),
  app: 'demo-app',
  fromAt: normalized[0].occurredAt,
  toAt: normalized[normalized.length - 1].occurredAt,
  eventCount: normalized.length,
  trigger: 'burst',
  status: 'pending',
  createdAt: NOW,
};
store.insertWindow(window);

const trigger = detectTrigger({ events: normalized, now: NOW, rules: config.rules, state: {}, timeZone: 'Asia/Shanghai' });
console.log(`\n意图镜 demo · 合成 ${normalized.length} 条事件（模拟顺手的一天）`);
console.log(`规则判断：${trigger ? `${trigger.trigger} —— ${trigger.reason}` : '没有命中，跳过模型'}（demo 仍会分析这个窗口）`);

const analyzer = createAnalyzer({
  store,
  getConfig: () => config,
  logger: console,
});
const result = await analyzer.analyzeWindow(window.id);

console.log(`\n分析状态：${result.status}${result.error ? `（${result.error}）` : ''}`);
if (result.latencyMs) console.log(`模型耗时：${result.latencyMs}ms`);
for (const candidate of result.candidates) {
  console.log(`\n  [${Math.round(candidate.confidence * 100)}%] ${candidate.label}  (${candidate.intent})`);
  console.log(`  理由：${candidate.rationale}`);
  console.log(`  证据：${candidate.evidence.join(', ')}`);
  console.log(`  建议：${candidate.suggestedAction?.label || '—'}`);
}
if (result.merged?.length) console.log(`\n合并了 ${result.merged.length} 条同指纹候选。`);
if (result.dropped?.length) console.log(`丢弃 ${result.dropped.length} 条非法候选：${result.dropped.map((item) => item.reason).join('；')}`);

const stats = store.stats({ hours: 24 });
console.log(`\n库存留档：事件 ${stats.totals.events} 条，窗口 ${stats.totals.windows} 个，候选 ${stats.totals.candidates} 条。`);

mock?.server.close();
db.close();
fs.rmSync(workDir, { recursive: true, force: true });
