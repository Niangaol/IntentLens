import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const TAXONOMY_SEED = [
  { id: 'ledger.capture_plan', label: '想补记账', domain: 'ledger', description: '反复打开账本、编辑或翻看支出分类，可能在补记一笔支出。', clues: ['打开账本页', '新增或编辑支出', '查看分类统计'] },
  { id: 'ledger.work_log', label: '想补工时', domain: 'ledger', description: '刚结束专注或班次，可能在补记这段工时。', clues: ['专注结束', '打开账本页', '编辑工时记录'] },
  { id: 'schedule.create', label: '想排日程', domain: 'schedule', description: '在日程页来回找时间、查看空档，可能想新建一个安排。', clues: ['打开日程页', '切换日期', '查看空档'] },
  { id: 'schedule.reschedule', label: '想改时间', domain: 'schedule', description: '反复打开同一条日程或拖拽时间，可能在改期。', clues: ['打开同一条日程', '修改时间', '取消后重建'] },
  { id: 'focus.start', label: '想开始专注', domain: 'focus', description: '打开专注页、设置时长或反复看倒计时，可能准备开始专注。', clues: ['进入专注页', '调整时长', '选任务'] },
  { id: 'review.week', label: '想看复盘', domain: 'overview', description: '连续查看周报、账单汇总或历史记录，可能想复盘。', clues: ['打开汇总页', '切换周/月', '查看历史'] },
  { id: 'trip.plan', label: '想规划旅记', domain: 'trip', description: '翻旅记、加城市或打包清单，可能在规划出行。', clues: ['打开旅记', '添加城市', '编辑打包清单'] },
  { id: 'cleanup.tidy', label: '想整理去重', domain: 'app', description: '反复删除、修正同一条数据，可能在清理重复记录。', clues: ['删除记录', '修改同一条', '反复搜索'] },
  { id: 'assistant.ask', label: '想直接问助手', domain: 'assistant', description: '反复打开助手或输入半句话，可能想让助手代劳。', clues: ['打开助手', '输入后放弃', '连续搜索'] },
  { id: 'social.reply', label: '想回消息', domain: 'social', description: '反复打开微信、输入又删，可能在犹豫怎么回。', clues: ["打开微信", "进聊天", "输入后没发"] },
  { id: 'media.relax', label: '想刷视频放松', domain: 'video', description: '在抖音或 B 站连续刷多条、点赞，可能只是想放松一下。', clues: ["连续下一条", "点赞", "刷视频"] },
  { id: 'media.collect', label: '想收藏内容', domain: 'video', description: '收藏或稍后再看，可能想留着以后再看。', clues: ["收藏", "稍后再看", "点赞投币"] },
  { id: 'work.handle', label: '想处理工作', domain: 'work', description: '打卡、审批、工作群消息，可能在处理事务。', clues: ["打卡", "审批", "工作群"] },
  { id: 'device.deep_work', label: '想深度投入', domain: 'device', description: '在 IDE、终端或文档里连续停留很久，可能正在写代码或学习。', clues: ['VS Code / 终端长时间', 'AI 编程工具', '文档'] },
  { id: 'device.distracted', label: '有点分心', domain: 'device', description: '娱乐、视频、游戏类占比高，或在多个应用间频繁切换。', clues: ['视频/游戏时长高', '频繁切换', '社交软件'] },
  { id: 'device.rest', label: '该休息了', domain: 'device', description: '连续使用电脑时间过长，或已经是深夜还在用。', clues: ['单次使用超过 3 小时', '深夜使用', '连续多天高强度'] },
  { id: 'idle', label: '没有明确意图', domain: 'app', description: '只是随便看看，没有可执行的下一个动作。', clues: ['零散浏览', '无连续操作'] },
];

export const DEFAULT_RULES = {
  burstMinEvents: 6,
  burstWindowMinutes: 10,
  minGapMinutes: 8,
  maxPerHour: 6,
  maxEventsPerPrompt: 60,
  quietMaxMinutes: 120,
  dailyAt: '22:00',
  morningAt: '08:00',
};

export const DEFAULT_MODEL = {
  enabled: true,
  baseUrl: 'http://127.0.0.1:11434/v1',
  model: 'ling-3.0-tiny:32k',
  apiKey: '',
  temperature: 0.2,
  maxTokens: 800,
  timeoutMs: 180000,
  jsonMode: 'auto',
};

export const DEFAULT_PRIVACY = {
  redactBeforeModel: true,
  stripKeys: ['text', 'note'],
  patterns: ['phone', 'id', 'card', 'email'],
};

export const DEFAULT_ADAPTERS = {
  shunshouFiles: {
    enabled: false,
    dir: '',
    pollMs: 15000,
    app: 'shunshou',
  },
  jsonlWatch: {
    enabled: false,
    pollMs: 10000,
    sources: [],
  },
  vibetrace: {
    enabled: false,
    dir: '',
    pollMs: 60000,
    app: 'vibetrace',
    backfillDays: 7,
    minTotalSeconds: 30,
  },
};

export const DEFAULT_CORS = { allowLocalhost: true, origins: [] };

export const DEFAULT_WEBHOOKS = [];
export const WEBHOOK_EVENTS = ['candidate.created', 'candidate.accepted', 'analysis.failed'];

const PATTERN_NAMES = ['phone', 'id', 'card', 'email'];
const JSON_MODE_VALUES = ['auto', 'on', 'off'];

export function newToken() {
  return crypto.randomBytes(18).toString('base64url');
}

export function defaultConfig() {
  return {
    version: 1,
    port: 18888,
    host: '127.0.0.1',
    dataDir: 'data',
    retentionDays: 30,
    ingestToken: newToken(),
    adminToken: newToken(),
    privacy: structuredClone(DEFAULT_PRIVACY),
    model: structuredClone(DEFAULT_MODEL),
    rules: { ...DEFAULT_RULES },
    pricing: { inputPerMillion: 0, outputPerMillion: 0 },
    taxonomy: structuredClone(TAXONOMY_SEED),
    adapters: structuredClone(DEFAULT_ADAPTERS),
    cors: structuredClone(DEFAULT_CORS),
    webhooks: structuredClone(DEFAULT_WEBHOOKS),
  };
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function clampInt(value, min, max, fallback) {
  const number = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(number)));
}

function clampNumber(value, min, max, fallback) {
  const number = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, number));
}

function cleanString(value, maxLength, fallback = '') {
  if (typeof value !== 'string') return fallback;
  return value.trim().slice(0, maxLength);
}

export function normalizeBaseUrl(value) {
  const raw = cleanString(value, 500, DEFAULT_MODEL.baseUrl).replace(/\/+$/, '');
  if (!raw) return DEFAULT_MODEL.baseUrl;
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('模型地址需要是完整的 http:// 或 https:// 地址。');
  }
  if (!['http:', 'https:'].includes(url.protocol)) {
    throw new Error('模型地址需要以 http:// 或 https:// 开头。');
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new Error('模型地址不能带账号、查询参数或锚点。');
  }
  return raw;
}

export function normalizeModel(value, current = DEFAULT_MODEL) {
  const source = isPlainObject(value) ? value : {};
  const merged = { ...current, ...source };
  const jsonMode = JSON_MODE_VALUES.includes(merged.jsonMode) ? merged.jsonMode : 'auto';
  return {
    enabled: merged.enabled !== false,
    baseUrl: normalizeBaseUrl(merged.baseUrl),
    model: cleanString(merged.model, 200, ''),
    apiKey: typeof merged.apiKey === 'string' ? merged.apiKey.trim().slice(0, 500) : '',
    temperature: clampNumber(merged.temperature, 0, 2, DEFAULT_MODEL.temperature),
    maxTokens: clampInt(merged.maxTokens, 64, 8192, DEFAULT_MODEL.maxTokens),
    timeoutMs: clampInt(merged.timeoutMs, 1000, 300000, DEFAULT_MODEL.timeoutMs),
    jsonMode,
  };
}

function normalizeClock(value, fallback) {
  const text = cleanString(value, 5, fallback);
  return /^([01]\d|2[0-3]):[0-5]\d$/.test(text) ? text : fallback;
}

export function normalizeRules(value, current = DEFAULT_RULES) {
  const source = isPlainObject(value) ? value : {};
  const merged = { ...current, ...source };
  return {
    burstMinEvents: clampInt(merged.burstMinEvents, 2, 50, DEFAULT_RULES.burstMinEvents),
    burstWindowMinutes: clampInt(merged.burstWindowMinutes, 1, 120, DEFAULT_RULES.burstWindowMinutes),
    minGapMinutes: clampInt(merged.minGapMinutes, 0, 240, DEFAULT_RULES.minGapMinutes),
    maxPerHour: clampInt(merged.maxPerHour, 1, 60, DEFAULT_RULES.maxPerHour),
    maxEventsPerPrompt: clampInt(merged.maxEventsPerPrompt, 10, 200, DEFAULT_RULES.maxEventsPerPrompt),
    quietMaxMinutes: clampInt(merged.quietMaxMinutes, 15, 1440, DEFAULT_RULES.quietMaxMinutes),
    dailyAt: normalizeClock(merged.dailyAt, DEFAULT_RULES.dailyAt),
    morningAt: normalizeClock(merged.morningAt, DEFAULT_RULES.morningAt),
  };
}

export function normalizePrivacy(value, current = DEFAULT_PRIVACY) {
  const source = isPlainObject(value) ? value : {};
  const merged = { ...current, ...source };
  const patterns = Array.isArray(merged.patterns)
    ? merged.patterns.filter((name) => PATTERN_NAMES.includes(name))
    : current.patterns;
  const stripKeys = Array.isArray(merged.stripKeys)
    ? merged.stripKeys.filter((key) => typeof key === 'string' && key.trim()).map((key) => key.trim().slice(0, 40)).slice(0, 20)
    : current.stripKeys;
  return {
    redactBeforeModel: merged.redactBeforeModel !== false,
    stripKeys,
    patterns: patterns.length ? patterns : current.patterns,
  };
}

export function normalizeTaxonomy(value, current = TAXONOMY_SEED) {
  if (!Array.isArray(value) || value.length === 0) return structuredClone(current);
  const seen = new Set();
  const result = [];
  for (const item of value.slice(0, 40)) {
    if (!isPlainObject(item)) continue;
    const id = cleanString(item.id, 60, '');
    if (!/^[a-z][a-z0-9_.-]{1,60}$/.test(id) || seen.has(id)) continue;
    const label = cleanString(item.label, 30, '');
    if (!label) continue;
    seen.add(id);
    result.push({
      id,
      label,
      domain: cleanString(item.domain, 40, ''),
      description: cleanString(item.description, 200, ''),
      clues: Array.isArray(item.clues)
        ? item.clues.filter((clue) => typeof clue === 'string' && clue.trim()).map((clue) => clue.trim().slice(0, 40)).slice(0, 8)
        : [],
    });
  }
  return result.length ? result : structuredClone(current);
}

export function normalizeAdapters(value, current = DEFAULT_ADAPTERS) {
  const source = isPlainObject(value) ? value : {};
  const shunshou = { ...current.shunshouFiles, ...(isPlainObject(source.shunshouFiles) ? source.shunshouFiles : {}) };
  const watch = { ...current.jsonlWatch, ...(isPlainObject(source.jsonlWatch) ? source.jsonlWatch : {}) };
  const vibetrace = { ...current.vibetrace, ...(isPlainObject(source.vibetrace) ? source.vibetrace : {}) };
  const sources = Array.isArray(watch.sources)
    ? watch.sources
      .filter((item) => isPlainObject(item) && typeof item.file === 'string' && item.file.trim())
      .slice(0, 20)
      .map((item) => ({ file: cleanString(item.file, 1000, ''), app: cleanString(item.app, 60, 'custom') }))
    : [];
  return {
    shunshouFiles: {
      enabled: shunshou.enabled === true,
      dir: cleanString(shunshou.dir, 1000, DEFAULT_ADAPTERS.shunshouFiles.dir),
      pollMs: clampInt(shunshou.pollMs, 2000, 600000, DEFAULT_ADAPTERS.shunshouFiles.pollMs),
      app: cleanString(shunshou.app, 60, 'shunshou') || 'shunshou',
    },
    jsonlWatch: {
      enabled: watch.enabled === true,
      pollMs: clampInt(watch.pollMs, 2000, 600000, DEFAULT_ADAPTERS.jsonlWatch.pollMs),
      sources,
    },
    vibetrace: {
      enabled: vibetrace.enabled === true,
      dir: cleanString(vibetrace.dir, 1000, DEFAULT_ADAPTERS.vibetrace.dir),
      pollMs: clampInt(vibetrace.pollMs, 5000, 600000, DEFAULT_ADAPTERS.vibetrace.pollMs),
      app: cleanString(vibetrace.app, 60, 'vibetrace') || 'vibetrace',
      backfillDays: clampInt(vibetrace.backfillDays, 1, 60, DEFAULT_ADAPTERS.vibetrace.backfillDays),
      minTotalSeconds: clampInt(vibetrace.minTotalSeconds, 0, 3600, DEFAULT_ADAPTERS.vibetrace.minTotalSeconds),
    },
  };
}

export function normalizePricing(value, current = { inputPerMillion: 0, outputPerMillion: 0 }) {
  const source = isPlainObject(value) ? value : {};
  return {
    inputPerMillion: clampNumber(source.inputPerMillion ?? current.inputPerMillion, 0, 100000, 0),
    outputPerMillion: clampNumber(source.outputPerMillion ?? current.outputPerMillion, 0, 100000, 0),
  };
}

export function normalizeCors(value, current = DEFAULT_CORS) {
  const source = isPlainObject(value) ? value : {};
  return {
    allowLocalhost: source.allowLocalhost !== false,
    origins: Array.isArray(source.origins)
      ? source.origins.filter((origin) => typeof origin === 'string' && /^https?:\/\//.test(origin.trim())).map((origin) => origin.trim().slice(0, 200)).slice(0, 50)
      : current.origins,
  };
}

export function normalizeWebhooks(value, current = DEFAULT_WEBHOOKS, { strict = false } = {}) {
  if (!Array.isArray(value)) return structuredClone(Array.isArray(current) ? current : []);
  const currentById = new Map((Array.isArray(current) ? current : []).map((item) => [item.id, item]));
  const seen = new Set();
  const result = [];
  for (let index = 0; index < Math.min(12, value.length); index += 1) {
    const item = value[index];
    if (!isPlainObject(item)) continue;
    const rawId = cleanString(item.id, 60, '') || `hook_${index + 1}`;
    const id = /^[A-Za-z0-9_.-]{1,60}$/.test(rawId) ? rawId : `hook_${index + 1}`;
    if (seen.has(id)) continue;
    seen.add(id);

    const rawUrl = cleanString(item.url, 500, '');
    let validUrl = '';
    try {
      const parsed = new URL(rawUrl);
      if (['http:', 'https:'].includes(parsed.protocol) && !parsed.username && !parsed.password) {
        validUrl = rawUrl;
      }
    } catch {
      /* invalid */
    }
    if (!validUrl) {
      if (strict) throw new Error(`Webhook ${id} 的地址必须是合法的 http:// 或 https:// 地址。`);
      continue;
    }

    const events = Array.isArray(item.events)
      ? [...new Set(item.events.filter((ev) => WEBHOOK_EVENTS.includes(ev)))]
      : ['candidate.accepted'];
    const intents = Array.isArray(item.intents)
      ? [...new Set(item.intents.filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim().slice(0, 60)))].slice(0, 30)
      : [];
    const prev = currentById.get(id);
    const incomingSecret = typeof item.secret === 'string' ? item.secret.trim().slice(0, 200) : '';
    const secret = incomingSecret || (prev?.secret ?? '');

    result.push({
      id,
      name: cleanString(item.name, 60, id) || id,
      enabled: item.enabled === true,
      url: validUrl,
      events: events.length ? events : ['candidate.accepted'],
      intents,
      minConfidence: clampNumber(item.minConfidence, 0, 1, 0.6),
      secret,
      timeoutMs: clampInt(item.timeoutMs, 1000, 30000, 5000),
    });
  }
  return result;
}

export function normalizeConfig(raw, base = defaultConfig(), root = process.cwd()) {
  const source = isPlainObject(raw) ? raw : {};
  const merged = { ...base, ...source };
  const config = {
    version: 1,
    port: clampInt(merged.port, 1, 65535, base.port),
    host: cleanString(merged.host, 200, base.host) || base.host,
    dataDir: cleanString(merged.dataDir, 1000, base.dataDir) || base.dataDir,
    retentionDays: clampInt(merged.retentionDays, 1, 3650, base.retentionDays),
    ingestToken: cleanString(merged.ingestToken, 200, base.ingestToken) || base.ingestToken,
    adminToken: cleanString(merged.adminToken, 200, base.adminToken) || base.adminToken,
    privacy: normalizePrivacy(source.privacy, base.privacy),
    model: normalizeModel(source.model, base.model),
    rules: normalizeRules(source.rules, base.rules),
    pricing: normalizePricing(source.pricing, base.pricing),
    taxonomy: normalizeTaxonomy(source.taxonomy, base.taxonomy),
    adapters: normalizeAdapters(source.adapters, base.adapters),
    cors: normalizeCors(source.cors, base.cors),
    webhooks: normalizeWebhooks(source.webhooks, base.webhooks),
  };
  if (!path.isAbsolute(config.dataDir)) config.dataDir = path.resolve(root, config.dataDir);
  else config.dataDir = path.normalize(config.dataDir);
  return config;
}

export function loadConfig({ root = process.cwd(), configPath, env = process.env } = {}) {
  const file = configPath || env.IL_CONFIG || path.join(root, 'config.json');
  const created = !fs.existsSync(file);
  let raw = {};
  if (!created) {
    const text = fs.readFileSync(file, 'utf8');
    try {
      raw = JSON.parse(text);
    } catch (error) {
      throw new Error(`配置文件不是合法 JSON：${file}（${error.message}）`);
    }
  }
  const config = normalizeConfig(raw, defaultConfig(), root);
  // 首次生成时先按默认值落盘，环境变量只影响本次运行，不写进配置文件。
  if (created) saveConfig(config, file);
  const envModel = {};
  if (env.IL_MODEL_BASE_URL) envModel.baseUrl = env.IL_MODEL_BASE_URL;
  if (env.IL_MODEL_NAME) envModel.model = env.IL_MODEL_NAME;
  if (env.IL_MODEL_KEY) envModel.apiKey = env.IL_MODEL_KEY;
  if (env.IL_MODEL_ENABLED === '0') envModel.enabled = false;
  if (Object.keys(envModel).length) config.model = normalizeModel(envModel, config.model);
  if (env.IL_PORT) config.port = clampInt(env.IL_PORT, 1, 65535, config.port);
  if (env.IL_HOST) config.host = cleanString(env.IL_HOST, 200, config.host) || config.host;
  if (env.IL_DATA_DIR) config.dataDir = path.resolve(root, env.IL_DATA_DIR);
  return { config, configPath: file, created };
}

export function saveConfig(config, file) {
  const directory = path.dirname(file);
  fs.mkdirSync(directory, { recursive: true });
  const temp = `${file}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  const text = JSON.stringify(config, null, 2);
  fs.writeFileSync(temp, text, { encoding: 'utf8', mode: 0o600 });
  if (process.platform === 'win32') {
    fs.renameSync(temp, file);
  } else {
    fs.chmodSync(temp, 0o600);
    fs.renameSync(temp, file);
  }
}

/** 面板用的配置视图：不泄露 token 与完整 Key。 */
export function publicConfig(config, runtime = {}) {
  const key = config.model.apiKey;
  return {
    version: config.version,
    port: config.port,
    host: config.host,
    dataDir: config.dataDir,
    retentionDays: config.retentionDays,
    tokens: { ingestConfigured: Boolean(config.ingestToken), adminConfigured: Boolean(config.adminToken) },
    privacy: config.privacy,
    model: {
      ...config.model,
      apiKey: key ? `${key.slice(0, 3)}${'•'.repeat(Math.max(4, Math.min(12, key.length - 6)))}${key.slice(-3)}` : '',
      hasApiKey: Boolean(key),
    },
    rules: config.rules,
    pricing: config.pricing,
    taxonomy: config.taxonomy,
    adapters: config.adapters,
    cors: config.cors,
    webhooks: (config.webhooks || []).map((hook) => ({
      ...hook,
      secret: hook.secret ? `${hook.secret.slice(0, 2)}${'•'.repeat(6)}${hook.secret.slice(-2)}` : '',
      hasSecret: Boolean(hook.secret),
    })),
    runtime,
  };
}

const PATCHABLE = new Set(['model', 'rules', 'privacy', 'taxonomy', 'pricing', 'retentionDays', 'adapters', 'cors', 'webhooks']);

export function applyPatches(config, patch) {
  if (!isPlainObject(patch)) throw new Error('配置更新需要是一个对象。');
  for (const key of Object.keys(patch)) {
    if (!PATCHABLE.has(key)) throw new Error(`不支持修改配置项：${key}`);
  }
  const next = structuredClone(config);
  if ('model' in patch) {
    const incoming = isPlainObject(patch.model) ? { ...patch.model } : {};
    // 空字符串表示沿用已保存的 Key，避免面板把打码值写回去。
    if (incoming.apiKey === '' || incoming.apiKey === undefined) delete incoming.apiKey;
    next.model = normalizeModel(incoming, config.model);
  }
  if ('rules' in patch) next.rules = normalizeRules(patch.rules, config.rules);
  if ('privacy' in patch) next.privacy = normalizePrivacy(patch.privacy, config.privacy);
  if ('taxonomy' in patch) next.taxonomy = normalizeTaxonomy(patch.taxonomy, config.taxonomy);
  if ('pricing' in patch) next.pricing = normalizePricing(patch.pricing, config.pricing);
  if ('retentionDays' in patch) next.retentionDays = clampInt(patch.retentionDays, 1, 3650, config.retentionDays);
  if ('adapters' in patch) next.adapters = normalizeAdapters(patch.adapters, config.adapters);
  if ('cors' in patch) next.cors = normalizeCors(patch.cors, config.cors);
  if ('webhooks' in patch) next.webhooks = normalizeWebhooks(patch.webhooks, config.webhooks, { strict: true });
  return next;
}
