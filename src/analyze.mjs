import crypto from 'node:crypto';
import { buildPrompt, extractJson, localDateKey, validateCandidates } from './prompt.mjs';
import { createRedactor } from './redact.mjs';
import { sampleForPrompt } from './events.mjs';
import { createModelClient } from './model.mjs';
import { makeWindowId } from './rules.mjs';

const SIX_HOURS = 6 * 3600 * 1000;
const DAY_MS = 24 * 3600 * 1000;

function makeId(prefix, now) {
  return `${prefix}_${now.toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
}

export function computeFeedbackFactor(intentStats) {
  if (!intentStats) return 1;
  const useful = Number(intentStats.useful || 0);
  const notUseful = Number(intentStats.notUseful || 0);
  if (useful + notUseful < 2) return 1;
  const rate = (useful + 1) / (useful + notUseful + 2);
  const factor = 1 + (rate - 0.5) * 0.4;
  return Math.max(0.75, Math.min(1.15, Math.round(factor * 1000) / 1000));
}

export function adjustConfidence({ raw, evidenceCount, total, lastAt, now, feedbackFactor = 1 }) {
  const evidenceFactor = 0.9 + 0.1 * Math.min(1, evidenceCount / Math.max(1, total));
  const ageMinutes = Math.max(0, (now - lastAt) / 60000);
  const recencyFactor = ageMinutes <= 5 ? 1 : ageMinutes <= 30 ? 0.95 : 0.9;
  const value = raw * evidenceFactor * recencyFactor * feedbackFactor;
  return Math.max(0, Math.min(1, Math.round(value * 1000) / 1000));
}

export function fingerprintFor(intent, lastAt, evidenceEvents, timeZone) {
  const dateKey = localDateKey(lastAt, timeZone);
  const targets = [...new Set(evidenceEvents.map((event) => `${event.domain ?? ''}:${event.target || event.kind}`))]
    .sort()
    .join('|');
  return crypto.createHash('sha1').update(`${intent}|${dateKey}|${targets}`).digest('hex').slice(0, 16);
}

export function createAnalyzer({
  store, getConfig, logger = console, now = Date.now, timeZone,
  fetchImpl = globalThis.fetch, createModel = createModelClient, bus = null,
}) {
  const zone = timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const inFlight = new Set();

  async function analyzeWindow(windowId) {
    if (inFlight.has(windowId)) return { status: 'skipped', reason: 'in_flight' };
    inFlight.add(windowId);
    try {
      const config = getConfig();
      const window = store.getWindow(windowId);
      if (!window) {
        const error = new Error('窗口不存在。');
        error.code = 'window_not_found';
        throw error;
      }
      const stamp = now();
      // 基线/告警只用于排查，不喂模型：它们带的是聚合数字，容易被误读成用户行为。
      const events = store.eventsBetween(window.fromAt, window.toAt, window.app ?? null)
        .filter((event) => event.kind !== 'engine.baseline' && event.kind !== 'engine.warning');
      const analysisId = makeId('ana', stamp);
      if (!events.length) {
        store.saveAnalysis({
          id: analysisId, windowId, model: config.model.model, status: 'empty',
          latencyMs: 0, promptChars: 0, candidatesCount: 0, raw: '', error: '窗口里没有事件。', createdAt: stamp,
        });
        return { analysisId, status: 'empty', candidates: [], merged: [], dropped: [] };
      }
      if (!config.model.enabled) {
        store.saveAnalysis({
          id: analysisId, windowId, model: config.model.model, status: 'disabled',
          latencyMs: 0, promptChars: 0, candidatesCount: 0, raw: '', error: '意图模型未启用。', createdAt: stamp,
        });
        return { analysisId, status: 'disabled', error: '意图模型未启用。', candidates: [], merged: [], dropped: [] };
      }

      const redactor = createRedactor(config.privacy);
      const sampled = sampleForPrompt(events, config.rules.maxEventsPerPrompt);
      const promptEvents = sampled.map((event) => redactor.redactEvent(event));
      const feedbackStats = store.feedbackStats?.() ?? null;
      const feedbackHints = store.recentFeedback?.(6) ?? [];
      const prompt = buildPrompt({
        window: { ...window, reason: window.trigger },
        events: promptEvents,
        taxonomy: config.taxonomy,
        timeZone: zone,
        now: stamp,
        maxEvents: config.rules.maxEventsPerPrompt,
        feedbackHints,
      });

      const model = createModel({ config: config.model, fetchImpl, logger });
      let result;
      try {
        result = await model.complete(prompt.messages);
      } catch (error) {
        store.saveAnalysis({
          id: analysisId, windowId, model: config.model.model, status: 'error',
          latencyMs: 0, promptChars: prompt.promptChars, candidatesCount: 0, raw: '',
          error: `${error.code ?? 'error'}: ${error.message}`, createdAt: stamp,
        });
        bus?.emit('analysis:done', { analysisId, windowId, status: 'error', error: error.message });
        error.analysisId = analysisId;
        throw error;
      }

      const promptTokens = Number(result.usage?.prompt_tokens || 0);
      const completionTokens = Number(result.usage?.completion_tokens || 0);

      const parsed = extractJson(result.content);
      if (!parsed.ok) {
        store.saveAnalysis({
          id: analysisId, windowId, model: config.model.model, status: 'invalid_json',
          latencyMs: result.latencyMs, promptChars: prompt.promptChars, promptTokens, completionTokens, candidatesCount: 0,
          raw: String(result.content).slice(0, 8000), error: parsed.error, createdAt: stamp,
        });
        bus?.emit('analysis:done', { analysisId, windowId, status: 'invalid_json', error: parsed.error });
        return { analysisId, status: 'invalid_json', error: parsed.error, candidates: [], merged: [], dropped: [] };
      }

      const validated = validateCandidates(parsed.value, { taxonomy: config.taxonomy, events: sampled });
      // idle 只表示“没有明确意图”，作为候选没有行动价值，一律丢弃。
      const idles = validated.candidates.filter((item) => item.intent === 'idle');
      if (idles.length) {
        for (const item of idles) {
          validated.dropped.push({ reason: 'idle 只表示没有明确意图，不作为候选', intent: item.intent });
        }
        validated.candidates = validated.candidates.filter((item) => item.intent !== 'idle');
      }
      const eventById = new Map(sampled.map((event) => [event.id, event]));
      const lastAt = sampled[sampled.length - 1].occurredAt;
      const created = [];
      const merged = [];

      for (const item of validated.candidates) {
        const feedbackFactor = computeFeedbackFactor(feedbackStats?.byIntent?.[item.intent]);
        const confidence = adjustConfidence({
          raw: item.rawConfidence,
          evidenceCount: item.evidence.length,
          total: sampled.length,
          lastAt,
          now: stamp,
          feedbackFactor,
        });
        const evidenceEvents = item.evidence.map((id) => eventById.get(id)).filter(Boolean);
        const fingerprint = fingerprintFor(item.intent, lastAt, evidenceEvents, zone);
        let existing = store.findRecentCandidate(fingerprint, stamp - SIX_HOURS);
        if (!existing) {
          // 同一段操作被两次分析各自命中时，指纹可能因证据子集不同而不同；
          // 用「同意图 + 2 小时内 + 证据重叠过半」兜住这种重复。
          const recent = store.findRecentCandidatesByIntent(item.intent, stamp - 2 * 3600 * 1000);
          existing = recent.find((candidate) => {
            // 10 分钟内同一个意图只留一张卡：自动分析和手动批注很容易前后脚各跑一次。
            if (stamp - candidate.createdAt <= 10 * 60 * 1000) return true;
            const overlap = (candidate.evidence ?? []).filter((id) => item.evidence.includes(id)).length;
            const baseline = Math.min((candidate.evidence ?? []).length, item.evidence.length);
            return baseline > 0 && overlap / baseline >= 0.5;
          }) ?? null;
        }
        if (existing) {
          const evidence = [...new Set([...(existing.evidence ?? []), ...item.evidence])].slice(0, 8);
          const updated = store.updateCandidate(existing.id, {
            confidence: Math.min(0.95, Math.max(existing.confidence, confidence) + 0.03),
            raw_confidence: Math.max(existing.rawConfidence, item.rawConfidence),
            evidence,
            rationale: item.rationale || existing.rationale,
            suggested_action: item.suggestedAction,
            updated_at: stamp,
          });
          merged.push(updated);
          continue;
        }
        const candidate = {
          id: makeId('cand', stamp),
          analysisId,
          windowId,
          intent: item.intent,
          label: item.label,
          rawConfidence: item.rawConfidence,
          confidence,
          rationale: item.rationale,
          evidence: item.evidence,
          suggestedAction: item.suggestedAction,
          fingerprint,
          status: 'new',
          feedback: null,
          createdAt: stamp,
          updatedAt: stamp,
          expiresAt: stamp + 14 * DAY_MS,
        };
        store.insertCandidate(candidate);
        created.push(candidate);
      }

      store.saveAnalysis({
        id: analysisId, windowId, model: config.model.model, status: 'ok',
        latencyMs: result.latencyMs, promptChars: prompt.promptChars,
        promptTokens, completionTokens,
        candidatesCount: created.length + merged.length,
        dropped: validated.dropped,
        raw: String(result.content).slice(0, 8000), error: null, createdAt: stamp,
      });

      bus?.emit('analysis:done', {
        analysisId, windowId, status: 'ok',
        created: created.length, merged: merged.length, latencyMs: result.latencyMs,
      });
      if (created.length || merged.length) {
        bus?.emit('candidate:updated', { windowId, count: created.length + merged.length });
      }

      logger.info?.(`窗口 ${windowId} 识别完成：新增 ${created.length} 条候选，合并 ${merged.length} 条。`);
      return {
        analysisId,
        status: 'ok',
        candidates: created,
        merged,
        dropped: validated.dropped,
        latencyMs: result.latencyMs,
        usage: result.usage ?? null,
        promptTokens,
        completionTokens,
        sampledCount: sampled.length,
        windowEventCount: events.length,
      };
    } finally {
      inFlight.delete(windowId);
    }
  }

  async function analyzeRange({ from, to, app = null }) {
    const stamp = now();
    const fromAt = Number(from);
    const toAt = Number(to ?? stamp);
    if (!Number.isFinite(fromAt) || !Number.isFinite(toAt) || toAt <= fromAt) {
      const error = new Error('时间范围不正确：from 需要早于 to。');
      error.code = 'invalid_range';
      throw error;
    }
    if (toAt - fromAt > DAY_MS) {
      const error = new Error('手动分析一次最多覆盖 24 小时。');
      error.code = 'range_too_wide';
      throw error;
    }
    const events = store.eventsBetween(fromAt, toAt, app);
    if (!events.length) {
      const error = new Error('这个时间段没有事件。');
      error.code = 'empty_range';
      throw error;
    }
    const window = {
      id: makeWindowId(stamp),
      app: app ?? events[0].app,
      fromAt,
      toAt,
      eventCount: events.length,
      trigger: 'manual',
      status: 'pending',
      createdAt: stamp,
    };
    store.insertWindow(window);
    try {
      const result = await analyzeWindow(window.id);
      store.updateWindowStatus(window.id, 'analyzed');
      return { ...result, window };
    } catch (error) {
      store.updateWindowStatus(window.id, 'failed');
      throw error;
    }
  }

  return { analyzeWindow, analyzeRange, inFlightCount: () => inFlight.size };
}
