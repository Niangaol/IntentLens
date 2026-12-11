import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeEvent, eventLine, sampleForPrompt, eventWeight, makeEventId } from '../src/events.mjs';

const NOW = Date.parse('2026-11-28T19:06:00+08:00');

test('生成的事件 id 可读且带前缀', () => {
  const id = makeEventId(NOW);
  assert.match(id, /^evt_[a-z0-9]+_[0-9a-f]{10}$/);
});

test('合法事件被补全默认字段', () => {
  const result = normalizeEvent({ kind: 'data.create', app: 'shunshou', target: '午饭' }, { now: NOW });
  assert.equal(result.ok, true);
  assert.equal(result.event.source, 'data');
  assert.equal(result.event.actor, 'app');
  assert.equal(result.event.occurredAt, NOW);
  assert.deepEqual(result.event.payload, {});
  assert.equal(result.event.schemaVersion, 1);
});

test('未知事件类型被拒绝', () => {
  const result = normalizeEvent({ kind: 'nope.nope' }, { now: NOW });
  assert.equal(result.ok, false);
  assert.match(result.error, /未知事件类型/);
});

test('ISO 时间与秒级时间戳都能解析', () => {
  const iso = normalizeEvent({ kind: 'ui.click', occurredAt: '2026-11-28T18:00:00+08:00' }, { now: NOW });
  assert.equal(iso.event.occurredAt, Date.parse('2026-11-28T18:00:00+08:00'));
  const seconds = normalizeEvent({ kind: 'ui.click', occurredAt: 1795856400 }, { now: NOW });
  assert.equal(seconds.ok, true);
  assert.equal(seconds.event.occurredAt, 1795856400000);
});

test('时间太靠后会被拒绝', () => {
  const result = normalizeEvent({ kind: 'ui.click', occurredAt: NOW + 3 * 24 * 3600 * 1000 }, { now: NOW });
  assert.equal(result.ok, false);
  assert.match(result.error, /太靠后/);
});

test('payload 太大或层级太深会被拒绝', () => {
  const big = normalizeEvent({ kind: 'ui.click', payload: { text: 'x'.repeat(9000) } }, { now: NOW });
  assert.equal(big.ok, false);
  const deep = normalizeEvent({ kind: 'ui.click', payload: { a: { b: { c: { d: 1 } } } } }, { now: NOW });
  assert.equal(deep.ok, false);
});

test('domain 只能是短横线小写', () => {
  const bad = normalizeEvent({ kind: 'data.create', domain: 'Ledger' }, { now: NOW });
  assert.equal(bad.ok, false);
  const good = normalizeEvent({ kind: 'data.create', domain: 'ledger' }, { now: NOW });
  assert.equal(good.ok, true);
});

test('去重键过长会被截断而不是丢事件', () => {
  const result = normalizeEvent({ kind: 'ui.click', dedupeKey: 'k'.repeat(400) }, { now: NOW });
  assert.equal(result.ok, true);
  assert.equal(result.event.dedupeKey.length, 240);
});

test('事件行摘要包含 id、时间与类型标签', () => {
  const event = normalizeEvent({ kind: 'data.update', domain: 'ledger', target: '午饭', payload: { amountCents: 1850 } }, { now: NOW }).event;
  const line = eventLine(event, { timeZone: 'Asia/Shanghai' });
  assert.ok(line.startsWith(event.id));
  assert.match(line, /19:06/);
  assert.match(line, /修改数据/);
  assert.match(line, /¥18\.50/);
});

test('数据变更的采样权重高于页面浏览', () => {
  const data = normalizeEvent({ kind: 'data.create' }, { now: NOW }).event;
  const route = normalizeEvent({ kind: 'ui.route.enter' }, { now: NOW }).event;
  assert.ok(eventWeight(data) > eventWeight(route));
});

test('超量事件按权重采样且保持时间顺序', () => {
  const events = [];
  for (let index = 0; index < 12; index += 1) {
    events.push(normalizeEvent({
      kind: index % 3 === 0 ? 'data.create' : 'ui.route.enter',
      occurredAt: NOW - (12 - index) * 60 * 1000,
    }, { now: NOW }).event);
  }
  const sampled = sampleForPrompt(events, 5);
  assert.equal(sampled.length, 5);
  assert.ok(sampled.every((event, index, list) => index === 0 || list[index - 1].occurredAt <= event.occurredAt));
  assert.ok(sampled.some((event) => event.kind === 'data.create'));
});

test('system.usage 与 social/video/work 领域输出中文标签', () => {
  const usage = normalizeEvent({
    id: 'evt_u1', kind: 'system.usage', domain: 'device', target: 'Code.exe',
    occurredAt: NOW, payload: { seconds: 120 },
  }, { now: NOW }).event;
  assert.match(eventLine(usage), /使用记录·电脑 Code\.exe/);

  const social = normalizeEvent({
    id: 'evt_s1', kind: 'ui.click', domain: 'social', target: '微信', occurredAt: NOW,
  }, { now: NOW }).event;
  assert.match(eventLine(social), /点击·社交 微信/);
});
