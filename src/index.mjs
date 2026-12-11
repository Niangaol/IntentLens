#!/usr/bin/env node
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { VERSION } from './lib/meta.mjs';
import { createEngine } from './engine.mjs';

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

const engine = createEngine({
  root,
  configPath: args.config ? path.resolve(args.config) : null,
  overrides: {
    port: Number.isFinite(args.port) && args.port > 0 ? args.port : undefined,
    dataDir: args.dataDir || undefined,
  },
  noAdapters: args.noAdapters,
});

let shuttingDown = false;
function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`\n收到 ${signal}，正在收尾…`);
  const forceExit = setTimeout(() => process.exit(0), 3000);
  forceExit.unref();
  engine.stop().then(() => process.exit(0), () => process.exit(1));
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

try {
  await engine.start();
  console.log(banner(engine.runtime.config, engine.configPath, engine.created, args, engine.dbFile));
  console.log('  按 Ctrl+C 停止。\n');
} catch (error) {
  if (error?.code === 'EADDRINUSE') {
    console.error(`端口 ${engine.runtime.config.port} 已被占用。用 --port 换一个，或先停掉占用进程。`);
  } else {
    console.error(`HTTP 服务启动失败：${error?.message ?? error}`);
  }
  await engine.stop().catch(() => {});
  process.exit(1);
}
