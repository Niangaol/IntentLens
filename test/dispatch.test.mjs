import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import { openDatabase, createStore } from '../src/db.mjs';
import { defaultConfig } from '../src/config.mjs';
import { createDispatcher, signPayload } from '../src/dispatch.mjs';

test('dispatch：HMAC 签名校验、意图过滤、置信度门槛与投递留档', async (t) => {
  const received = [];
  const receiver = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      received.push({ headers: req.headers, body });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"ok":true}');
    });
  });
  await new Promise((resolve) => receiver.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => receiver.close(resolve)));

  const db = openDatabase(':memory:');
  const store = createStore(db);
  const config = defaultConfig();
  config.webhooks = [{
    id: 'hook_1',
    name: '本地执行器',
    enabled: true,
    url: `http://127.0.0.1:${receiver.address().port}/hook`,
    events: ['candidate.accepted'],
    intents: ['ledger.capture_plan'],
    minConfidence: 0.7,
    secret: 'my-secret-key',
    timeoutMs: 3000,
  }];

  const dispatcher = createDispatcher({ store, getConfig: () => config, logger: { warn() {} } });

  // 不匹配的事件类型 / 意图 / 置信度应被过滤
  assert.equal((await dispatcher.dispatch('candidate.created', {}, { intent: 'ledger.capture_plan', confidence: 0.9 })).length, 0);
  assert.equal((await dispatcher.dispatch('candidate.accepted', {}, { intent: 'media.relax', confidence: 0.9 })).length, 0);
  assert.equal((await dispatcher.dispatch('candidate.accepted', {}, { intent: 'ledger.capture_plan', confidence: 0.5 })).length, 0);
  assert.equal(received.length, 0);

  // 满足条件应成功投递并带合法 HMAC-SHA256 签名
  const deliveries = await dispatcher.dispatch(
    'candidate.accepted',
    { candidate: { id: 'cand_1', intent: 'ledger.capture_plan' } },
    { intent: 'ledger.capture_plan', confidence: 0.85, targetId: 'cand_1' },
  );
  assert.equal(deliveries.length, 1);
  assert.equal(deliveries[0].status, 'ok');
  assert.equal(received.length, 1);

  const expectedSig = `sha256=${crypto.createHmac('sha256', 'my-secret-key').update(received[0].body).digest('hex')}`;
  assert.equal(received[0].headers['x-intentlens-signature'], expectedSig);
  assert.equal(signPayload(received[0].body, 'my-secret-key'), expectedSig);
  assert.equal(store.listDeliveries().length, 1);

  // testWebhook 可连通
  const tested = await dispatcher.testWebhook('hook_1');
  assert.equal(tested.status, 'ok');
  assert.equal(tested.eventType, 'webhook.test');
  db.close();
});
