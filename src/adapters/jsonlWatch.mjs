import { readJsonlIncremental } from '../lib/jsonl.mjs';

/**
 * 通用的 JSONL 跟随适配器：一行一条事件对象，字段按 normalizeEvent 的约定。
 * 用于把任何脚本/工具产生的行为日志接进引擎。
 */
export function createJsonlAdapter({ sources = [], pollMs = 10000, onEvents, logger = console, now = Date.now }) {
  const state = {
    name: 'jsonl',
    enabled: sources.length > 0,
    sources: [],
    lastPollAt: null,
    lastError: null,
  };
  const cursors = new Map();
  let timer = null;
  let running = false;

  for (const source of sources) {
    state.sources.push({ file: source.file, app: source.app, read: 0, emitted: 0, error: null });
  }

  async function poll() {
    if (running) return;
    running = true;
    try {
      for (const source of sources) {
        const view = state.sources.find((item) => item.file === source.file);
        const prev = cursors.get(source.file) ?? { offset: 0, remainder: '' };
        const res = readJsonlIncremental(source.file, prev);
        if (!res.ok) {
          view.error = '文件不存在';
          continue;
        }
        cursors.set(source.file, { offset: res.offset, remainder: res.remainder });
        if (res.badLines > 0 && res.lastError) {
          view.error = res.lastError;
        }
        if (res.lines.length) {
          const rawEvents = res.lines.map((value) => ({ app: source.app, ...value }));
          try {
            const result = await onEvents(rawEvents);
            view.emitted += result?.inserted ?? 0;
            view.read += rawEvents.length;
            if (!res.badLines) view.error = null;
          } catch (error) {
            view.error = `写入失败：${error.message}`;
            logger.warn?.(`JSONL 适配器写入失败：${error.message}`);
          }
        }
        state.lastPollAt = now();
      }
    } finally {
      running = false;
    }
  }

  return {
    start() {
      if (!state.enabled || timer) return;
      poll().catch(() => {});
      timer = setInterval(() => { poll().catch(() => {}); }, pollMs);
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
    },
    poll,
    status() {
      return { ...state, sources: state.sources.map((item) => ({ ...item })) };
    },
  };
}
