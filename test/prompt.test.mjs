import test from 'node:test';
import assert from 'node:assert/strict';
import { buildPrompt, extractJson, validateCandidates, localDateKey, formatClock } from '../src/prompt.mjs';
import { TAXONOMY_SEED } from '../src/config.mjs';

const NOW = Date.parse('2026-11-28T19:06:00+08:00');
const ZONE = 'Asia/Shanghai';

function event(id, patch = {}) {
  return {
    id,
    app: 'shunshou',
    kind: 'data.create',
    domain: 'ledger',
    target: '午饭',
    occurredAt: NOW - 60000,
    payload: { amountCents: 1850 },
    ...patch,
  };
}

test('本地日期与时刻按指定时区格式化', () => {
  assert.equal(localDateKey(NOW, ZONE), '2026-11-28');
  assert.match(formatClock(NOW, ZONE), /2026\/11\/28 19:06/);
});

test('提示词包含意图表、事件 id、时间基准与输出格式', () => {
  const events = [event('evt_1'), event('evt_2', { kind: 'ui.click', domain: null, target: '保存' })];
  const prompt = buildPrompt({
    window: { fromAt: NOW - 3600000, toAt: NOW, trigger: 'burst' },
    events, taxonomy: TAXONOMY_SEED, timeZone: ZONE, now: NOW,
  });
  const all = prompt.messages.map((message) => message.content).join('\n');
  assert.ok(all.includes('ledger.capture_plan'));
  assert.ok(all.includes('evt_1'));
  assert.ok(all.includes('2026/11/28 19:06'));
  assert.ok(all.includes('"candidates"'));
  assert.ok(prompt.promptChars > 500);
});

test('事件超过上限时只抽样，但 promptChars 按实际内容计算', () => {
  const events = Array.from({ length: 100 }, (_, index) => event(`evt_${index}`, { occurredAt: NOW - index * 1000 }));
  const prompt = buildPrompt({
    window: { fromAt: NOW - 3600000, toAt: NOW, trigger: 'burst' },
    events, taxonomy: TAXONOMY_SEED, timeZone: ZONE, now: NOW, maxEvents: 20,
  });
  assert.equal(prompt.sampledCount, 20);
  assert.ok(prompt.promptChars > 0);
});

test('能从裸 JSON、代码围栏和夹带说明的文字里抽出 JSON', () => {
  assert.deepEqual(extractJson('{"candidates":[]}').value, { candidates: [] });
  assert.deepEqual(extractJson('```json\n{"a":1}\n```').value, { a: 1 });
  assert.deepEqual(extractJson('好的，结果如下：\n{"a":2}\n以上。').value, { a: 2 });
  assert.equal(extractJson('完全不是 JSON').ok, false);
  assert.equal(extractJson('').ok, false);
});

test('校验候选：合法保留、非法意图与无证据的丢弃', () => {
  const events = [event('evt_1'), event('evt_2', { occurredAt: NOW - 120000 })];
  const result = validateCandidates({
    candidates: [
      {
        intent: 'ledger.capture_plan', confidence: 1.7, rationale: ' 两次打开账本 ',
        evidence: ['evt_1', 'evt_999'], suggestedAction: { type: 'navigate', label: '去记账', target: 'ledger' },
      },
      { intent: 'unknown.intent', confidence: 0.5, evidence: ['evt_1'] },
      { intent: 'focus.start', confidence: 0.4, evidence: ['evt_999'] },
      { intent: 'ledger.capture_plan', confidence: 0.3, evidence: ['evt_2'] },
    ],
  }, { taxonomy: TAXONOMY_SEED, events });
  assert.equal(result.candidates.length, 1);
  assert.equal(result.candidates[0].label, '想补记账');
  assert.equal(result.candidates[0].rawConfidence, 1);
  assert.deepEqual(result.candidates[0].evidence, ['evt_1']);
  assert.equal(result.candidates[0].rationale, '两次打开账本');
  assert.ok(result.dropped.length >= 3);
});

test('重复的证据 id 只保留一份', () => {
  const events = [event('evt_1'), event('evt_2')];
  const result = validateCandidates({
    candidates: [{
      intent: 'ledger.capture_plan', confidence: 0.6, evidence: ['evt_1', 'evt_1', 'evt_2', 'evt_1'],
      suggestedAction: { type: 'none' },
    }],
  }, { taxonomy: TAXONOMY_SEED, events });
  assert.deepEqual(result.candidates[0].evidence, ['evt_1', 'evt_2']);
});

test('校验候选：按置信度排序并最多保留三条', () => {
  const events = [event('evt_1')];
  const result = validateCandidates({
    candidates: [
      { intent: 'idle', confidence: 0.2, evidence: ['evt_1'] },
      { intent: 'focus.start', confidence: 0.6, evidence: ['evt_1'] },
      { intent: 'ledger.capture_plan', confidence: 0.9, evidence: ['evt_1'] },
      { intent: 'trip.plan', confidence: 0.7, evidence: ['evt_1'] },
    ],
  }, { taxonomy: TAXONOMY_SEED, events });
  assert.equal(result.candidates.length, 3);
  assert.deepEqual(result.candidates.map((item) => item.intent), ['ledger.capture_plan', 'trip.plan', 'focus.start']);
});

test('校验候选：缺失 candidates 数组直接判空', () => {
  const result = validateCandidates({ foo: 1 }, { taxonomy: TAXONOMY_SEED, events: [] });
  assert.equal(result.candidates.length, 0);
  assert.ok(result.dropped[0].reason.includes('candidates'));
});

test('建议动作类型被收敛到白名单', () => {
  const events = [event('evt_1')];
  const result = validateCandidates({
    candidates: [{
      intent: 'focus.start', confidence: 0.5, evidence: ['evt_1'],
      suggestedAction: { type: 'delete_everything', label: 'x'.repeat(100), target: 'y' },
    }],
  }, { taxonomy: TAXONOMY_SEED, events });
  assert.equal(result.candidates[0].suggestedAction.type, 'none');
  assert.equal(result.candidates[0].suggestedAction.label.length, 40);
});
