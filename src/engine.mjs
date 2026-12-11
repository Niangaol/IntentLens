import fs from 'node:fs';
import path from 'node:path';
import { loadConfig } from './config.mjs';
import { openDatabase, createStore } from './db.mjs';
import { createEventBus } from './lib/bus.mjs';
import { createAnalyzer } from './analyze.mjs';
import { createScheduler } from './rules.mjs';
import { createServer } from './server.mjs';
import { normalizeEvent } from './events.mjs';
import { createAdapterManager } from './adapters/manager.mjs';
import { createDispatcher } from './dispatch.mjs';

/**
 * 装配完整的意图镜运行实例，便于 CLI 启动与端到端集成测试复用。
 */
export function createEngine({
  root,
  configPath = null,
  overrides = {},
  env = process.env,
  logger = console,
  noAdapters = false,
  tickMs = 30000,
}) {
  const loaded = loadConfig({ root, configPath, env });
  const runtime = { config: loaded.config };
  if (Number.isFinite(overrides.port) && overrides.port >= 0) runtime.config.port = overrides.port;
  if (overrides.host) runtime.config.host = overrides.host;
  if (overrides.dataDir) runtime.config.dataDir = path.resolve(overrides.dataDir);
  runtime.config.dataDir = path.resolve(runtime.config.dataDir);
  fs.mkdirSync(runtime.config.dataDir, { recursive: true });

  const dbFile = path.join(runtime.config.dataDir, 'intent.db');
  const db = openDatabase(dbFile);
  const store = createStore(db);
  const bus = createEventBus();
  const dispatcher = createDispatcher({
    store,
    getConfig: () => runtime.config,
    logger,
    bus,
  });

  const analyzer = createAnalyzer({
    store,
    getConfig: () => runtime.config,
    logger,
    bus,
  });

  const baseAnalyzeWindow = analyzer.analyzeWindow.bind(analyzer);
  analyzer.analyzeWindow = async (windowId) => {
    try {
      const result = await baseAnalyzeWindow(windowId);
      if (result?.status === 'ok' && Array.isArray(result.candidates)) {
        for (const cand of result.candidates) {
          dispatcher.dispatch('candidate.created', { candidate: cand }, {
            intent: cand.intent,
            confidence: cand.confidence,
            targetId: cand.id,
          }).catch(() => {});
        }
      }
      return result;
    } catch (error) {
      dispatcher.dispatch('analysis.failed', {
        windowId,
        error: error?.message ?? String(error),
      }, { targetId: windowId }).catch(() => {});
      throw error;
    }
  };

  const scheduler = createScheduler({
    store,
    getConfig: () => runtime.config,
    analyzer,
    logger,
    tickMs,
    bus,
  });

  async function ingest(rawList, { defaultApp = 'adapter' } = {}) {
    const stamp = Date.now();
    const accepted = [];
    const rejected = [];
    rawList.forEach((raw, index) => {
      const result = normalizeEvent(raw, { now: stamp, defaultApp });
      if (result.ok) accepted.push(result.event);
      else rejected.push({ index, error: result.error });
    });
    if (rejected.length) {
      logger.warn?.(`采集适配器有 ${rejected.length} 条事件被忽略，第一条原因：${rejected[0].error}`);
    }
    const inserted = store.insertEvents(accepted);
    if (inserted.inserted > 0) {
      bus.emit('events:ingested', { inserted: inserted.inserted, duplicates: inserted.duplicates, app: defaultApp });
      scheduler.nudge(accepted);
    }
    return {
      accepted: accepted.length,
      inserted: inserted.inserted,
      duplicates: inserted.duplicates,
      ids: inserted.ids,
      rejected,
    };
  }

  const adapterManager = createAdapterManager({
    getConfig: () => runtime.config,
    onEvents: (rawList) => ingest(rawList, { defaultApp: 'adapter' }),
    store,
    logger,
    noAdapters,
  });

  const server = createServer({
    store,
    runtime,
    analyzer,
    scheduler,
    adapters: () => adapterManager.list(),
    logger,
    configPath: loaded.configPath,
    panelDir: path.join(root, 'src', 'panel'),
    bus,
    dispatcher,
    onEventsIngested: (accepted) => scheduler.nudge(accepted),
    onConfigChange: () => adapterManager.rebuild(),
    onDataCleared: () => adapterManager.rebuild(),
  });

  let started = false;
  let stopped = false;

  async function start() {
    if (started) return server.address();
    started = true;
    adapterManager.rebuild();
    await new Promise((resolve, reject) => {
      const onError = (error) => {
        server.off('listening', onListen);
        reject(error);
      };
      const onListen = () => {
        server.off('error', onError);
        resolve();
      };
      server.once('error', onError);
      server.once('listening', onListen);
      server.listen(runtime.config.port, runtime.config.host);
    });
    const address = server.address();
    if (address && typeof address === 'object') {
      runtime.config.port = address.port;
    }
    scheduler.start();
    return address;
  }

  async function stop() {
    if (stopped) return;
    stopped = true;
    scheduler.stop();
    adapterManager.stop();
    if (server.listening) {
      await new Promise((resolve) => {
        server.close(() => resolve());
      });
    }
    try {
      db.close();
    } catch {
      /* 忽略关闭错误。 */
    }
  }

  return {
    runtime,
    configPath: loaded.configPath,
    created: loaded.created,
    dbFile,
    db,
    store,
    bus,
    analyzer,
    scheduler,
    adapterManager,
    dispatcher,
    server,
    ingest,
    start,
    stop,
  };
}
