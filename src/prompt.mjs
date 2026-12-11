import { eventLine, domainLabel, kindLabel, sampleForPrompt } from './events.mjs';

export function formatClock(stamp, timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone) {
  return new Intl.DateTimeFormat('zh-CN', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false,
  }).format(new Date(stamp));
}

export function localDateKey(stamp, timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(new Date(stamp));
  const pick = (type) => parts.find((part) => part.type === type)?.value ?? '';
  return `${pick('year')}-${pick('month')}-${pick('day')}`;
}

export function buildFeatureSummary(events) {
  const byKind = new Map();
  const byDomain = new Map();
  const byTarget = new Map();
  for (const event of events) {
    byKind.set(event.kind, (byKind.get(event.kind) ?? 0) + 1);
    if (event.domain) byDomain.set(event.domain, (byDomain.get(event.domain) ?? 0) + 1);
    if (event.target) byTarget.set(event.target, (byTarget.get(event.target) ?? 0) + 1);
  }
  const top = (map, limit) => [...map.entries()]
    .sort((left, right) => right[1] - left[1])
    .slice(0, limit)
    .map(([key, count]) => ({ key, count }));
  const spanMinutes = events.length > 1
    ? Math.max(0, Math.round((events[events.length - 1].occurredAt - events[0].occurredAt) / 60000))
    : 0;
  return {
    total: events.length,
    spanMinutes,
    byKind: top(byKind, 8).map((item) => ({ kind: item.key, label: kindLabel(item.key), count: item.count })),
    byDomain: top(byDomain, 6).map((item) => ({ domain: item.key, label: domainLabel(item.key), count: item.count })),
    topTargets: top(byTarget, 8).map((item) => ({ target: item.key, count: item.count })),
  };
}

const OUTPUT_SHAPE = `{"candidates":[{"intent":"ledger.capture_plan","confidence":0.72,"rationale":"三分钟内两次打开账本并改了支出","evidence":["evt_xxx","evt_yyy"],"suggestedAction":{"type":"navigate","label":"去记账","target":"ledger"}}]}`;

export function buildPrompt({
  window, events, taxonomy, timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone, now = Date.now(), maxEvents = 60,
}) {
  const sampled = sampleForPrompt(events, maxEvents);
  const features = buildFeatureSummary(sampled);
  const taxonomyLines = taxonomy.map((item) => {
    const clues = Array.isArray(item.clues) && item.clues.length ? item.clues.join('、') : '无';
    return `- ${item.id} | ${item.label} | ${item.domain || '通用'} | ${item.description || '无'} | 线索：${clues}`;
  });

  const system = [
    '你是「意图镜」的意图识别模型。你的唯一任务：根据一小段真实操作记录，推断用户此刻最可能想做的事，并给出置信度。',
    '硬性规则：',
    '1. 只输出一个 JSON 对象，不要 Markdown 代码块、不要任何解释文字。',
    '2. intent 只能从下面的意图表里选；都不贴切就返回空数组。',
    '3. evidence 必须是输入里真实出现过的事件 id，不能编造；最多 6 条，按重要性排序。',
    '4. confidence 是「用户下一步确实要做这件事」的概率，0 到 1，两位小数；含糊时要低于 0.5。',
    '5. rationale 用一句简体中文，最多 40 字，必须写清依据，不要复述事件列表。',
    '6. suggestedAction.type 只能是 navigate / draft / none；label 最多 12 字；target 是页面或功能名。',
    '7. 最多 3 个候选，按 confidence 从高到低；同一 intent 不要重复。',
    '8. 只有零散浏览、没有可执行动作时，返回 {"candidates":[]}。',
    '',
    '意图表（id | 标签 | 领域 | 说明 | 线索）：',
    ...taxonomyLines,
    '',
    `输出格式（严格照着来）：${OUTPUT_SHAPE}`,
  ].join('\n');

  const eventText = sampled.map((event) => `- ${eventLine(event, { timeZone })}`).join('\n');
  const featureText = [
    `总计 ${features.total} 条，跨度 ${features.spanMinutes} 分钟。`,
    features.byKind.length ? `类型分布：${features.byKind.map((item) => `${item.label}×${item.count}`).join('、')}。` : '',
    features.byDomain.length ? `领域分布：${features.byDomain.map((item) => `${item.label}×${item.count}`).join('、')}。` : '',
    features.topTargets.length ? `高频对象：${features.topTargets.map((item) => `${item.target}×${item.count}`).join('、')}。` : '',
  ].filter(Boolean).join('\n');

  const user = [
    `当前时间：${formatClock(now, timeZone)}（${timeZone}）`,
    `分析窗口：${formatClock(window.fromAt, timeZone)} 至 ${formatClock(window.toAt, timeZone)}`,
    `触发原因：${window.reason ?? window.trigger ?? '手动分析'}`,
    '',
    featureText,
    '',
    `事件（${sampled.length}${events.length > sampled.length ? `/${events.length}` : ''} 条，每行以事件 id 开头）：`,
    eventText,
    '',
    '请只输出 JSON。',
  ].join('\n');

  return {
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: user },
    ],
    promptChars: system.length + user.length,
    sampledCount: sampled.length,
    features,
  };
}

function stripFences(text) {
  return text
    .replace(/^\uFEFF/, '')
    .trim()
    .replace(/^```(?:json|JSON)?\s*/g, '')
    .replace(/```\s*$/g, '')
    .trim();
}

export function extractJson(text) {
  if (typeof text !== 'string' || !text.trim()) return { ok: false, error: '模型没有返回内容。' };
  const cleaned = stripFences(text);
  const tryParse = (candidate) => {
    try {
      return { ok: true, value: JSON.parse(candidate) };
    } catch (error) {
      return { ok: false, error: error.message };
    }
  };
  const direct = tryParse(cleaned);
  if (direct.ok) return direct;
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start >= 0 && end > start) {
    const sliced = tryParse(cleaned.slice(start, end + 1));
    if (sliced.ok) return sliced;
    return { ok: false, error: `不是合法 JSON：${sliced.error}` };
  }
  return { ok: false, error: '返回内容里找不到 JSON 对象。' };
}

const ACTION_TYPES = ['navigate', 'draft', 'none'];

export function validateCandidates(payload, { taxonomy, events }) {
  const byId = new Map(taxonomy.map((item) => [item.id, item]));
  const eventIds = new Set(events.map((event) => event.id));
  const dropped = [];
  if (!payload || typeof payload !== 'object' || !Array.isArray(payload.candidates)) {
    return { candidates: [], dropped: [{ reason: '缺少 candidates 数组' }] };
  }
  const seen = new Set();
  const candidates = [];
  for (const item of payload.candidates.slice(0, 8)) {
    if (!item || typeof item !== 'object') {
      dropped.push({ reason: '候选不是对象' });
      continue;
    }
    const intent = typeof item.intent === 'string' ? item.intent.trim() : '';
    const meta = byId.get(intent);
    if (!meta) {
      dropped.push({ reason: `意图不在表内：${intent || '(空)'}`, intent });
      continue;
    }
    if (seen.has(intent)) {
      dropped.push({ reason: `重复意图：${intent}`, intent });
      continue;
    }
    seen.add(intent);
    const rawConfidence = typeof item.confidence === 'number' ? item.confidence : Number(item.confidence);
    if (!Number.isFinite(rawConfidence)) {
      dropped.push({ reason: `置信度不是数字：${intent}`, intent });
      continue;
    }
    const evidence = Array.isArray(item.evidence)
      ? [...new Set(item.evidence.filter((id) => typeof id === 'string' && eventIds.has(id)))].slice(0, 6)
      : [];
    if (!evidence.length) {
      dropped.push({ reason: `证据不在本窗口内：${intent}`, intent });
      continue;
    }
    const actionRaw = item.suggestedAction && typeof item.suggestedAction === 'object' ? item.suggestedAction : {};
    const actionType = ACTION_TYPES.includes(actionRaw.type) ? actionRaw.type : 'none';
    const suggestedAction = {
      type: actionType,
      label: typeof actionRaw.label === 'string' ? actionRaw.label.trim().slice(0, 40) : '',
      target: typeof actionRaw.target === 'string' ? actionRaw.target.trim().slice(0, 120) : '',
    };
    candidates.push({
      intent,
      label: meta.label,
      rawConfidence: Math.max(0, Math.min(1, rawConfidence)),
      rationale: typeof item.rationale === 'string' ? item.rationale.trim().slice(0, 120) : '',
      evidence,
      suggestedAction,
    });
  }
  candidates.sort((left, right) => right.rawConfidence - left.rawConfidence);
  return { candidates: candidates.slice(0, 3), dropped };
}
