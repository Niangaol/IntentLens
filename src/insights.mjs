import { domainLabel, kindLabel } from './lib/meta.mjs';
import { localClock, localDateKey } from './lib/time.mjs';
import { isInformative } from './rules.mjs';
import { computeFeedbackFactor } from './analyze.mjs';
import { createRedactor } from './redact.mjs';

const DAY_MS = 24 * 3600 * 1000;

/**
 * 基于已采集事件、候选意图与用户反馈，计算可解释的行为洞察报告。
 */
export function computeInsights(store, {
  days = 7,
  now = Date.now(),
  timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone,
} = {}) {
  const safeDays = Math.min(30, Math.max(1, Math.trunc(Number(days) || 7)));
  const since = now - safeDays * DAY_MS;

  const events = store.listEvents({ since, until: now, limit: 1000, order: 'asc' });
  const candidates = store.listCandidates({ status: 'all', since, limit: 500 });
  const feedbackStats = store.feedbackStats?.() ?? { byIntent: {}, precisionRate: null };

  // 1. 24 小时节律
  const hourlyRhythm = Array.from({ length: 24 }, (_, hour) => ({ hour, events: 0, informative: 0 }));
  for (const event of events) {
    const { hour } = localClock(event.occurredAt, timeZone);
    hourlyRhythm[hour].events += 1;
    if (isInformative(event)) hourlyRhythm[hour].informative += 1;
  }

  // 2. 每日趋势（按当地日期升序）
  const dayKeys = [];
  const dayMap = new Map();
  for (let offset = safeDays - 1; offset >= 0; offset -= 1) {
    const key = localDateKey(now - offset * DAY_MS, timeZone);
    dayKeys.push(key);
    dayMap.set(key, { date: key, events: 0, candidates: 0 });
  }
  for (const event of events) {
    const key = localDateKey(event.occurredAt, timeZone);
    const entry = dayMap.get(key);
    if (entry) entry.events += 1;
  }
  for (const cand of candidates) {
    const key = localDateKey(cand.createdAt, timeZone);
    const entry = dayMap.get(key);
    if (entry) entry.candidates += 1;
  }
  const dailyTrend = dayKeys.map((key) => dayMap.get(key));

  // 3. 领域分布
  const domainCounts = new Map();
  for (const event of events) {
    const domain = event.domain || 'app';
    domainCounts.set(domain, (domainCounts.get(domain) ?? 0) + 1);
  }
  const totalEvents = events.length;
  const domainShare = [...domainCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 10)
    .map(([domain, count]) => ({
      domain,
      label: domainLabel(domain),
      count,
      share: totalEvents ? Math.round((count / totalEvents) * 1000) / 1000 : 0,
    }));

  // 4. 意图表现与反馈校准矩阵
  const intentMap = new Map();
  for (const cand of candidates) {
    const entry = intentMap.get(cand.intent) ?? {
      intent: cand.intent,
      label: cand.label || cand.intent,
      count: 0,
      confSum: 0,
    };
    entry.count += 1;
    entry.confSum += Number(cand.confidence || 0);
    intentMap.set(cand.intent, entry);
  }
  for (const [intent, fb] of Object.entries(feedbackStats.byIntent || {})) {
    if (!intentMap.has(intent)) {
      intentMap.set(intent, { intent, label: intent, count: fb.total, confSum: 0 });
    }
  }
  const intentMatrix = [...intentMap.values()]
    .map((entry) => {
      const fb = feedbackStats.byIntent?.[entry.intent] ?? { useful: 0, notUseful: 0, dismissed: 0, precisionRate: null };
      return {
        intent: entry.intent,
        label: entry.label,
        count: entry.count,
        avgConfidence: entry.count && entry.confSum > 0 ? Math.round((entry.confSum / entry.count) * 1000) / 1000 : null,
        useful: fb.useful,
        notUseful: fb.notUseful,
        dismissed: fb.dismissed,
        precisionRate: fb.precisionRate,
        feedbackFactor: computeFeedbackFactor(fb),
      };
    })
    .sort((a, b) => b.count - a.count);

  // 5. 高频两步操作链路（15 分钟内，至少出现 2 次且至少一步为有效操作）
  const seqCounts = new Map();
  for (let i = 0; i < events.length - 1; i += 1) {
    const left = events[i];
    const right = events[i + 1];
    if (right.occurredAt - left.occurredAt > 15 * 60 * 1000) continue;
    if (left.kind === right.kind && left.domain === right.domain) continue;
    if (!isInformative(left) && !isInformative(right)) continue;
    const fromLabel = `${kindLabel(left.kind)}·${domainLabel(left.domain)}`;
    const toLabel = `${kindLabel(right.kind)}·${domainLabel(right.domain)}`;
    const key = `${fromLabel} → ${toLabel}`;
    seqCounts.set(key, (seqCounts.get(key) ?? 0) + 1);
  }
  const topSequences = [...seqCounts.entries()]
    .filter(([, count]) => count >= 2)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 8)
    .map(([sequence, count]) => ({ sequence, count }));

  const informativeEvents = events.filter(isInformative).length;
  const activeHoursCount = hourlyRhythm.filter((h) => h.events > 0).length;
  const peak = [...hourlyRhythm].sort((a, b) => b.events - a.events)[0];

  return {
    summary: {
      days: safeDays,
      totalEvents,
      informativeEvents,
      totalCandidates: candidates.length,
      activeHoursCount,
      peakHour: peak && peak.events > 0 ? peak.hour : null,
      overallPrecision: feedbackStats.precisionRate ?? null,
    },
    hourlyRhythm,
    dailyTrend,
    domainShare,
    intentMatrix,
    topSequences,
  };
}

/**
 * 导出脱敏后的事件与候选数据集，用于离线评测或分析。
 */
export function exportDataset(store, {
  days = 7,
  redact = true,
  privacy = {},
  now = Date.now(),
} = {}) {
  const safeDays = Math.min(30, Math.max(1, Math.trunc(Number(days) || 7)));
  const since = now - safeDays * DAY_MS;
  const rawEvents = store.listEvents({ since, until: now, limit: 1000, order: 'asc' });
  const candidates = store.listCandidates({ status: 'all', since, limit: 500 });
  const redactor = redact ? createRedactor(privacy) : null;
  const events = redactor ? rawEvents.map((ev) => redactor.redactEvent(ev)) : rawEvents;

  return {
    exportedAt: new Date(now).toISOString(),
    days: safeDays,
    redacted: Boolean(redact),
    counts: { events: events.length, candidates: candidates.length },
    events,
    candidates,
  };
}
