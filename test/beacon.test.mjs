import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { projectRoot } from './helpers.mjs';

const beaconCode = fs.readFileSync(path.join(projectRoot, 'src', 'client', 'intent-beacon.js'), 'utf8');

function createBeaconSandbox({ fetchImpl }) {
  const storage = new Map();
  const listeners = new Map();
  const context = {
    console,
    Date,
    Math,
    JSON,
    Array,
    Object,
    String,
    Number,
    Boolean,
    setInterval: () => 1,
    clearInterval: () => {},
    addEventListener: (name, fn) => listeners.set(name, fn),
    document: {
      visibilityState: 'visible',
      addEventListener: (name, fn) => listeners.set(`doc:${name}`, fn),
    },
    localStorage: {
      getItem: (key) => (storage.has(key) ? storage.get(key) : null),
      setItem: (key, value) => storage.set(key, String(value)),
    },
    fetch: fetchImpl,
  };
  context.window = context;
  context.globalThis = context;
  vm.runInNewContext(beaconCode, context);
  return { IntentLens: context.IntentLens, storage, listeners };
}

test('beacon：init/track/page 入队并持久化，flush 成功后从队列移除', async () => {
  const calls = [];
  const { IntentLens, storage } = createBeaconSandbox({
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return { ok: true, status: 200 };
    },
  });

  IntentLens.init({ endpoint: 'http://127.0.0.1:18888/', token: 'tok_ingest', app: 'web-app', autoPage: false });
  IntentLens.page('账本');
  IntentLens.track('ui.click', { domain: 'ledger', target: '记一笔' });

  assert.equal(IntentLens.pending(), 3);
  assert.ok(storage.get('intent-lens.queue.v1'));

  IntentLens.flush(false);
  await new Promise((resolve) => setTimeout(resolve, 10));

  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'http://127.0.0.1:18888/api/events');
  assert.equal(calls[0].init.headers.Authorization, 'Bearer tok_ingest');
  assert.equal(calls[0].init.keepalive, false);
  const payload = JSON.parse(calls[0].init.body);
  assert.equal(payload.events.length, 3);
  assert.equal(IntentLens.pending(), 0);
});

test('beacon：上报失败保留队列，flush(true) 走 keepalive fetch', async () => {
  let ok = false;
  const calls = [];
  const { IntentLens } = createBeaconSandbox({
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return { ok, status: ok ? 200 : 500 };
    },
  });

  IntentLens.init({ endpoint: 'http://127.0.0.1:18888', token: 'tok_ingest', app: 'web-app', autoPage: false });
  IntentLens.flush(false);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(IntentLens.pending(), 1);

  ok = true;
  IntentLens.flush(true);
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(calls.length, 2);
  assert.equal(calls[1].init.keepalive, true);
  assert.equal(calls[1].init.headers.Authorization, 'Bearer tok_ingest');
  assert.equal(IntentLens.pending(), 0);
});
