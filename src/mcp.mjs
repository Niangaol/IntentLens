#!/usr/bin/env node
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { loadConfig } from './config.mjs';
import { openDatabase, createStore } from './db.mjs';
import { createRedactor } from './redact.mjs';
import { computeInsights } from './insights.mjs';
import { diagnoseGate } from './rules.mjs';
import { createAnalyzer } from './analyze.mjs';
import { VERSION } from './lib/meta.mjs';

const PROTOCOL_VERSION = '2024-11-05';

const TOOLS = [
  {
    name: 'intentlens_recent_intents',
    description: '获取最近识别出的用户意图候选列表（包含置信度、理由、证据事件 ID 与状态）。',
    inputSchema: {
      type: 'object',
      properties: {
        hours: { type: 'number', description: '查询最近多少小时，默认 24' },
        status: { type: 'string', enum: ['all', 'new', 'accepted', 'dismissed'], description: '按状态过滤，默认 all' },
        minConfidence: { type: 'number', description: '最低置信度 0-1，默认 0' },
        limit: { type: 'number', description: '最多返回条数，默认 20' },
      },
    },
  },
  {
    name: 'intentlens_recent_events',
    description: '获取最近采集的用户操作与系统信号（已自动执行隐私脱敏，绝不泄露手机号/身份证/邮箱/备注）。',
    inputSchema: {
      type: 'object',
      properties: {
        hours: { type: 'number', description: '查询最近多少小时，默认 6' },
        app: { type: 'string', description: '按来源应用过滤，如 shunshou / vibetrace' },
        domain: { type: 'string', description: '按领域过滤，如 ledger / schedule / device' },
        source: { type: 'string', enum: ['ui', 'data', 'system', 'agent', 'engine'], description: '按事件来源过滤' },
        limit: { type: 'number', description: '最多返回条数，默认 30' },
      },
    },
  },
  {
    name: 'intentlens_insights',
    description: '获取近 N 天的行为洞察汇总：24 小时节律、领域占比、高频操作链路与意图反馈准确率。',
    inputSchema: {
      type: 'object',
      properties: {
        days: { type: 'number', description: '统计天数（1-30），默认 7' },
      },
    },
  },
  {
    name: 'intentlens_gate_status',
    description: '查看规则闸门当前状态：待评估事件数、每小时配额、冷却时间与是否满足触发条件。',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'intentlens_submit_feedback',
    description: '为指定候选意图提交反馈（useful / not / dismiss），用于校准后续置信度与模型参考。',
    inputSchema: {
      type: 'object',
      required: ['candidateId', 'verdict'],
      properties: {
        candidateId: { type: 'string', description: '候选意图 ID（cand_...）' },
        verdict: { type: 'string', enum: ['useful', 'not', 'dismiss'], description: '反馈结论' },
      },
    },
  },
  {
    name: 'intentlens_trigger_analysis',
    description: '手动触发一次指定时间范围的意图分析（需要模型已启用且配置正确）。',
    inputSchema: {
      type: 'object',
      properties: {
        minutes: { type: 'number', description: '分析最近多少分钟，默认 60，最大 1440' },
        app: { type: 'string', description: '可选，限定来源应用' },
      },
    },
  },
];

const RESOURCES = [
  {
    uri: 'intentlens://summary/today',
    name: '今日行为与意图摘要',
    description: '实时汇总最近 24 小时内的高置信度意图、领域分布与行为节律。',
    mimeType: 'text/markdown',
  },
  {
    uri: 'intentlens://taxonomy',
    name: '当前意图表',
    description: '当前生效的所有候选意图定义（id、标签、领域、线索）。',
    mimeType: 'application/json',
  },
];

export function createMcpHandler({
  root,
  configPath = null,
  env = process.env,
  now = Date.now,
} = {}) {
  const loaded = loadConfig({ root, configPath, env });
  const config = loaded.config;
  const db = openDatabase(path.join(config.dataDir, 'intent.db'));
  const store = createStore(db, { now });
  const analyzer = createAnalyzer({ store, getConfig: () => config, logger: { info() {}, warn() {}, error() {} }, now });

  function jsonResult(data) {
    return {
      content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
    };
  }

  async function callTool(name, args = {}) {
    const stamp = now();
    if (name === 'intentlens_recent_intents') {
      const hours = Math.min(168, Math.max(1, Number(args.hours ?? 24) || 24));
      const minConf = Math.max(0, Math.min(1, Number(args.minConfidence ?? 0) || 0));
      const limit = Math.min(100, Math.max(1, Math.trunc(Number(args.limit ?? 20) || 20)));
      const status = args.status || 'all';
      const rows = store.listCandidates({ status, since: stamp - hours * 3600 * 1000, limit: 200 })
        .filter((item) => (item.confidence ?? 0) >= minConf)
        .slice(0, limit);
      return jsonResult({ count: rows.length, candidates: rows });
    }

    if (name === 'intentlens_recent_events') {
      const hours = Math.min(168, Math.max(1, Number(args.hours ?? 6) || 6));
      const limit = Math.min(200, Math.max(1, Math.trunc(Number(args.limit ?? 30) || 30)));
      const events = store.listEvents({
        since: stamp - hours * 3600 * 1000,
        until: stamp,
        app: args.app || null,
        domain: args.domain || null,
        source: args.source || null,
        limit,
        order: 'desc',
      });
      const redactor = createRedactor(config.privacy);
      return jsonResult({
        redacted: true,
        count: events.length,
        events: events.map((ev) => redactor.redactEvent(ev)),
      });
    }

    if (name === 'intentlens_insights') {
      const days = Math.min(30, Math.max(1, Number(args.days ?? 7) || 7));
      return jsonResult(computeInsights(store, { days, now: stamp }));
    }

    if (name === 'intentlens_gate_status') {
      const kv = store.getKV('scheduler') ?? {};
      const since = kv.lastWindowTo ?? stamp - 30 * 60 * 1000;
      const events = store.listEvents({ since, until: stamp, limit: 1000, order: 'asc' });
      return jsonResult({
        modelEnabled: Boolean(config.model.enabled),
        ...diagnoseGate({ events, now: stamp, rules: config.rules, state: kv }),
      });
    }

    if (name === 'intentlens_submit_feedback') {
      const id = String(args.candidateId ?? '');
      const verdict = String(args.verdict ?? '');
      const existing = store.getCandidate(id);
      if (!existing) return { isError: true, content: [{ type: 'text', text: `未找到候选意图：${id}` }] };
      const transition = {
        useful: { status: 'accepted', feedback: 'useful' },
        not: { status: 'dismissed', feedback: 'not_useful' },
        dismiss: { status: 'dismissed', feedback: 'dismissed' },
      }[verdict];
      if (!transition) return { isError: true, content: [{ type: 'text', text: 'verdict 必须是 useful / not / dismiss' }] };
      const updated = store.updateCandidate(id, { ...transition, updated_at: stamp });
      return jsonResult({ ok: true, candidate: updated });
    }

    if (name === 'intentlens_trigger_analysis') {
      const minutes = Math.min(1440, Math.max(1, Number(args.minutes ?? 60) || 60));
      const result = await analyzer.analyzeRange({
        from: stamp - minutes * 60 * 1000,
        to: stamp,
        app: args.app || null,
      });
      return jsonResult(result);
    }

    return { isError: true, content: [{ type: 'text', text: `未知工具：${name}` }] };
  }

  function readResource(uri) {
    if (uri === 'intentlens://taxonomy') {
      return {
        contents: [{
          uri,
          mimeType: 'application/json',
          text: JSON.stringify(config.taxonomy, null, 2),
        }],
      };
    }
    if (uri === 'intentlens://summary/today') {
      const stamp = now();
      const insights = computeInsights(store, { days: 1, now: stamp });
      const candidates = store.listCandidates({ status: 'all', since: stamp - 24 * 3600 * 1000, limit: 10 });
      const lines = [
        '# 意图镜 IntentLens · 今日行为与意图摘要',
        '',
        `- 近 24h 事件：${insights.summary.totalEvents} 条（有效操作 ${insights.summary.informativeEvents} 条）`,
        `- 近 24h 候选意图：${insights.summary.totalCandidates} 条`,
        `- 高峰时段：${insights.summary.peakHour !== null ? `${insights.summary.peakHour}:00` : '暂无'}`,
        '',
        '## 最近候选意图',
        ...(candidates.length
          ? candidates.map((c) => `- **${c.label || c.intent}** (${Math.round((c.confidence || 0) * 100)}%, ${c.status})：${c.rationale}`)
          : ['- 暂无候选意图']),
      ];
      return {
        contents: [{ uri, mimeType: 'text/markdown', text: lines.join('\n') }],
      };
    }
    throw new Error(`未知资源：${uri}`);
  }

  async function handleMessage(msg) {
    if (!msg || typeof msg !== 'object') return null;
    const { id, method, params } = msg;
    const hasId = id !== undefined && id !== null;

    if (method === 'notifications/initialized' || method === 'notifications/cancelled') {
      return null;
    }

    try {
      let result;
      if (method === 'initialize') {
        result = {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: { tools: {}, resources: {} },
          serverInfo: { name: 'intent-lens', version: VERSION },
        };
      } else if (method === 'ping') {
        result = {};
      } else if (method === 'tools/list') {
        result = { tools: TOOLS };
      } else if (method === 'tools/call') {
        result = await callTool(params?.name, params?.arguments || {});
      } else if (method === 'resources/list') {
        result = { resources: RESOURCES };
      } else if (method === 'resources/read') {
        result = readResource(params?.uri);
      } else {
        if (!hasId) return null;
        return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } };
      }
      if (!hasId) return null;
      return { jsonrpc: '2.0', id, result };
    } catch (error) {
      if (!hasId) return null;
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32000, message: error?.message ?? 'Internal error' },
      };
    }
  }

  function close() {
    try { db.close(); } catch { /* ignore */ }
  }

  return { handleMessage, close, store, config };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
  const handler = createMcpHandler({ root });
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  let queue = Promise.resolve();

  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    queue = queue.then(async () => {
      let msg;
      try {
        msg = JSON.parse(trimmed);
      } catch {
        process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })}\n`);
        return;
      }
      const reply = await handler.handleMessage(msg);
      if (reply) process.stdout.write(`${JSON.stringify(reply)}\n`);
    }).catch((err) => {
      process.stderr.write(`[intent-lens mcp] ${err?.message ?? err}\n`);
    });
  });

  const finish = () => {
    queue.finally(() => {
      handler.close();
      process.exit(0);
    });
  };
  rl.on('close', finish);
  process.on('SIGINT', finish);
  process.on('SIGTERM', finish);
}
