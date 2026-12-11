import crypto from 'node:crypto';

export const KINDS = [
  'ui.session.start', 'ui.session.end', 'ui.route.enter', 'ui.click', 'ui.input',
  'ui.form.submit', 'ui.form.abandon', 'ui.search', 'ui.error',
  'data.create', 'data.update', 'data.delete',
  'system.payment', 'system.notification', 'system.calendar', 'system.app', 'system.usage',
  'agent.call',
  'engine.baseline', 'engine.warning',
];

export const SOURCES = ['ui', 'data', 'system', 'agent', 'engine'];

export const DOMAIN_LABELS = {
  ledger: '账本',
  schedule: '日程',
  focus: '专注',
  trip: '旅记',
  countdown: '倒计时',
  course: '课程',
  workplace: '兼职单位',
  service: '校园服务',
  assistant: '助手',
  system: '系统',
  app: '应用',
  auth: '账户',
  settings: '设置',
  device: '电脑',
};

const KIND_LABELS = {
  'ui.session.start': '打开应用',
  'ui.session.end': '离开应用',
  'ui.route.enter': '进入页面',
  'ui.click': '点击',
  'ui.input': '输入',
  'ui.form.submit': '提交表单',
  'ui.form.abandon': '放弃填写',
  'ui.search': '搜索',
  'ui.error': '遇到报错',
  'data.create': '新增数据',
  'data.update': '修改数据',
  'data.delete': '删除数据',
  'system.payment': '付款通知',
  'system.notification': '系统通知',
  'system.calendar': '日历同步',
  'system.app': '应用切换',
  'agent.call': '助手调用',
  'engine.baseline': '建立基线',
  'engine.warning': '引擎告警',
};

const PREVIEW_KEYS = [
  'title', 'name', 'summary', 'task', 'category', 'type', 'direction',
  'amountCents', 'durationMinutes', 'minutes', 'status', 'action', 'tool',
  'merchant', 'package', 'from', 'to', 'date', 'city', 'reason',
  'seconds', 'sessions', 'exe', 'aiTool', 'browserCategory',
];

const MAX_PAYLOAD_BYTES = 8192;
const MAX_PAYLOAD_DEPTH = 3;
const MAX_PAYLOAD_KEYS = 40;
const ID_RE = /^[A-Za-z0-9_:.-]{4,120}$/;
const DOMAIN_RE = /^[a-z][a-z0-9_-]{0,39}$/;

export function makeEventId(now = Date.now()) {
  return `evt_${now.toString(36)}_${crypto.randomBytes(5).toString('hex')}`;
}

export function kindLabel(kind) {
  return KIND_LABELS[kind] ?? kind;
}

export function domainLabel(domain) {
  return DOMAIN_LABELS[domain] ?? (domain || '通用');
}

function inferSource(kind) {
  const prefix = kind.split('.')[0];
  return SOURCES.includes(prefix) ? prefix : 'ui';
}

function toTimestamp(value, now) {
  if (value === undefined || value === null || value === '') return now;
  if (value instanceof Date) return value.getTime();
  if (typeof value === 'number' && Number.isFinite(value)) return value > 1e12 ? value : value * 1000;
  if (typeof value === 'string') {
    const numeric = Number(value);
    if (Number.isFinite(numeric) && value.trim() !== '' && !/[T:-]/.test(value)) {
      return numeric > 1e12 ? numeric : numeric * 1000;
    }
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : NaN;
  }
  return NaN;
}

function payloadDepth(value, depth = 0) {
  if (depth > MAX_PAYLOAD_DEPTH) return Infinity;
  if (Array.isArray(value)) return value.reduce((max, item) => Math.max(max, payloadDepth(item, depth + 1)), depth);
  if (value && typeof value === 'object') {
    return Object.values(value).reduce((max, item) => Math.max(max, payloadDepth(item, depth + 1)), depth);
  }
  return depth;
}

function sanitizePayload(input) {
  if (input === undefined || input === null) return {};
  if (typeof input !== 'object' || Array.isArray(input)) return null;
  const keys = Object.keys(input);
  if (keys.length > MAX_PAYLOAD_KEYS) return null;
  const clean = {};
  for (const key of keys) {
    const value = input[key];
    if (value === undefined) continue;
    if (typeof key !== 'string' || key.length > 60) return null;
    clean[key] = value;
  }
  if (payloadDepth(clean) > MAX_PAYLOAD_DEPTH) return null;
  const bytes = Buffer.byteLength(JSON.stringify(clean), 'utf8');
  if (bytes > MAX_PAYLOAD_BYTES) return null;
  return clean;
}

/**
 * 把外部输入规范化成一条事件。返回 { ok:true, event } 或 { ok:false, error }。
 * 这里不写库，便于 API 逐条报错和测试。
 */
export function normalizeEvent(raw, { now = Date.now(), defaultApp = 'unknown' } = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: '事件需要是一个对象。' };
  }
  const app = typeof raw.app === 'string' ? raw.app.trim().slice(0, 60) : defaultApp;
  if (!app) return { ok: false, error: '缺少事件来源应用（app）。' };

  const kind = typeof raw.kind === 'string' ? raw.kind.trim() : '';
  if (!KINDS.includes(kind)) return { ok: false, error: `未知事件类型：${kind || '(空)'}` };

  const source = typeof raw.source === 'string' && SOURCES.includes(raw.source) ? raw.source : inferSource(kind);

  const domainRaw = typeof raw.domain === 'string' ? raw.domain.trim() : '';
  if (domainRaw && !DOMAIN_RE.test(domainRaw)) return { ok: false, error: `domain 格式不正确：${domainRaw}` };
  const domain = domainRaw || (kind.startsWith('data.') ? 'app' : null);

  const id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : makeEventId(now);
  if (!ID_RE.test(id)) return { ok: false, error: `事件 id 格式不正确：${id}` };

  const occurredAt = toTimestamp(raw.occurredAt ?? raw.at, now);
  if (!Number.isFinite(occurredAt)) return { ok: false, error: 'occurredAt 不是可识别的时间。' };
  if (occurredAt > now + 2 * 24 * 3600 * 1000) return { ok: false, error: 'occurredAt 太靠后（超过两天）。' };
  if (occurredAt < now - 400 * 24 * 3600 * 1000) return { ok: false, error: 'occurredAt 太靠前（超过 400 天）。' };

  const payload = sanitizePayload(raw.payload);
  if (payload === null) return { ok: false, error: 'payload 过大、层级太深或不是普通对象。' };

  const target = typeof raw.target === 'string' ? raw.target.trim().slice(0, 200) : '';
  const session = typeof raw.session === 'string' ? raw.session.trim().slice(0, 100) : '';
  const actorRaw = typeof raw.actor === 'string' ? raw.actor.trim() : '';
  const actor = ['user', 'agent', 'app', 'system'].includes(actorRaw)
    ? actorRaw
    : source === 'ui' ? 'user' : source === 'agent' ? 'agent' : source === 'data' ? 'app' : 'system';

  const dedupeKey = typeof raw.dedupeKey === 'string' && raw.dedupeKey.trim()
    ? raw.dedupeKey.trim().slice(0, 240)
    : null;

  return {
    ok: true,
    event: {
      id,
      app: app.slice(0, 60),
      session,
      source,
      kind,
      domain,
      target,
      actor,
      occurredAt,
      payload,
      dedupeKey,
      schemaVersion: 1,
    },
  };
}

/** 给提示词用的一行摘要：短、稳定、不含嵌套 JSON。 */
export function eventLine(event, { timeZone = 'Asia/Shanghai' } = {}) {
  const time = new Intl.DateTimeFormat('zh-CN', {
    timeZone, hour: '2-digit', minute: '2-digit', hour12: false,
  }).format(new Date(event.occurredAt));
  const payload = previewPayload(event.payload);
  const domain = event.domain ? `·${domainLabel(event.domain)}` : '';
  const target = event.target ? ` ${event.target}` : '';
  const tail = payload ? ` ${payload}` : '';
  return `${event.id} | ${time} | ${kindLabel(event.kind)}${domain}${target}${tail}`;
}

export function previewPayload(payload, maxLength = 90) {
  if (!payload || typeof payload !== 'object') return '';
  const parts = [];
  for (const key of PREVIEW_KEYS) {
    if (payload[key] === undefined || payload[key] === null || payload[key] === '') continue;
    let value = payload[key];
    if (typeof value === 'number' && (key === 'amountCents')) value = `¥${(value / 100).toFixed(2)}`;
    else if (typeof value === 'object') value = JSON.stringify(value).slice(0, 40);
    else value = String(value).replace(/\s+/g, ' ').slice(0, 40);
    parts.push(`${key}=${value}`);
    if (parts.length >= 5) break;
  }
  const text = parts.join(' ');
  return text.length > maxLength ? `${text.slice(0, maxLength)}…` : text;
}

/** 排序与采样权重：真实数据变更比页面浏览更值钱。 */
export function eventWeight(event) {
  if (event.source === 'data' || event.source === 'agent') return 3;
  if (event.kind === 'system.payment' || event.source === 'system') return 3;
  if (event.kind === 'ui.form.submit' || event.kind === 'ui.form.abandon' || event.kind === 'ui.error') return 2.5;
  if (event.kind === 'ui.input' || event.kind === 'ui.search') return 2;
  if (event.kind === 'ui.click') return 1.5;
  if (event.kind === 'ui.route.enter') return 1;
  if (event.kind === 'engine.baseline' || event.kind === 'engine.warning') return 0.2;
  return 1;
}

export function sampleForPrompt(events, max) {
  if (events.length <= max) return [...events];
  const ranked = events
    .map((event, index) => ({ event, index, score: eventWeight(event) }))
    .sort((left, right) => right.score - left.score || right.index - left.index)
    .slice(0, max)
    .sort((left, right) => left.event.occurredAt - right.event.occurredAt || left.index - right.index)
    .map((item) => item.event);
  return ranked;
}
