import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { tempDir } from './helpers.mjs';
import {
  defaultConfig, loadConfig, saveConfig, applyPatches, normalizeConfig, normalizeTaxonomy,
  normalizeModel, publicConfig,
} from '../src/config.mjs';

test('默认配置带有随机 token 与预置意图表', () => {
  const config = defaultConfig();
  assert.ok(config.ingestToken.length >= 20);
  assert.ok(config.adminToken.length >= 20);
  assert.notEqual(config.ingestToken, config.adminToken);
  assert.ok(config.taxonomy.some((item) => item.id === 'ledger.capture_plan'));
  assert.equal(config.privacy.redactBeforeModel, true);
});

test('端口越界会被夹回可用范围，数据目录按项目根解析', () => {
  const config = normalizeConfig({ port: 70000, dataDir: 'data' }, defaultConfig(), 'D:/demo');
  assert.equal(config.port, 65535);
  assert.ok(path.isAbsolute(config.dataDir));
  assert.ok(config.dataDir.endsWith('data'));
});

test('首次加载会写配置文件，第二次加载复用同一批 token', () => {
  const dir = tempDir();
  const first = loadConfig({ root: dir, env: {} });
  assert.equal(first.created, true);
  assert.ok(fs.existsSync(first.configPath));
  const second = loadConfig({ root: dir, env: {} });
  assert.equal(second.created, false);
  assert.equal(second.config.ingestToken, first.config.ingestToken);
  assert.equal(second.config.adminToken, first.config.adminToken);
});

test('保存再读取不丢字段', () => {
  const dir = tempDir();
  const file = path.join(dir, 'custom.json');
  const config = defaultConfig();
  config.model.model = 'demo-model';
  config.rules.burstMinEvents = 9;
  saveConfig(config, file);
  const loaded = loadConfig({ root: dir, configPath: file, env: {} });
  assert.equal(loaded.config.model.model, 'demo-model');
  assert.equal(loaded.config.rules.burstMinEvents, 9);
  assert.equal(loaded.created, false);
});

test('不支持的配置项直接拒绝', () => {
  const config = defaultConfig();
  assert.throws(() => applyPatches(config, { port: 1 }), /不支持修改配置项/);
  assert.throws(() => applyPatches(config, { model: { baseUrl: 'ftp://x' } }), /http/);
});

test('空字符串 apiKey 表示沿用旧 Key', () => {
  const config = defaultConfig();
  config.model.apiKey = 'sk-existing';
  const next = applyPatches(config, { model: { apiKey: '', model: 'new-model' } });
  assert.equal(next.model.apiKey, 'sk-existing');
  assert.equal(next.model.model, 'new-model');
});

test('模型参数会被夹到安全范围', () => {
  const model = normalizeModel({ temperature: 9, maxTokens: 1, timeoutMs: 10, jsonMode: 'weird' }, normalizeModel({}));
  assert.equal(model.temperature, 2);
  assert.equal(model.maxTokens, 64);
  assert.equal(model.timeoutMs, 1000);
  assert.equal(model.jsonMode, 'auto');
});

test('意图表丢弃非法 id 与重复 id', () => {
  const list = normalizeTaxonomy([
    { id: 'ok.intent', label: '好意图' },
    { id: 'Bad Id', label: '坏 id' },
    { id: 'ok.intent', label: '重复' },
    { id: 'second.intent', label: '第二个', clues: ['a', 'b'] },
  ]);
  assert.deepEqual(list.map((item) => item.id), ['ok.intent', 'second.intent']);
});

test('对外配置隐藏 token 与完整 Key', () => {
  const config = defaultConfig();
  config.model.apiKey = 'sk-1234567890abcdef';
  const view = publicConfig(config);
  assert.equal(view.tokens.ingestConfigured, true);
  assert.ok(!JSON.stringify(view).includes(config.adminToken));
  assert.ok(view.model.hasApiKey);
  assert.ok(view.model.apiKey.includes('•'));
  assert.ok(!view.model.apiKey.includes('1234567890'));
});

test('默认适配器关闭且不带本机路径，可按需启用并保留状态', () => {
  const config = defaultConfig();
  assert.equal(config.adapters.shunshouFiles.enabled, false);
  assert.equal(config.adapters.shunshouFiles.dir, '');
  assert.equal(config.adapters.vibetrace.enabled, false);
  assert.equal(config.adapters.vibetrace.dir, '');

  const enabled = applyPatches(config, {
    adapters: {
      shunshouFiles: { enabled: true, dir: '/tmp/shunshou' },
      vibetrace: { enabled: true, dir: '/tmp/vibetrace' },
    },
  });
  assert.equal(enabled.adapters.shunshouFiles.enabled, true);
  assert.equal(enabled.adapters.shunshouFiles.dir, '/tmp/shunshou');
  assert.equal(enabled.adapters.vibetrace.enabled, true);
  assert.equal(enabled.adapters.vibetrace.dir, '/tmp/vibetrace');

  const partial = applyPatches(enabled, {
    adapters: { shunshouFiles: { pollMs: 20000 } },
  });
  assert.equal(partial.adapters.shunshouFiles.enabled, true);
  assert.equal(partial.adapters.shunshouFiles.pollMs, 20000);
  assert.equal(partial.adapters.vibetrace.enabled, true);
});
