import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { readJsonlIncremental } from '../src/lib/jsonl.mjs';
import { tempDir } from './helpers.mjs';

test('readJsonlIncremental：文件不存在返回 missing', () => {
  const dir = tempDir('jsonl-helper-missing');
  const res = readJsonlIncremental(path.join(dir, 'none.jsonl'));
  assert.equal(res.ok, false);
  assert.equal(res.missing, true);
  assert.deepEqual(res.lines, []);
});

test('readJsonlIncremental：跨分块/跨轮次截断的 UTF-8 中文不会损坏', () => {
  const dir = tempDir('jsonl-utf8');
  const file = path.join(dir, 'utf8.jsonl');
  const full = Buffer.from('{"target":"中文测试数据"}\n', 'utf8');

  // 故意把“中”字的三字节 UTF-8 截成 2+1 写入
  const cut = '{"target":"'.length + 2;
  fs.writeFileSync(file, full.subarray(0, cut));
  const first = readJsonlIncremental(file, { offset: 0, remainder: '' });
  assert.equal(first.ok, true);
  assert.equal(first.lines.length, 0);
  assert.ok(first.offset < cut);

  fs.appendFileSync(file, full.subarray(cut));
  const second = readJsonlIncremental(file, { offset: first.offset, remainder: first.remainder });
  assert.equal(second.ok, true);
  assert.equal(second.lines.length, 1);
  assert.equal(second.lines[0].target, '中文测试数据');
});

test('readJsonlIncremental：统计坏行并在文件截断时重置游标', () => {
  const dir = tempDir('jsonl-bad');
  const file = path.join(dir, 'mix.jsonl');
  fs.writeFileSync(file, '{"a":1}\n{bad-json}\n[1,2]\n{"b":2}\n');
  const first = readJsonlIncremental(file, { offset: 0, remainder: '' });
  assert.equal(first.lines.length, 2);
  assert.equal(first.badLines, 2);
  assert.ok(first.lastError);

  fs.writeFileSync(file, '{"c":3}\n');
  const reset = readJsonlIncremental(file, { offset: first.offset, remainder: first.remainder });
  assert.equal(reset.lines.length, 1);
  assert.equal(reset.lines[0].c, 3);
});
