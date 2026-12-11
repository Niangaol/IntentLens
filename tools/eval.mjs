#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defaultConfig } from '../src/config.mjs';
import { loadDefaultScenarios, runEvaluation } from '../src/eval.mjs';

const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const useReal = process.argv.includes('--real');
const asJson = process.argv.includes('--json');

let config = defaultConfig();
const configFile = path.join(root, 'config.json');
if (useReal && fs.existsSync(configFile)) {
  const loaded = JSON.parse(fs.readFileSync(configFile, 'utf8'));
  config = { ...config, ...loaded, model: { ...config.model, ...(loaded.model ?? {}) } };
}

const scenarios = loadDefaultScenarios();
const report = await runEvaluation({
  scenarios,
  config,
  mode: useReal ? 'real' : 'mock',
});

if (asJson) {
  console.log(JSON.stringify(report, null, 2));
  process.exit(0);
}

const pct = (v) => `${Math.round(v * 100)}%`;
console.log(`\n意图镜 IntentLens · 12 场景评测 (${report.mode} · ${report.model})\n`);
for (const row of report.scenarios) {
  const status = row.passed ? 'PASS' : 'FAIL';
  const expected = row.negative ? '(空/负样本)' : row.expectedIntents.join(',');
  const got = row.predicted.length
    ? row.predicted.map((p) => `${p.intent}(${Math.round(p.confidence * 100)}%)`).join(', ')
    : '(空)';
  console.log(`  [${status}] ${row.name.padEnd(16, ' ')} 期望: ${expected.padEnd(22, ' ')} 识别: ${got}  (${row.latencyMs}ms)`);
}

const s = report.summary;
console.log('\n汇总指标：');
console.log(`  通过场景: ${s.passedScenarios}/${s.totalScenarios}`);
console.log(`  Top-1 准确率: ${pct(s.top1Accuracy)}   Recall@3: ${pct(s.recall3)}   负样本误报率: ${pct(s.negativeFpRate)}`);
console.log(`  合法 JSON 率: ${pct(s.validJsonRate)}   合法证据率: ${pct(s.evidenceRate)}   平均耗时: ${s.avgLatencyMs}ms   Token: ${s.totalTokens}\n`);
