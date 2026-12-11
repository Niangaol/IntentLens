import { createShunshouAdapter } from './shunshouFiles.mjs';
import { createJsonlAdapter } from './jsonlWatch.mjs';
import { createVibeTraceAdapter } from './vibetrace.mjs';

/**
 * 统一管理采集适配器的生命周期与热重建。
 */
export function createAdapterManager({ getConfig, onEvents, store, logger = console, noAdapters = false }) {
  let adapters = [];

  function stop() {
    for (const adapter of adapters) adapter.stop();
    adapters = [];
  }

  function rebuild() {
    stop();
    if (noAdapters) return adapters;
    const config = getConfig();
    if (config.adapters.shunshouFiles.enabled && config.adapters.shunshouFiles.dir) {
      adapters.push(createShunshouAdapter({
        dir: config.adapters.shunshouFiles.dir,
        app: config.adapters.shunshouFiles.app,
        pollMs: config.adapters.shunshouFiles.pollMs,
        onEvents,
        logger,
      }));
    }
    if (config.adapters.jsonlWatch.enabled && config.adapters.jsonlWatch.sources.length) {
      adapters.push(createJsonlAdapter({
        sources: config.adapters.jsonlWatch.sources,
        pollMs: config.adapters.jsonlWatch.pollMs,
        onEvents,
        logger,
      }));
    }
    if (config.adapters.vibetrace.enabled && config.adapters.vibetrace.dir) {
      adapters.push(createVibeTraceAdapter({
        dir: config.adapters.vibetrace.dir,
        app: config.adapters.vibetrace.app,
        pollMs: config.adapters.vibetrace.pollMs,
        backfillDays: config.adapters.vibetrace.backfillDays,
        minTotalSeconds: config.adapters.vibetrace.minTotalSeconds,
        onEvents,
        store,
        logger,
      }));
    }
    for (const adapter of adapters) adapter.start();
    return adapters;
  }

  return {
    rebuild,
    stop,
    list: () => adapters,
    statuses: () => adapters.map((adapter) => adapter.status()),
    pollAll: () => Promise.allSettled(adapters.map((adapter) => adapter.poll())),
  };
}
