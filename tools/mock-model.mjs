#!/usr/bin/env node
/**
 * 模拟意图模型：一个 OpenAI 兼容的本地服务，用来在没有真模型时把全链路跑通。
 *
 *   node tools/mock-model.mjs            # 默认 http://127.0.0.1:18990/v1
 *   面板设置里填：地址 http://127.0.0.1:18990/v1，模型 mock-intent，Key 留空
 *
 * 它会从提示词里抽事件行，用几条粗规则给出候选——目的只是验证
 * “采集 → 规则 → 模型 → 校验 → 面板”这条链路，不代表真实识别质量。
 */
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const EVENT_ID_RE = /evt_[a-z0-9_]+/i;

function idsFor(lines) {
  return lines.map((line) => line.match(EVENT_ID_RE)?.[0]).filter(Boolean);
}

/** 从提示词的事件行里粗判一个候选，纯函数，方便测试。 */
export function guessCandidates(promptText) {
  const lines = String(promptText ?? '')
    .split('\n')
    .filter((line) => /evt_[a-z0-9_]+\s*\|/i.test(line));
  const pick = (pattern) => lines.filter((line) => pattern.test(line));

  const ledgerData = pick(/数据·账本/);
  const ledgerAny = pick(/账本/);
  const focus = pick(/专注/);
  const schedule = pick(/日程/);
  const scheduleUpdate = schedule.filter((line) => /修改数据/.test(line));
  const search = pick(/搜索/);
  const abandon = pick(/放弃填写/);
  const focusDone = focus.filter((line) => /修改数据/.test(line));
  const wechat = pick(/微信/);
  const video = pick(/视频|B站|哔哩|抖音/);
  const collect = pick(/收藏|稍后再看/);
  const work = pick(/钉钉|打卡|审批/);
  const device = pick(/使用记录·电脑/);
  const deep = device.filter((line) => /编程|工作|学习|终端|AI编程/.test(line));
  const fun = device.filter((line) => /娱乐|视频|游戏|社交|聊天/.test(line));
  const heavy = device.some((line) => {
    const match = /seconds=(\d+)/.exec(line);
    return match ? Number(match[1]) >= 10800 : false;
  });

  const candidates = [];

  if (heavy) {
    candidates.push({
      intent: 'device.rest',
      confidence: 0.74,
      rationale: '有一段电脑使用超过 3 小时，可能该起来走走了',
      evidence: idsFor(device).slice(0, 2),
      suggestedAction: { type: 'none', label: '', target: '' },
    });
  }
  if (deep.length && candidates.length < 2) {
    candidates.push({
      intent: 'device.deep_work',
      confidence: 0.7,
      rationale: '大段停留集中在编程/学习类应用，可能在深度投入',
      evidence: idsFor(deep).slice(0, 2),
      suggestedAction: { type: 'none', label: '', target: '' },
    });
  }
  if (fun.length && candidates.length < 2) {
    candidates.push({
      intent: 'device.distracted',
      confidence: 0.63,
      rationale: '娱乐和社交类占了不小比例，可能有点分心',
      evidence: idsFor(fun).slice(0, 2),
      suggestedAction: { type: 'none', label: '', target: '' },
    });
  }
  if (work.length) {
    candidates.push({
      intent: 'work.handle',
      confidence: 0.71,
      rationale: '刚在钉钉打卡、处理审批，可能还有工作要收尾',
      evidence: idsFor(work).slice(0, 2),
      suggestedAction: { type: 'navigate', label: '看工作台', target: 'dingtalk' },
    });
  }
  if (collect.length && candidates.length < 2) {
    candidates.push({
      intent: 'media.collect',
      confidence: 0.66,
      rationale: '收藏了视频，像是想留着以后看',
      evidence: idsFor(collect).slice(0, 2),
      suggestedAction: { type: 'navigate', label: '打开收藏夹', target: 'bilibili' },
    });
  }
  if (video.length >= 2 && candidates.length < 2) {
    candidates.push({
      intent: 'media.relax',
      confidence: 0.64,
      rationale: '连续刷了好几条视频，像是在放松',
      evidence: idsFor(video).slice(0, 2),
      suggestedAction: { type: 'none', label: '', target: '' },
    });
  }
  if (wechat.length >= 2 && candidates.length < 2) {
    candidates.push({
      intent: 'social.reply',
      confidence: 0.62,
      rationale: '打开微信聊了几句，可能还有消息要回',
      evidence: idsFor(wechat).slice(0, 2),
      suggestedAction: { type: 'navigate', label: '回消息', target: 'wechat' },
    });
  }
  if (abandon.length && (ledgerData.length || ledgerAny.length >= 2)) {
    candidates.push({
      intent: 'ledger.capture_plan',
      confidence: 0.74,
      rationale: '账本填到一半切走，回来又记了一笔，像是在补账',
      evidence: idsFor([...abandon, ...ledgerData, ...ledgerAny]).slice(0, 3),
      suggestedAction: { type: 'navigate', label: '去记账', target: 'ledger' },
    });
  }
  if (focusDone.length && candidates.length < 2) {
    candidates.push({
      intent: 'ledger.work_log',
      confidence: 0.66,
      rationale: '刚结束一段专注，可能想把这段工时补进账本',
      evidence: idsFor([...focusDone, ...ledgerData]).slice(0, 2),
      suggestedAction: { type: 'navigate', label: '补工时', target: 'ledger' },
    });
  }
  if (scheduleUpdate.length >= 2 && candidates.length < 2) {
    candidates.push({
      intent: 'schedule.reschedule',
      confidence: 0.72,
      rationale: '反复修改同一条日程的时间，像是在改期',
      evidence: idsFor(scheduleUpdate).slice(0, 2),
      suggestedAction: { type: 'navigate', label: '改日程', target: 'schedule' },
    });
  }
  if (schedule.length >= 2 && !scheduleUpdate.length && candidates.length < 2) {
    candidates.push({
      intent: 'schedule.create',
      confidence: 0.62,
      rationale: '反复翻日程空档，像是在找时间排新安排',
      evidence: idsFor(schedule).slice(0, 2),
      suggestedAction: { type: 'draft', label: '排个安排', target: 'schedule' },
    });
  }
  if (search.length >= 2 && candidates.length < 2) {
    candidates.push({
      intent: 'assistant.ask',
      confidence: 0.57,
      rationale: '连续搜了几次没找到，可能想直接问助手',
      evidence: idsFor(search).slice(0, 2),
      suggestedAction: { type: 'navigate', label: '问问助手', target: 'assistant' },
    });
  }
  if (!candidates.length && ledgerData.length) {
    candidates.push({
      intent: 'ledger.capture_plan',
      confidence: 0.58,
      rationale: '刚往账本里记了一笔，可能还有一笔要补',
      evidence: idsFor(ledgerData).slice(0, 2),
      suggestedAction: { type: 'navigate', label: '再去记账', target: 'ledger' },
    });
  }
  if (!candidates.length && ledgerAny.length >= 2) {
    candidates.push({
      intent: 'review.week',
      confidence: 0.52,
      rationale: '连着看了几次账本，可能想看看这周花销',
      evidence: idsFor(ledgerAny).slice(0, 2),
      suggestedAction: { type: 'navigate', label: '看周报', target: 'overview' },
    });
  }
  return candidates;
}

function writeJson(response, status, value) {
  const body = JSON.stringify(value);
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Content-Length': Buffer.byteLength(body),
  });
  response.end(body);
}

export function createMockModelServer({ logger = console, name = 'mock-intent' } = {}) {
  return http.createServer((request, response) => {
    if (request.method === 'OPTIONS') {
      response.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Headers': 'Authorization, Content-Type',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      });
      response.end();
      return;
    }
    if (request.method === 'GET' && request.url?.endsWith('/models')) {
      writeJson(response, 200, { object: 'list', data: [{ id: name, object: 'model', owned_by: 'intent-lens' }] });
      return;
    }
    if (request.method !== 'POST' || !request.url?.includes('/chat/completions')) {
      writeJson(response, 404, { error: { message: 'only /v1/chat/completions is mocked' } });
      return;
    }
    let body = '';
    request.on('data', (chunk) => { body += chunk; });
    request.on('end', () => {
      let userText = '';
      let model = name;
      try {
        const parsed = JSON.parse(body);
        model = parsed.model || name;
        const messages = Array.isArray(parsed.messages) ? parsed.messages : [];
        const lastUser = [...messages].reverse().find((message) => message?.role === 'user');
        userText = lastUser?.content ?? '';
      } catch {
        writeJson(response, 400, { error: { message: 'invalid json body' } });
        return;
      }
      const candidates = guessCandidates(userText);
      const content = JSON.stringify({ candidates });
      const promptChars = userText.length;
      logger.info?.(`[mock] 收到 ${promptChars} 字提示，回 ${candidates.length} 条候选（${candidates.map((item) => item.intent).join(', ') || '空'}）`);
      writeJson(response, 200, {
        id: 'chatcmpl-mock',
        object: 'chat.completion',
        created: Math.floor(Date.now() / 1000),
        model,
        choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
        usage: {
          prompt_tokens: Math.max(1, Math.round(promptChars / 2.2)),
          completion_tokens: Math.max(1, Math.round(content.length / 2.2)),
          total_tokens: Math.round((promptChars + content.length) / 2.2),
        },
      });
    });
  });
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  const portArg = process.argv.indexOf('--port');
  const port = Number(portArg >= 0 ? process.argv[portArg + 1] : process.env.MOCK_PORT || 18990);
  const server = createMockModelServer();
  server.listen(port, '127.0.0.1', () => {
    console.log('');
    console.log(`  模拟意图模型已启动：http://127.0.0.1:${server.address().port}/v1`);
    console.log('  在意图镜面板「设置 → 意图模型」里填：');
    console.log(`    地址  http://127.0.0.1:${server.address().port}/v1`);
    console.log('    模型  mock-intent');
    console.log('    Key   留空');
    console.log('  然后打开 http://127.0.0.1:18888/demo 跑剧本。按 Ctrl+C 停止。');
    console.log('');
  });
  process.on('SIGINT', () => { server.close(() => process.exit(0)); });
}
