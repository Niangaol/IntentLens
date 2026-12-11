import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createModelClient, ModelError } from '../src/model.mjs';

function baseConfig(patch = {}) {
  return {
    enabled: true,
    baseUrl: 'http://127.0.0.1:1/v1',
    model: 'demo-model',
    apiKey: '',
    temperature: 0.2,
    maxTokens: 200,
    timeoutMs: 2000,
    jsonMode: 'auto',
    ...patch,
  };
}

async function mockServer(handler) {
  const calls = [];
  const server = http.createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => { body += chunk; });
    request.on('end', () => {
      let parsed = null;
      try { parsed = JSON.parse(body); } catch { parsed = null; }
      calls.push({ url: request.url, headers: request.headers, body: parsed });
      handler(request, response, parsed, calls.length);
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  return {
    url: `http://127.0.0.1:${port}/v1`,
    calls,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

function reply(response, content, extra = {}) {
  response.writeHead(200, { 'Content-Type': 'application/json' });
  response.end(JSON.stringify({
    model: 'mock-model',
    choices: [{ message: { content } }],
    usage: { prompt_tokens: 12, completion_tokens: 3 },
    ...extra,
  }));
}

test('正常调用返回内容、耗时与用量', async (t) => {
  const server = await mockServer((request, response) => reply(response, '{"candidates":[]}'));
  t.after(() => server.close());
  const client = createModelClient({ config: baseConfig({ baseUrl: server.url }), logger: { warn() {} } });
  const result = await client.complete([{ role: 'user', content: '你好' }]);
  assert.equal(result.content, '{"candidates":[]}');
  assert.equal(result.usage.prompt_tokens, 12);
  assert.ok(result.latencyMs >= 0);
  const body = server.calls[0].body;
  assert.equal(body.model, 'demo-model');
  assert.equal(body.temperature, 0.2);
  assert.deepEqual(body.response_format, { type: 'json_object' });
  assert.equal(body.reasoning_effort, 'none');
  assert.equal(body.keep_alive, '60m');
});

test('服务端不接受 response_format 时自动降级重试一次', async (t) => {
  const server = await mockServer((request, response, body, call) => {
    if (call === 1) {
      assert.deepEqual(body.response_format, { type: 'json_object' });
      response.writeHead(400, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ error: { message: 'response_format is not supported' } }));
      return;
    }
    assert.equal(body.response_format, undefined);
    reply(response, '{"candidates":[]}');
  });
  t.after(() => server.close());
  const client = createModelClient({ config: baseConfig({ baseUrl: server.url }), logger: { warn() {} } });
  const result = await client.complete([{ role: 'user', content: '你好' }]);
  assert.equal(result.jsonModeUsed, false);
  assert.equal(server.calls.length, 2);
  assert.equal(client.jsonSupported, false);
});

test('HTTP 500 归一成 http_500', async (t) => {
  const server = await mockServer((request, response) => {
    response.writeHead(500, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ error: 'boom' }));
  });
  t.after(() => server.close());
  const client = createModelClient({ config: baseConfig({ baseUrl: server.url }), logger: { warn() {} } });
  await assert.rejects(() => client.complete([{ role: 'user', content: '你好' }]), (error) => {
    assert.ok(error instanceof ModelError);
    assert.equal(error.code, 'http_500');
    return true;
  });
});

test('超时归一成 timeout', async (t) => {
  const server = await mockServer((request, response) => {
    setTimeout(() => reply(response, '晚了'), 300);
  });
  t.after(() => server.close());
  const client = createModelClient({ config: baseConfig({ baseUrl: server.url, timeoutMs: 60 }), logger: { warn() {} } });
  await assert.rejects(() => client.complete([{ role: 'user', content: '你好' }]), (error) => {
    assert.equal(error.code, 'timeout');
    return true;
  });
});

test('返回体不是 JSON 归一成 invalid_response', async (t) => {
  const server = await mockServer((request, response) => {
    response.writeHead(200, { 'Content-Type': 'text/plain' });
    response.end('不是 JSON');
  });
  t.after(() => server.close());
  const client = createModelClient({ config: baseConfig({ baseUrl: server.url }), logger: { warn() {} } });
  await assert.rejects(() => client.complete([{ role: 'user', content: '你好' }]), (error) => {
    assert.equal(error.code, 'invalid_response');
    return true;
  });
});

test('空内容归一成 empty_content', async (t) => {
  const server = await mockServer((request, response) => {
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ choices: [{ message: { content: '   ' } }] }));
  });
  t.after(() => server.close());
  const client = createModelClient({ config: baseConfig({ baseUrl: server.url }), logger: { warn() {} } });
  await assert.rejects(() => client.complete([{ role: 'user', content: '你好' }]), (error) => {
    assert.equal(error.code, 'empty_content');
    return true;
  });
});

test('本机地址自动关闭思考模式，公网地址不多发参数', async () => {
  const calls = [];
  const client = createModelClient({
    config: baseConfig({ baseUrl: 'https://api.example.com/v1' }),
    logger: { warn() {} },
    fetchImpl: async (url, init) => {
      calls.push(JSON.parse(init.body));
      return new Response(JSON.stringify({ choices: [{ message: { content: '{"candidates":[]}' } }] }), { status: 200 });
    },
  });
  await client.complete([{ role: 'user', content: '你好' }]);
  assert.equal(calls[0].reasoning_effort, undefined);
});

test('content 为空时回退到 reasoning 字段', async (t) => {
  const server = await mockServer((request, response) => {
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({
      choices: [{ message: { content: '', reasoning: '{"candidates":[]}' } }],
    }));
  });
  t.after(() => server.close());
  const client = createModelClient({ config: baseConfig({ baseUrl: server.url }), logger: { warn() {} } });
  const result = await client.complete([{ role: 'user', content: '你好' }]);
  assert.equal(result.content, '{"candidates":[]}');
});

test('正文和 reasoning 都为空时仍然报 empty_content，并带上字段名', async (t) => {
  const server = await mockServer((request, response) => {
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ choices: [{ message: { content: '', thinking: '...' } }] }));
  });
  t.after(() => server.close());
  const client = createModelClient({ config: baseConfig({ baseUrl: server.url }), logger: { warn() {} } });
  await assert.rejects(() => client.complete([{ role: 'user', content: '你好' }]), (error) => {
    assert.equal(error.code, 'empty_content');
    assert.ok(error.details.messageKeys.includes('thinking'));
    return true;
  });
});

test('连接测试返回耗时与回复摘要', async (t) => {
  const server = await mockServer((request, response) => reply(response, '在线'));
  t.after(() => server.close());
  const client = createModelClient({ config: baseConfig({ baseUrl: server.url }), logger: { warn() {} } });
  const result = await client.test();
  assert.equal(result.ok, true);
  assert.equal(result.reply, '在线');
  assert.ok(result.latencyMs >= 0);
});

test('未启用或没填地址时直接报配置错误', async () => {
  const disabled = createModelClient({ config: baseConfig({ enabled: false }), logger: { warn() {} } });
  await assert.rejects(() => disabled.complete([{ role: 'user', content: 'x' }]), (error) => error.code === 'disabled');
  const noModel = createModelClient({ config: baseConfig({ model: '' }), logger: { warn() {} } });
  await assert.rejects(() => noModel.complete([{ role: 'user', content: 'x' }]), (error) => error.code === 'config');
});
