import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase, createStore } from '../src/db.mjs';
import { defaultConfig } from '../src/config.mjs';
import { loadDefaultScenarios, runEvaluation } from '../src/eval.mjs';

test('eval：12 套标准场景在 mock 模式下全通且负样本 0 误报，结果落库', async () => {
  const scenarios = loadDefaultScenarios();
  assert.equal(scenarios.length, 12);
  assert.ok(scenarios.some((s) => s.negative === true));

  const db = openDatabase(':memory:');
  const store = createStore(db);
  const report = await runEvaluation({
    scenarios,
    config: defaultConfig(),
    mode: 'mock',
    store,
  });

  assert.equal(report.summary.totalScenarios, 12);
  assert.equal(report.summary.passedScenarios, 12);
  assert.equal(report.summary.top1Accuracy, 1);
  assert.equal(report.summary.negativeFpRate, 0);
  assert.equal(report.summary.validJsonRate, 1);
  assert.equal(store.listEvalRuns().length, 1);
  db.close();
});
