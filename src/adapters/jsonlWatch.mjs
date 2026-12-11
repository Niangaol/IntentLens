import fs from 'node:fs';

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
        let stat;
        try {
          stat = fs.statSync(source.file);
        } catch {
          view.error = '文件不存在';
          continue;
        }
        const cursor = cursors.get(source.file) ?? { offset: 0, remainder: '' };
        if (stat.size < cursor.offset) {
          // 文件被截断或重建：从头读。
          cursor.offset = 0;
          cursor.remainder = '';
        }
        if (stat.size === cursor.offset) continue;
        const length = stat.size - cursor.offset;
        const buffer = Buffer.alloc(length);
        const fd = fs.openSync(source.file, 'r');
        try {
          fs.readSync(fd, buffer, 0, length, cursor.offset);
        } finally {
          fs.closeSync(fd);
        }
        cursor.offset = stat.size;
        const text = cursor.remainder + buffer.toString('utf8');
        const lines = text.split('\n');
        cursor.remainder = lines.pop() ?? '';
        const rawEvents = [];
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          try {
            const value = JSON.parse(trimmed);
            rawEvents.push({ app: source.app, ...value });
          } catch (error) {
            view.error = `第 ${rawEvents.length + 1} 行不是 JSON：${error.message}`;
          }
        }
        cursors.set(source.file, cursor);
        if (rawEvents.length) {
          try {
            const result = await onEvents(rawEvents);
            view.emitted += result?.inserted ?? 0;
            view.read += rawEvents.length;
            view.error = null;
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
