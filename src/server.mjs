import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { applyPatches, publicConfig, saveConfig, TAXONOMY_SEED } from './config.mjs';
import { normalizeEvent } from './events.mjs';
import { createModelClient } from './model.mjs';
import { summarizeDays } from './vibetrace.mjs';
import { createRedactor } from './redact.mjs';
import { computeInsights, exportDataset } from './insights.mjs';
import { loadDefaultScenarios, runEvaluation } from './eval.mjs';
import {
  VERSION, KINDS, SOURCES, KIND_LABELS, DOMAIN_LABELS, TRIGGER_LABELS, STATUS_LABELS,
} from './lib/meta.mjs';

const MAX_EVENT_BODY = 256 * 1024;
const MAX_BODY = 64 * 1024;
const startedAt = Date.now();

function json(response, status, body, extraHeaders = {}) {
  const payload = JSON.stringify(body);
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders,
  });
  response.end(payload);
}

function text(response, status, body, contentType) {
  response.writeHead(status, {
    'Content-Type': contentType,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  response.end(body);
}

function readBody(request, limit) {
  return new Promise((resolve, reject) => {
    let size = 0;
    let tooLarge = false;
    const chunks = [];
    request.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        tooLarge = true;
        return;
      }
      chunks.push(chunk);
    });
    request.on('end', () => {
      if (tooLarge) {
        const error = new Error('body_too_large');
        error.status = 413;
        reject(error);
        return;
      }
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw.trim()) {
        resolve(null);
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch (error) {
        const failure = new Error('invalid_json');
        failure.status = 400;
        failure.cause = error;
        reject(failure);
      }
    });
    request.on('error', reject);
  });
}

function safeEqual(left, right) {
  const a = Buffer.from(String(left ?? ''));
  const b = Buffer.from(String(right ?? ''));
  return a.length === b.length && a.length > 0 && crypto.timingSafeEqual(a, b);
}

function bearer(request) {
  const header = String(request.headers.authorization ?? '');
  const match = /^Bearer\s+(.+)$/i.exec(header);
  return match ? match[1].trim() : '';
}

function originAllowed(origin, cors) {
  if (!origin) return true;
  if (Array.isArray(cors.origins) && cors.origins.includes(origin)) return true;
  if (!cors.allowLocalhost) return false;
  try {
    const url = new URL(origin);
    return ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(url.hostname);
  } catch {
    return false;
  }
}

function parseQueryTime(value) {
  if (value === null || value === undefined || value === '') return null;
  const numeric = Number(value);
  if (Number.isFinite(numeric) && !/[T:-]/.test(String(value))) return numeric > 1e12 ? numeric : numeric * 1000;
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) ? parsed : null;
}

const STATIC_FILES = {
  '/': { file: 'panel/index.html', type: 'text/html; charset=utf-8' },
  '/panel.js': { file: 'panel/app.js', type: 'text/javascript; charset=utf-8' },
  '/panel.css': { file: 'panel/app.css', type: 'text/css; charset=utf-8' },
  '/intent-beacon.js': { file: 'client/intent-beacon.js', type: 'text/javascript; charset=utf-8' },
  '/demo': { file: 'demo/index.html', type: 'text/html; charset=utf-8' },
  '/demo/': { file: 'demo/index.html', type: 'text/html; charset=utf-8' },
  '/demo.css': { file: 'demo/demo.css', type: 'text/css; charset=utf-8' },
  '/demo.js': { file: 'demo/demo.js', type: 'text/javascript; charset=utf-8' },
};

export function createServer({
  store, runtime, analyzer, scheduler, adapters = [], logger = console,
  configPath, panelDir, bus = null, dispatcher = null, onEventsIngested, onConfigChange, onDataCleared,
}) {
  const staticCache = new Map();
  const sseClients = new Set();
  const adapterList = () => (typeof adapters === 'function' ? adapters() : adapters);

  const getConfig = () => runtime.config;
  const setConfig = (next) => { runtime.config = next; };

  const staticRoot = path.resolve(panelDir, '..');

  function loadStatic(name) {
    const file = path.join(staticRoot, name);
    const stat = fs.statSync(file);
    const cached = staticCache.get(file);
    if (cached && cached.mtimeMs === stat.mtimeMs) return cached;
    const entry = { mtimeMs: stat.mtimeMs, content: fs.readFileSync(file) };
    staticCache.set(file, entry);
    return entry;
  }

  const server = http.createServer(async (request, response) => {
    const url = new URL(request.url ?? '/', `http://${request.headers.host ?? 'localhost'}`);
    const config = getConfig();
    const origin = request.headers.origin;

    if (origin && originAllowed(origin, config.cors)) {
      response.setHeader('Access-Control-Allow-Origin', origin);
      response.setHeader('Vary', 'Origin');
      response.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
      response.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
      response.setHeader('Access-Control-Max-Age', '600');
    }
    if (request.method === 'OPTIONS') {
      response.writeHead(204);
      response.end();
      return;
    }
    if (origin && !originAllowed(origin, config.cors)) {
      json(response, 403, { ok: false, error: 'origin_denied' });
      return;
    }

    try {
      if (request.method === 'GET' && url.pathname === '/health') {
        const counts = store.counts();
        json(response, 200, {
          ok: true,
          service: 'intent-lens',
          version: VERSION,
          uptimeSeconds: Math.round((Date.now() - startedAt) / 1000),
          db: counts,
          model: { enabled: config.model.enabled, baseUrl: config.model.baseUrl, model: config.model.model },
          scheduler: scheduler?.status?.() ?? null,
          adapters: adapterList().map((adapter) => adapter.status()),
          sseClients: sseClients.size,
        });
        return;
      }

      const staticEntry = STATIC_FILES[url.pathname];
      if (request.method === 'GET' && staticEntry) {
        const entry = loadStatic(staticEntry.file);
        text(response, 200, entry.content, staticEntry.type);
        return;
      }

      if (!url.pathname.startsWith('/api/')) {
        json(response, 404, { ok: false, error: 'not_found' });
        return;
      }

      const token = bearer(request);
      const isIngest = url.pathname === '/api/events' && request.method === 'POST';
      const authorized = safeEqual(token, config.adminToken) || (isIngest && safeEqual(token, config.ingestToken));
      if (!authorized) {
        json(response, 401, { ok: false, error: 'unauthorized', message: '需要正确的 Bearer token。' });
        return;
      }

      if (request.method === 'GET' && url.pathname === '/api/meta') {
        json(response, 200, {
          ok: true,
          version: VERSION,
          kinds: KINDS,
          sources: SOURCES,
          kindLabels: KIND_LABELS,
          domainLabels: DOMAIN_LABELS,
          triggerLabels: TRIGGER_LABELS,
          statusLabels: STATUS_LABELS,
          defaultTaxonomy: TAXONOMY_SEED,
        });
        return;
      }

      if (request.method === 'GET' && url.pathname === '/api/stream') {
        const headers = {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
        };
        if (origin && originAllowed(origin, config.cors)) {
          headers['Access-Control-Allow-Origin'] = origin;
          headers.Vary = 'Origin';
        }
        response.writeHead(200, headers);
        response.write(`event: connected\ndata: ${JSON.stringify({ ok: true, ts: Date.now() })}\n\n`);
        const writeEvent = (event) => {
          if (response.destroyed || response.writableEnded) return;
          response.write(`event: ${event.type}\ndata: ${JSON.stringify(event.data ?? {})}\n\n`);
        };
        const unsubscribe = bus ? bus.on(writeEvent) : () => {};
        const heartbeat = setInterval(() => {
          if (!response.destroyed && !response.writableEnded) response.write(': ping\n\n');
        }, 20000);
        heartbeat.unref?.();
        const client = {
          close() {
            clearInterval(heartbeat);
            unsubscribe();
            sseClients.delete(client);
            if (!response.destroyed && !response.writableEnded) response.end();
          },
        };
        sseClients.add(client);
        request.on('close', () => client.close());
        response.on('close', () => client.close());
        return;
      }

      if (request.method === 'POST' && url.pathname === '/api/events') {
        const body = await readBody(request, MAX_EVENT_BODY);
        const incoming = Array.isArray(body) ? body : body?.events;
        if (!Array.isArray(incoming)) {
          json(response, 400, { ok: false, error: 'invalid_body', message: '请求体需要是事件数组或 { events: [...] }。' });
          return;
        }
        if (incoming.length > 500) {
          json(response, 400, { ok: false, error: 'too_many_events', message: '一次最多 500 条事件。' });
          return;
        }
        const stamp = Date.now();
        const accepted = [];
        const rejected = [];
        incoming.forEach((raw, index) => {
          const result = normalizeEvent(raw, { now: stamp, defaultApp: body?.app || 'external' });
          if (result.ok) accepted.push(result.event);
          else rejected.push({ index, error: result.error });
        });
        const inserted = store.insertEvents(accepted);
        if (inserted.inserted > 0) {
          try { onEventsIngested?.(accepted); } catch { /* 忽略。 */ }
          bus?.emit('events:ingested', { inserted: inserted.inserted, app: body?.app || 'external' });
        }
        json(response, 200, {
          ok: true,
          accepted: accepted.length,
          inserted: inserted.inserted,
          duplicates: inserted.duplicates,
          ids: inserted.ids,
          rejected,
        });
        return;
      }

      if (request.method === 'GET' && url.pathname === '/api/events') {
        const events = store.listEvents({
          since: parseQueryTime(url.searchParams.get('since')),
          until: parseQueryTime(url.searchParams.get('until')),
          app: url.searchParams.get('app') || null,
          source: url.searchParams.get('source') || null,
          kind: url.searchParams.get('kind') || null,
          domain: url.searchParams.get('domain') || null,
          session: url.searchParams.get('session') || null,
          q: url.searchParams.get('q') || null,
          limit: Number(url.searchParams.get('limit') ?? 100),
          offset: Number(url.searchParams.get('offset') ?? 0),
          order: url.searchParams.get('order') === 'asc' ? 'asc' : 'desc',
        });
        json(response, 200, { ok: true, events });
        return;
      }

      const eventMatch = /^\/api\/events\/([^/]+)$/.exec(url.pathname);
      if (request.method === 'GET' && eventMatch) {
        const event = store.getEvent(decodeURIComponent(eventMatch[1]));
        if (!event) {
          json(response, 404, { ok: false, error: 'event_not_found' });
          return;
        }
        const payload = { ok: true, event };
        if (url.searchParams.get('redact') === '1') {
          payload.redacted = createRedactor(config.privacy).redactEvent(event);
        }
        json(response, 200, payload);
        return;
      }

      if (request.method === 'GET' && url.pathname === '/api/windows') {
        const options = {
          status: url.searchParams.get('status') || null,
          limit: Number(url.searchParams.get('limit') ?? 50),
          offset: Number(url.searchParams.get('offset') ?? 0),
        };
        const windows = store.listWindowsWithAnalyses
          ? store.listWindowsWithAnalyses(options)
          : store.listWindows(options);
        json(response, 200, { ok: true, windows });
        return;
      }

      if (request.method === 'GET' && url.pathname === '/api/analyses') {
        const analyses = store.listAnalyses({
          windowId: url.searchParams.get('windowId') || null,
          limit: Number(url.searchParams.get('limit') ?? 50),
        });
        json(response, 200, { ok: true, analyses });
        return;
      }

      if (request.method === 'GET' && url.pathname === '/api/rules/status') {
        json(response, 200, { ok: true, gate: scheduler?.diagnose?.() ?? null });
        return;
      }

      if (request.method === 'GET' && url.pathname === '/api/insights') {
        const days = Math.min(30, Math.max(1, Number(url.searchParams.get('days') ?? 7) || 7));
        json(response, 200, { ok: true, insights: computeInsights(store, { days }) });
        return;
      }

      if (request.method === 'GET' && url.pathname === '/api/export') {
        const days = Math.min(30, Math.max(1, Number(url.searchParams.get('days') ?? 7) || 7));
        const redact = url.searchParams.get('redact') !== '0';
        const format = url.searchParams.get('format') === 'jsonl' ? 'jsonl' : 'json';
        const dataset = exportDataset(store, { days, redact, privacy: config.privacy });
        if (format === 'jsonl') {
          const body = dataset.events.map((ev) => JSON.stringify(ev)).join('\n') + (dataset.events.length ? '\n' : '');
          response.writeHead(200, {
            'Content-Type': 'application/x-ndjson; charset=utf-8',
            'Content-Disposition': `attachment; filename="intentlens-events-${days}d.jsonl"`,
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
          });
          response.end(body);
          return;
        }
        response.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Disposition': `attachment; filename="intentlens-dataset-${days}d.json"`,
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        });
        response.end(JSON.stringify(dataset, null, 2));
        return;
      }

      if (request.method === 'GET' && url.pathname === '/api/deliveries') {
        const deliveries = store.listDeliveries ? store.listDeliveries({
          webhookId: url.searchParams.get('webhookId') || null,
          limit: Number(url.searchParams.get('limit') ?? 50),
        }) : [];
        json(response, 200, { ok: true, deliveries });
        return;
      }

      const webhookTestMatch = /^\/api\/webhooks\/([^/]+)\/test$/.exec(url.pathname);
      if (request.method === 'POST' && webhookTestMatch) {
        if (!dispatcher) {
          json(response, 501, { ok: false, error: 'dispatcher_unavailable', message: '分发器未启用。' });
          return;
        }
        try {
          const delivery = await dispatcher.testWebhook(decodeURIComponent(webhookTestMatch[1]));
          json(response, 200, { ok: true, delivery });
        } catch (error) {
          json(response, error.code === 'webhook_not_found' ? 404 : 500, { ok: false, error: error.code ?? 'webhook_error', message: error.message });
        }
        return;
      }

      if (request.method === 'GET' && url.pathname === '/api/eval/scenarios') {
        json(response, 200, { ok: true, scenarios: loadDefaultScenarios() });
        return;
      }

      if (request.method === 'GET' && url.pathname === '/api/eval/runs') {
        const runs = store.listEvalRuns ? store.listEvalRuns({ limit: Number(url.searchParams.get('limit') ?? 20) }) : [];
        json(response, 200, { ok: true, runs });
        return;
      }

      if (request.method === 'POST' && url.pathname === '/api/eval/run') {
        const body = await readBody(request, MAX_BODY);
        const mode = body?.mode === 'real' ? 'real' : 'mock';
        try {
          const report = await runEvaluation({
            scenarios: loadDefaultScenarios(),
            config,
            mode,
            store,
          });
          bus?.emit('eval:done', { id: report.id, mode: report.mode, passed: report.summary.passedScenarios });
          json(response, 200, { ok: true, report });
        } catch (error) {
          json(response, 400, { ok: false, error: 'eval_error', message: error.message });
        }
        return;
      }

      if (request.method === 'POST' && url.pathname === '/api/analyze') {
        const body = await readBody(request, MAX_BODY);
        if (body?.windowId) {
          const result = await analyzer.analyzeWindow(String(body.windowId));
          json(response, 200, { ok: true, ...result });
          return;
        }
        const from = body?.from ?? null;
        const to = body?.to ?? null;
        if (from === null || to === null) {
          json(response, 400, { ok: false, error: 'invalid_body', message: '需要 windowId，或 from 与 to。' });
          return;
        }
        const result = await analyzer.analyzeRange({ from, to, app: body?.app ?? null });
        json(response, 200, { ok: true, ...result });
        return;
      }

      if (request.method === 'GET' && url.pathname === '/api/candidates') {
        const candidates = store.listCandidates({
          status: url.searchParams.get('status') || 'all',
          since: parseQueryTime(url.searchParams.get('since')),
          limit: Number(url.searchParams.get('limit') ?? 100),
          offset: Number(url.searchParams.get('offset') ?? 0),
        });
        json(response, 200, { ok: true, candidates });
        return;
      }

      const feedbackMatch = /^\/api\/candidates\/([^/]+)\/feedback$/.exec(url.pathname);
      if (request.method === 'POST' && feedbackMatch) {
        const id = decodeURIComponent(feedbackMatch[1]);
        const body = await readBody(request, MAX_BODY);
        const verdict = String(body?.verdict ?? '');
        const candidate = store.getCandidate(id);
        if (!candidate) {
          json(response, 404, { ok: false, error: 'candidate_not_found' });
          return;
        }
        const transition = {
          useful: { status: 'accepted', feedback: 'useful' },
          not: { status: 'dismissed', feedback: 'not_useful' },
          dismiss: { status: 'dismissed', feedback: 'dismissed' },
        }[verdict];
        if (!transition) {
          json(response, 400, { ok: false, error: 'invalid_verdict', message: 'verdict 只能是 useful / not / dismiss。' });
          return;
        }
        const updated = store.updateCandidate(id, { ...transition, updated_at: Date.now() });
        bus?.emit('candidate:updated', { id, status: updated.status, feedback: updated.feedback });
        if (verdict === 'useful' && dispatcher) {
          dispatcher.dispatch('candidate.accepted', { candidate: updated }, {
            intent: updated.intent,
            confidence: updated.confidence,
            targetId: updated.id,
          }).catch(() => {});
        }
        json(response, 200, { ok: true, candidate: updated });
        return;
      }

      if (request.method === 'GET' && url.pathname === '/api/config') {
        json(response, 200, {
          ok: true,
          config: publicConfig(config, {
            version: VERSION,
            uptimeSeconds: Math.round((Date.now() - startedAt) / 1000),
            scheduler: scheduler?.status?.() ?? null,
            adapters: adapterList().map((adapter) => adapter.status()),
            analyzerInFlight: analyzer.inFlightCount?.() ?? 0,
          }),
        });
        return;
      }

      if (request.method === 'PUT' && url.pathname === '/api/config') {
        const body = await readBody(request, MAX_BODY);
        let next;
        try {
          next = applyPatches(config, body ?? {});
        } catch (error) {
          json(response, 400, { ok: false, error: 'invalid_config', message: error.message });
          return;
        }
        saveConfig(next, configPath);
        setConfig(next);
        try { onConfigChange?.(next); } catch (error) { logger.warn?.(`应用新配置时出错：${error.message}`); }
        bus?.emit('config:updated', { at: Date.now() });
        json(response, 200, {
          ok: true,
          config: publicConfig(next, {
            version: VERSION,
            scheduler: scheduler?.status?.() ?? null,
            adapters: adapterList().map((adapter) => adapter.status()),
          }),
        });
        return;
      }

      if (request.method === 'POST' && url.pathname === '/api/model/test') {
        const client = createModelClient({ config: config.model, logger });
        try {
          const result = await client.test();
          json(response, 200, { ok: true, ...result });
        } catch (error) {
          json(response, 502, { ok: false, error: error.code ?? 'model_error', message: error.message });
        }
        return;
      }

      if (request.method === 'GET' && url.pathname === '/api/vibetrace/days') {
        const limit = Math.min(30, Math.max(1, Number(url.searchParams.get('limit') ?? 7) || 7));
        const vt = config.adapters.vibetrace;
        if (!vt?.dir) {
          json(response, 404, { ok: false, error: 'vibetrace_not_configured', message: '没有配置 VibeTrace 数据目录。' });
          return;
        }
        const days = summarizeDays(vt.dir, { limit });
        json(response, 200, { ok: true, dir: vt.dir, days });
        return;
      }

      if (request.method === 'GET' && url.pathname === '/api/stats') {
        const hours = Math.min(168, Math.max(1, Number(url.searchParams.get('hours') ?? 24) || 24));
        const stats = store.stats({ hours });
        const promptTokens = Number(stats.promptTokens24h || 0);
        const completionTokens = Number(stats.completionTokens24h || 0);
        const actualTokens = promptTokens + completionTokens;
        const fallbackTokens = Math.round((stats.promptChars24h || 0) / 1.6);
        const estimatedTokens = actualTokens > 0 ? actualTokens : fallbackTokens;
        const inputForCost = promptTokens > 0 ? promptTokens : fallbackTokens;
        const estimatedCost =
          (inputForCost / 1_000_000) * Number(config.pricing.inputPerMillion ?? 0) +
          (completionTokens / 1_000_000) * Number(config.pricing.outputPerMillion ?? 0);
        json(response, 200, {
          ok: true,
          ...stats,
          actualTokens24h: actualTokens,
          estimatedTokens24h: estimatedTokens,
          estimatedCost24h: Math.round(estimatedCost * 10000) / 10000,
        });
        return;
      }

      if (request.method === 'DELETE' && url.pathname === '/api/data') {
        const body = await readBody(request, MAX_BODY);
        const scope = body?.scope === 'all' ? 'all' : 'events';
        const result = store.clearAll({ scope });
        try { onDataCleared?.(result); } catch (error) { logger.warn?.(`清空后重建适配器失败：${error.message}`); }
        bus?.emit('data:cleared', { scope: result.scope });
        json(response, 200, { ok: true, scope: result.scope, message: scope === 'all' ? '事件、窗口、候选、基线已清空。' : '事件、窗口与分析记录已清空。' });
        return;
      }

      json(response, 404, { ok: false, error: 'not_found' });
    } catch (error) {
      const status = error?.name === 'ModelError' ? 502 : error?.status === 413 ? 413 : error?.status === 400 ? 400 : error?.code === 'window_not_found' ? 404 : error?.code === 'invalid_range' || error?.code === 'range_too_wide' || error?.code === 'empty_range' ? 400 : 500;
      if (status >= 500) logger.error?.(`请求处理失败 ${request.method} ${url.pathname}：${error?.stack ?? error}`);
      json(response, status, {
        ok: false,
        error: error?.code ?? (status === 413 ? 'body_too_large' : 'server_error'),
        message: error?.message ?? '服务内部错误。',
      });
    }
  });

  const originalClose = server.close.bind(server);
  server.closeStreams = () => {
    for (const client of [...sseClients]) client.close();
  };
  server.close = (callback) => {
    server.closeStreams();
    server.closeIdleConnections?.();
    return originalClose(callback);
  };
  server.on('close', () => server.closeStreams());

  return server;
}
