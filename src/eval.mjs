import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { normalizeEvent } from './events.mjs';
import { createRedactor } from './redact.mjs';
import { buildPrompt, extractJson, validateCandidates } from './prompt.mjs';
import { createModelClient } from './model.mjs';
import { createMockModelServer } from '../tools/mock-model.mjs';

const SCENARIO_FILE = fileURLToPath(new URL('../fixtures/scenarios/default.json', import.meta.url));

export function loadDefaultScenarios(file = SCENARIO_FILE) {
  return JSON.parse(fs.readFileSync(path.resolve(file), 'utf8'));
}

export async function evaluateScenario(scenario, {
  config,
  fetchImpl = globalThis.fetch,
  createModel = createModelClient,
  timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone,
  now = Date.now(),
} = {}) {
  const normalized = [];
  for (const raw of scenario.events || []) {
    const occurredAt = raw.occurredAt ?? (now + Number(raw.offsetMin ?? 0) * 60 * 1000);
    const res = normalizeEvent({ ...raw, occurredAt }, { now, defaultApp: raw.app || 'eval' });
    if (res.ok) normalized.push(res.event);
  }
  normalized.sort((a, b) => a.occurredAt - b.occurredAt);

  const redactor = createRedactor(config.privacy);
  const promptEvents = normalized.map((ev) => redactor.redactEvent(ev));
  const win = {
    fromAt: normalized[0]?.occurredAt ?? now - 10 * 60 * 1000,
    toAt: normalized[normalized.length - 1]?.occurredAt ?? now,
    reason: 'eval',
  };
  const prompt = buildPrompt({
    window: win,
    events: promptEvents,
    taxonomy: config.taxonomy,
    timeZone,
    now,
    maxEvents: config.rules.maxEventsPerPrompt,
  });

  const model = createModel({ config: config.model, fetchImpl, logger: { warn() {}, info() {}, error() {} } });
  let result;
  try {
    result = await model.complete(prompt.messages);
  } catch (error) {
    return {
      id: scenario.id,
      name: scenario.name,
      category: scenario.category,
      negative: Boolean(scenario.negative),
      expectedIntents: scenario.expectedIntents || [],
      predicted: [],
      passed: false,
      top1Hit: false,
      recall3Hit: false,
      validJson: false,
      evidenceValid: false,
      latencyMs: 0,
      promptTokens: 0,
      completionTokens: 0,
      dropped: [],
      error: error.message,
    };
  }

  const parsed = extractJson(result.content);
  if (!parsed.ok) {
    return {
      id: scenario.id,
      name: scenario.name,
      category: scenario.category,
      negative: Boolean(scenario.negative),
      expectedIntents: scenario.expectedIntents || [],
      predicted: [],
      passed: false,
      top1Hit: false,
      recall3Hit: false,
      validJson: false,
      evidenceValid: false,
      latencyMs: result.latencyMs || 0,
      promptTokens: Number(result.usage?.prompt_tokens || 0),
      completionTokens: Number(result.usage?.completion_tokens || 0),
      dropped: [],
      error: parsed.error,
    };
  }

  const validated = validateCandidates(parsed.value, { taxonomy: config.taxonomy, events: normalized });
  const candidates = validated.candidates.filter((item) => item.intent !== 'idle');
  const expected = scenario.expectedIntents || [];
  const negative = Boolean(scenario.negative);

  const top1Hit = negative ? candidates.length === 0 : expected.includes(candidates[0]?.intent);
  const recall3Hit = negative ? candidates.length === 0 : candidates.some((c) => expected.includes(c.intent));
  const passed = recall3Hit;
  const evidenceValid = candidates.length === 0 || candidates.every((c) => c.evidence.length > 0);

  return {
    id: scenario.id,
    name: scenario.name,
    category: scenario.category,
    negative,
    expectedIntents: expected,
    predicted: candidates.map((c) => ({
      intent: c.intent,
      label: c.label,
      confidence: c.rawConfidence,
      rationale: c.rationale,
      evidenceCount: c.evidence.length,
    })),
    passed,
    top1Hit,
    recall3Hit,
    validJson: true,
    evidenceValid,
    latencyMs: result.latencyMs || 0,
    promptTokens: Number(result.usage?.prompt_tokens || 0),
    completionTokens: Number(result.usage?.completion_tokens || 0),
    dropped: validated.dropped,
    error: null,
  };
}

export async function runEvaluation({
  scenarios = loadDefaultScenarios(),
  config,
  mode = 'mock',
  store = null,
  fetchImpl = globalThis.fetch,
  createModel = createModelClient,
  timeZone,
} = {}) {
  const effectiveConfig = structuredClone(config);
  let mockServer = null;

  if (mode === 'mock') {
    mockServer = createMockModelServer({ logger: { info() {}, warn() {}, error() {} }, name: 'mock-intent' });
    await new Promise((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
    effectiveConfig.model = {
      ...effectiveConfig.model,
      enabled: true,
      baseUrl: `http://127.0.0.1:${mockServer.address().port}/v1`,
      model: 'mock-intent',
      apiKey: '',
      timeoutMs: 10000,
    };
  } else if (!effectiveConfig.model?.enabled || !effectiveConfig.model?.baseUrl || !effectiveConfig.model?.model) {
    throw new Error('真实模型尚未启用或未配置地址/模型名，无法运行 real 模式评测。');
  }

  const results = [];
  try {
    for (const scenario of scenarios) {
      results.push(await evaluateScenario(scenario, {
        config: effectiveConfig,
        fetchImpl,
        createModel,
        timeZone,
      }));
    }
  } finally {
    if (mockServer) {
      await new Promise((resolve) => mockServer.close(resolve));
    }
  }

  const totalScenarios = results.length;
  const passedScenarios = results.filter((r) => r.passed).length;
  const positives = results.filter((r) => !r.negative);
  const negatives = results.filter((r) => r.negative);

  const top1Accuracy = positives.length
    ? Math.round((positives.filter((r) => r.top1Hit).length / positives.length) * 1000) / 1000
    : 1;
  const recall3 = positives.length
    ? Math.round((positives.filter((r) => r.recall3Hit).length / positives.length) * 1000) / 1000
    : 1;
  const negativeFpRate = negatives.length
    ? Math.round((negatives.filter((r) => !r.passed).length / negatives.length) * 1000) / 1000
    : 0;
  const validJsonRate = totalScenarios
    ? Math.round((results.filter((r) => r.validJson).length / totalScenarios) * 1000) / 1000
    : 1;
  const evidenceRate = totalScenarios
    ? Math.round((results.filter((r) => r.evidenceValid).length / totalScenarios) * 1000) / 1000
    : 1;

  const latencies = results.map((r) => r.latencyMs).sort((a, b) => a - b);
  const avgLatencyMs = latencies.length
    ? Math.round(latencies.reduce((s, x) => s + x, 0) / latencies.length)
    : 0;
  const p95LatencyMs = latencies.length
    ? latencies[Math.min(latencies.length - 1, Math.floor(latencies.length * 0.95))]
    : 0;
  const totalTokens = results.reduce((s, r) => s + r.promptTokens + r.completionTokens, 0);

  const stamp = Date.now();
  const report = {
    id: `eval_${stamp.toString(36)}_${crypto.randomBytes(3).toString('hex')}`,
    mode,
    model: effectiveConfig.model.model,
    createdAt: stamp,
    summary: {
      totalScenarios,
      passedScenarios,
      positiveCount: positives.length,
      negativeCount: negatives.length,
      top1Accuracy,
      recall3,
      negativeFpRate,
      validJsonRate,
      evidenceRate,
      avgLatencyMs,
      p95LatencyMs,
      totalTokens,
    },
    scenarios: results,
  };

  if (store?.saveEvalRun) {
    store.saveEvalRun({
      id: report.id,
      mode: report.mode,
      model: report.model,
      totalScenarios,
      passedScenarios,
      top1Accuracy,
      recall3,
      negativeFpRate,
      evidenceRate,
      avgLatencyMs,
      totalTokens,
      report,
      createdAt: stamp,
    });
  }

  return report;
}
