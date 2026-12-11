import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createJsonlAdapter } from '../src/adapters/jsonlWatch.mjs';
import { tempDir } from './helpers.mjs';

test('jsonlWatch：文件不存在时安静记录错误不抛异常', async () => {
  const dir = tempDir('jsonl-missing');
  const file = path.join(dir, 'missing.jsonl');
  const adapter = createJsonlAdapter({
    sources: [{ file, app: 'cli' }],
    onEvents: async () => ({ inserted: 0 }),
    logger: { warn() {} },
  });

  await adapter.poll();
  const status = adapter.status();
  assert.equal(status.enabled, true);
  assert.equal(status.sources[0].error, '文件不存在');
});

test('jsonlWatch：增量读取、半行留到下一轮、坏行跳过、截断后从头读', async () => {
  const dir = tempDir('jsonl');
  const file = path.join(dir, 'events.jsonl');
  const received = [];
  const adapter = createJsonlAdapter({
    sources: [{ file, app: 'cli' }],
    onEvents: async (events) => {
      received.push(...events);
      return { inserted: events.length };
    },
    logger: { warn() {} },
  });

  // 第 1 轮：1 条完整 + 1 条半行
  fs.writeFileSync(file, '{"kind":"ui.click","target":"A"}\n{"kind":"ui.cli');
  await adapter.poll();
  assert.equal(received.length, 1);
  assert.equal(received[0].app, 'cli');
  assert.equal(received[0].target, 'A');

  // 第 2 轮：补齐半行 + 1 条坏 JSON + 1 条正常行
  fs.appendFileSync(file, 'ck","target":"B"}\n{not-json}\n{"kind":"ui.click","target":"C"}\n');
  await adapter.poll();
  assert.equal(received.length, 3);
  assert.deepEqual(received.map((item) => item.target), ['A', 'B', 'C']);

  // 第 3 轮：文件被截断重写，应重置游标并从头读
  fs.writeFileSync(file, '{"kind":"ui.click","target":"D"}\n');
  await adapter.poll();
  assert.equal(received.length, 4);
  assert.equal(received[3].target, 'D');
});
