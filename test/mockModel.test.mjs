import test from 'node:test';
import assert from 'node:assert/strict';
import { guessCandidates, createMockModelServer } from '../tools/mock-model.mjs';

const LINE = (id, label) => `${id} | 19:03 | ${label}`;

test('放弃填写 + 反复打开账本 → 想补记账', () => {
  const prompt = [
    LINE('evt_a', '进入页面·应用 账本'),
    LINE('evt_b', '放弃填写·账本 新增支出'),
    LINE('evt_c', '新增数据·账本 食堂午饭 amountCents=¥18.50'),
  ].join('\n');
  const candidates = guessCandidates(prompt);
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0].intent, 'ledger.capture_plan');
  assert.ok(candidates[0].evidence.includes('evt_b'));
  assert.ok(candidates[0].confidence > 0.5);
});

test('专注刚结束 → 想补工时', () => {
  const prompt = [
    LINE('evt_a', '进入页面·专注 专注'),
    LINE('evt_b', '修改数据·专注 写周报 statusAfter=completed'),
  ].join('\n');
  const candidates = guessCandidates(prompt);
  assert.equal(candidates[0].intent, 'ledger.work_log');
  assert.deepEqual(candidates[0].evidence, ['evt_b']);
});

test('反复翻日程 → 想排日程', () => {
  const prompt = [
    LINE('evt_a', '点击·日程 看明天'),
    LINE('evt_b', '点击·日程 看后天'),
  ].join('\n');
  assert.equal(guessCandidates(prompt)[0].intent, 'schedule.create');
});

test('连续搜索 → 想直接问助手', () => {
  const prompt = [
    LINE('evt_a', '搜索·应用 四级'),
    LINE('evt_b', '搜索·应用 高数'),
    LINE('evt_c', '搜索·应用 物理'),
  ].join('\n');
  assert.equal(guessCandidates(prompt)[0].intent, 'assistant.ask');
});

test('只有零散账本记录 → 想看复盘', () => {
  const prompt = [
    LINE('evt_a', '进入页面·应用 账本'),
    LINE('evt_b', '进入页面·应用 账本'),
  ].join('\n');
  assert.equal(guessCandidates(prompt)[0].intent, 'review.week');
});

test('钉钉打卡与审批 → 想处理工作', () => {
  const prompt = [
    LINE('evt_a', '新增数据·工作 上班打卡'),
    LINE('evt_b', '修改数据·工作 审批通过'),
  ].join('\n');
  assert.equal(guessCandidates(prompt)[0].intent, 'work.handle');
});

test('收藏视频 → 想收藏内容', () => {
  const prompt = [
    LINE('evt_a', '点击·视频 B站 · 收藏'),
    LINE('evt_b', '新增数据·视频 收藏视频'),
  ].join('\n');
  assert.equal(guessCandidates(prompt)[0].intent, 'media.collect');
});

test('连续刷视频 → 想放松', () => {
  const prompt = [
    LINE('evt_a', '点击·视频 抖音 · 下一条'),
    LINE('evt_b', '点击·视频 抖音 · 点赞'),
    LINE('evt_c', '点击·视频 B站视频 · 线性代数'),
  ].join('\n');
  assert.equal(guessCandidates(prompt)[0].intent, 'media.relax');
});

test('微信聊了几句 → 想回消息', () => {
  const prompt = [
    LINE('evt_a', '点击·社交 微信聊天 · 老妈'),
    LINE('evt_b', '提交表单·社交 发送微信消息'),
  ].join('\n');
  assert.equal(guessCandidates(prompt)[0].intent, 'social.reply');
});

test('编程类电脑使用 → 想深度投入', () => {
  const prompt = [
    LINE('evt_a', '使用记录·电脑 Code.exe category=AI编程 seconds=3600 sessions=120'),
    LINE('evt_b', '使用记录·电脑 WindowsTerminal.exe category=编程 seconds=1800 sessions=60'),
  ].join('\n');
  assert.equal(guessCandidates(prompt)[0].intent, 'device.deep_work');
});

test('娱乐类电脑使用 → 有点分心', () => {
  const prompt = [
    LINE('evt_a', '使用记录·电脑 chrome.exe category=娱乐 seconds=2400 sessions=30'),
    LINE('evt_b', '使用记录·电脑 wechat.exe category=社交 seconds=900 sessions=10'),
  ].join('\n');
  assert.equal(guessCandidates(prompt)[0].intent, 'device.distracted');
});

test('单段使用超过三小时 → 该休息了', () => {
  const prompt = LINE('evt_a', '使用记录·电脑 Code.exe category=AI编程 seconds=12600 sessions=400');
  assert.equal(guessCandidates(prompt)[0].intent, 'device.rest');
});

test('没有事件 id 时不给候选', () => {
  assert.deepEqual(guessCandidates('这里只有说明文字，没有事件。'), []);
});

test('模拟模型是一个可用的 OpenAI 兼容 HTTP 服务', async (t) => {
  const server = createMockModelServer({ logger: { info() {} } });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;

  const models = await fetch(`${base}/v1/models`).then((response) => response.json());
  assert.equal(models.data[0].id, 'mock-intent');

  const response = await fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: 'http://127.0.0.1:18888' },
    body: JSON.stringify({
      model: 'mock-intent',
      messages: [{
        role: 'user',
        content: [LINE('evt_a', '点击·日程 看明天'), LINE('evt_b', '点击·日程 看后天')].join('\n'),
      }],
    }),
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('access-control-allow-origin'), '*');
  const body = await response.json();
  const content = JSON.parse(body.choices[0].message.content);
  assert.equal(content.candidates[0].intent, 'schedule.create');
  assert.equal(body.model, 'mock-intent');
  assert.ok(body.usage.prompt_tokens > 0);
});
