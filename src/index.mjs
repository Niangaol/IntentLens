#!/usr/bin/env node
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { loadConfig } from './config.mjs';
import { openDatabase, createStore } from './db.mjs';
import { createAnalyzer } from './analyze.mjs';
import { createScheduler } from './rules.mjs';
import { createServer } from './server.mjs';
import { normalizeEvent } from './events.mjs';
import { createShunshouAdapter } from './adapters/shunshouFiles.mjs';
import { createJsonlAdapter } from './adapters/jsonlWatch.mjs';
import { createVibeTraceAdapter } from './adapters/vibetrace.mjs';

const VERSION = '0.1.0';
const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)));

function parseArgs(argv) {
  const args = { config: null, port: null, dataDir: null, noAdapters: false, showTokens: false, help: false, version: false };
  for (let index = 0; index < argv.length; index += 1) {
    const item = argv[index];
    if (item === '--config') args.config = argv[++index] ?? null;
    else if (item === '--port') args.port = Number(argv[++index]);
    else if (item === '--data-dir') args.dataDir = argv[++index] ?? null;
    else if (item === '--no-adapters') args.noAdapters = true;
    else if (item === '--show-tokens') args.showTokens = true;
    else if (item === '--help' || item === '-h') args.help = true;
    else if (item === '--version' || item === '-v') args.version = true;
  }
  return args;
}

function banner(config, configPath, created, args, dbFile) {
  const lines = [];
  const host = config.host === '0.0.0.0' ? '127.0.0.1' : config.host;
  lines.push('');
  lines.push('  意图镜 IntentLens · 本地意图识别引擎');
  lines.push(`  版本 ${VERSION} · Node ${process.version}`);
  lines.push('');
  lines.push(`  面板   http://${host}:${config.port}/`);
  lines.push(`  试验台 http://${host}:${config.port}/demo`);
  if (created || args.showTokens) {
    lines.push(`  adminToken  ${config.adminToken}`);
    lines.push(`  ingestToken ${config.ingestToken}`);
  } else {
    lines.push('  token 已保存在 config.json（首次生成时打印过一次，可用 --show-tokens 再看）');
  }
  lines.push(`  配置   ${configPath}`);
  lines.push(`  数据   ${dbFile}`);
  lines.push(`  模型   ${config.model.enabled ? `${config.model.model || '(未填)'} @ ${config.model.baseUrl}` : '未启用'}`);
  lines.push(`  顺手   ${config.adapters.shunshouFiles.enabled ? (config.adapters.shunshouFiles.dir || '(未填路径)') : '未启用'}`);
  lines.push(`  VibeTrace ${config.adapters.vibetrace.enabled ? (config.adapters.vibetrace.dir || '(未填路径)') : '未启用'}`);
  lines.push('');
  return lines.join('\n');
}

const args = parseArgs(process.argv.slice(2));
if (args.version) {
  console.log(`intent-lens ${VERSION}`);
  process.exit(0);
}
if (args.help) {
  console.log(`意图镜 IntentLens v${VERSION}

用法：node src/index.mjs [选项]

  --config <路径>    指定配置文件（默认 ./config.json）
  --port <端口>      覆盖监听端口
  --data-dir <目录>  覆盖数据目录
  --no-adapters      不启动任何采集适配器（只开面板和 API）
  --show-tokens      在终端打印 token
  --version, -v      显示版本号
  --help, -h         显示本帮助
`);
  process.exit(0);
}

const loaded = loadConfig({
  root,
  configPath: args.config ? path.resolve(args.config) : null,
  env: process.env,
});
const runtime = { config: loaded.config };
if (Number.isFinite(args.port) && args.port > 0) runtime.config.port = args.port;
if (args.dataDir) runtime.config.dataDir = path.resolve(args.dataDir);
runtime.config.dataDir = path.resolve(runtime.config.dataDir);
fs.mkdirSync(runtime.config.dataDir, { recursive: true });

const dbFile = path.join(runtime.config.dataDir, 'intent.db');
const db = openDatabase(dbFile);
const store = createStore(db);
const analyzer = createAnalyzer({
  store,
  getConfig: () => runtime.config,
  logger: console,
});
const scheduler = createScheduler({
  store,
  getConfig: () => runtime.config,
  analyzer,
  logger: console,
  tickMs: 30000,
});

async function ingestEvents(rawList) {
  const stamp = Date.now();
  const accepted = [];
  const rejected = [];
  rawList.forEach((raw, index) => {
    const result = normalizeEvent(raw, { now: stamp, defaultApp: 'adapter' });
    if (result.ok) accepted.push(result.event);
    else rejected.push({ index, error: result.error });
  });
  if (rejected.length) {
    console.warn(`  采集适配器有 ${rejected.length} 条事件被忽略，第一条原因：${rejected[0].error}`);
  }
  return store.insertEvents(accepted);
}

let adapters = [];

function rebuildAdapters() {
  for (const adapter of adapters) adapter.stop();
  adapters = [];
  if (args.noAdapters) return;
  const config = runtime.config;
  if (config.adapters.shunshouFiles.enabled && config.adapters.shunshouFiles.dir) {
    adapters.push(createShunshouAdapter({
      dir: config.adapters.shunshouFiles.dir,
      app: config.adapters.shunshouFiles.app,
      pollMs: config.adapters.shunshouFiles.pollMs,
      onEvents: ingestEvents,
      logger: console,
    }));
  }
  if (config.adapters.jsonlWatch.enabled && config.adapters.jsonlWatch.sources.length) {
    adapters.push(createJsonlAdapter({
      sources: config.adapters.jsonlWatch.sources,
      pollMs: config.adapters.jsonlWatch.pollMs,
      onEvents: ingestEvents,
      logger: console,
    }));
  }
  if (config.adapters.vibetrace.enabled && config.adapters.vibetrace.dir) {
    adapters.push(createVibeTraceAdapter({
      dir: config.adapters.vibetrace.dir,
      app: config.adapters.vibetrace.app,
      pollMs: config.adapters.vibetrace.pollMs,
      backfillDays: config.adapters.vibetrace.backfillDays,
      minTotalSeconds: config.adapters.vibetrace.minTotalSeconds,
      onEvents: ingestEvents,
      store,
      logger: console,
    }));
  }
  for (const adapter of adapters) adapter.start();
}

rebuildAdapters();

const server = createServer({
  store,
  runtime,
  analyzer,
  scheduler,
  adapters: () => adapters,
  logger: console,
  configPath: loaded.configPath,
  panelDir: path.join(root, 'src', 'panel'),
  onConfigChange: () => rebuildAdapters(),
  onDataCleared: () => rebuildAdapters(),
});

let shuttingDown = false;
function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`\n收到 ${signal}，正在收尾…`);
  scheduler.stop();
  for (const adapter of adapters) adapter.stop();
  server.close(() => {
    try { db.close(); } catch { /* 关闭失败也不阻塞退出。 */ }
    process.exit(0);
  });
  setTimeout(() => {
    try { db.close(); } catch { /* 忽略。 */ }
    process.exit(0);
  }, 3000).unref();
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

server.listen(runtime.config.port, runtime.config.host, () => {
  console.log(banner(runtime.config, loaded.configPath, loaded.created, args, dbFile));
  console.log('  按 Ctrl+C 停止。\n');
  scheduler.start();
});

server.on('error', (error) => {
  if (error.code === 'EADDRINUSE') {
    console.error(`端口 ${runtime.config.port} 已被占用。用 --port 换一个，或先停掉占用进程。`);
  } else {
    console.error(`HTTP 服务启动失败：${error.message}`);
  }
  process.exit(1);
});
