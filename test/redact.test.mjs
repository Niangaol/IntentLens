import test from 'node:test';
import assert from 'node:assert/strict';
import { createRedactor } from '../src/redact.mjs';

const redactor = createRedactor({ patterns: ['phone', 'id', 'card', 'email'], stripKeys: ['text', 'note'] });

test('手机号被替换成带类别的占位符', () => {
  const text = redactor.redactText('我的号码是 13812345678，有事打这个。');
  assert.match(text, /\[\[PHONE:[0-9a-f]{8}\]\]/);
  assert.ok(!text.includes('13812345678'));
});

test('身份证、银行卡、邮箱都会被替换', () => {
  const text = redactor.redactText('身份证 110101199003071234，卡号 6222021234567890123，邮箱 me@example.com');
  assert.match(text, /\[\[ID:/);
  assert.ok(!text.includes('110101199003071234'));
  assert.match(text, /\[\[EMAIL:/);
  assert.ok(!text.includes('me@example.com'));
});

test('二次脱敏不会改写已经生成的占位符', () => {
  const once = redactor.redactText('号码 13812345678');
  const twice = redactor.redactText(once);
  assert.equal(twice, once);
});

test('同一号码在不同位置得到同一个哈希', () => {
  const text = redactor.redactText('A 13812345678 B 13812345678');
  const matches = [...text.matchAll(/\[\[PHONE:([0-9a-f]{8})\]\]/g)].map((match) => match[1]);
  assert.equal(matches.length, 2);
  assert.equal(matches[0], matches[1]);
});

test('stripKeys 会整键丢弃文本与备注', () => {
  const value = redactor.redactValue({ title: '午饭', text: '秘密 13812345678', note: '不发送', nested: { note: '也丢' } });
  assert.equal(value.text, undefined);
  assert.equal(value.note, undefined);
  assert.equal(value.nested.note, undefined);
  assert.equal(value.title, '午饭');
});

test('redactEvent 保留 id 且不修改原事件', () => {
  const event = {
    id: 'evt_1', target: '13812345678', payload: { text: 'x', amountCents: 100 }, occurredAt: 1, kind: 'data.create',
  };
  const redacted = redactor.redactEvent(event);
  assert.equal(redacted.id, 'evt_1');
  assert.ok(!redacted.target.includes('13812345678'));
  assert.equal(redacted.payload.text, undefined);
  assert.equal(event.payload.text, 'x');
  assert.equal(redacted.payload.amountCents, 100);
});
