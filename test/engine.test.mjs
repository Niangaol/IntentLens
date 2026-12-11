import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createEngine } from '../src/engine.mjs';
import { projectRoot, tempDir } from './helpers.mjs';

function startMockModel() {
  const server = http.createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => { body += chunk; });
    request.on('end', () => {
      let ids = [];
      try {
        const parsed = JSON.parse(body);
        const user = parsed.messages?.find((m) => m.role === 'user')?.content ?? '';
        ids = [...new Set([...user.matchAll(/evt_[a-z0-9_]+/gi)].map((m) => m[0]))];
      } catch { /* ignore */ }
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({
        model: 'engine-mock',
        choices: [{
          message: {
            content: JSON.stringify({
              candidates: [{
                intent: 'ledger.capture_plan',
                confidence: 0.75,
                rationale: '在账本页新增了支出',
                evidence: ids.slice(0, 2),
                suggestedAction: { type: 'navigate', label: '去记账', target: 'ledger' },
              }],
            }),
          },
        }],
        usage: { prompt_tokens: 210, completion_tokens: 45 },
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

test('createEngine：完整运行、SSE 实时推送、规则诊断、反馈统计与优雅关闭', async (t) => {
  const dir = tempDir('engine');
  const mock = await startMockModel();
  t.after(() => new Promise((resolve) => mock.server.close(resolve)));

  const engine = createEngine({
    root: projectRoot,
    configPath: `${dir}/config.json`,
    overrides: { port: 0, host: '127.0.0.1', dataDir: `${dir}/data` },
    env: {},
    logger: { info() {}, warn() {}, error() {} },
    noAdapters: true,
    tickMs: 60000,
  });
  engine.runtime.config.model.enabled = true;
  engine.runtime.config.model.baseUrl = mock.baseUrl;
  engine.runtime.config.model.model = 'engine-mock';
  engine.runtime.config.pricing = { inputPerMillion: 2, outputPerMillion: 4 };

  const addr = await engine.start();
  t.after(() => engine.stop());

  const base = `http://127.0.0.1:${addr.port}`;
  const admin = { Authorization: `Bearer ${engine.runtime.config.adminToken}` };
  const ingest = { Authorization: `Bearer ${engine.runtime.config.ingestToken}` };

  // 1. 连接 SSE 实时流
  const sseAbort = new AbortController();
  t.after(() => sseAbort.abort());
  const sseRes = await fetch(`${base}/api/stream`, { headers: admin, signal: sseAbort.signal });
  assert.equal(sseRes.status, 200);
  const reader = sseRes.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let sseText = '';
  const readUntil = async (needle) => {
    const deadline = Date.now() + 3000;
    while (!sseText.includes(needle) && Date.now() < deadline) {
      const { value, done } = await reader.read();
      if (done) break;
      sseText += decoder.decode(value, { stream: true });
    }
    return sseText.includes(needle);
  };
  assert.equal(await readUntil('event: connected'), true);

  // 2. 推入事件并验证 SSE 收到 events:ingested
  const now = Date.now();
  const postRes = await fetch(`${base}/api/events`, {
    method: 'POST',
    headers: { ...ingest, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      events: [
        {
          id: 'evt_engine_1', app: 'web', source: 'data', kind: 'data.create',
          domain: 'ledger', target: '13800138000 午饭', occurredAt: now - 1000,
          payload: { amountCents: 1850, note: '绝密备注' },
        },
      ],
    }),
  }).then((r) => r.json());
  assert.equal(postRes.inserted, 1);
  assert.equal(await readUntil('event: events:ingested'), true);

  // 3. 验证脱敏预览接口
  const evDetail = await fetch(`${base}/api/events/evt_engine_1?redact=1`, { headers: admin }).then((r) => r.json());
  assert.ok(evDetail.redacted.target.includes('[[PHONE:'));
  assert.equal(evDetail.redacted.payload.note, undefined);

  // 4. 手动分析并验证 SSE 收到 analysis:done 与窗口联查分析记录
  const analyzeRes = await fetch(`${base}/api/analyze`, {
    method: 'POST',
    headers: { ...admin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: now - 5000, to: now + 1000 }),
  }).then((r) => r.json());
  assert.equal(analyzeRes.status, 'ok');
  assert.equal(analyzeRes.candidates.length, 1);
  assert.equal(await readUntil('event: analysis:done'), true);

  const windowsRes = await fetch(`${base}/api/windows`, { headers: admin }).then((r) => r.json());
  assert.equal(windowsRes.windows[0].latestAnalysis.promptTokens, 210);
  assert.equal(windowsRes.windows[0].latestAnalysis.completionTokens, 45);

  // 5. 反馈闭环 + 统计指标
  const candId = analyzeRes.candidates[0].id;
  await fetch(`${base}/api/candidates/${candId}/feedback`, {
    method: 'POST',
    headers: { ...admin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ verdict: 'useful' }),
  });
  const stats = await fetch(`${base}/api/stats?hours=24`, { headers: admin }).then((r) => r.json());
  assert.equal(stats.actualTokens24h, 255);
  assert.equal(stats.feedback.useful, 1);
  assert.equal(stats.feedback.precisionRate, 1);
  assert.ok(stats.estimatedCost24h > 0);
});
