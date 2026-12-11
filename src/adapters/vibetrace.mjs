import fs from 'node:fs';
import path from 'node:path';
import { aggregateSessions, listDayFolders, readUsageLines } from '../vibetrace.mjs';
import { localDateKey } from '../lib/time.mjs';

/**
 * 观察 VibeTrace 的每日 usage.jsonl，把「应用 × 时长」聚合成 system.usage 事件。
 *
 * - 首次启动：把最近 backfillDays 天的数据聚合成每天每应用一条事件（低频、够模型理解），
 *   并记下每个文件的读取偏移；之后只读新增行。
 * - 游标存在 adapter_state 里，重启后从断点续读，不重复灌历史。
 * - 只读，不写 VibeTrace 的任何文件。
 */
export function createVibeTraceAdapter({
  dir, app = 'vibetrace', pollMs = 60000, backfillDays = 7, minTotalSeconds = 30,
  maxEventsPerPoll = 8, onEvents, store, logger = console, now = Date.now,
}) {
  const STATE_KEY = 'vibetrace';
  const state = {
    name: 'vibetrace',
    enabled: true,
    dir,
    exists: false,
    days: 0,
    lastDay: null,
    emitted: 0,
    lastPollAt: null,
    lastError: null,
    backfilledAt: null,
  };
  let timer = null;
  let running = false;
  let persisted = store?.getAdapterState?.(STATE_KEY) ?? null;

  function save(cursors, baselineAt) {
    try {
      store?.setAdapterState?.(STATE_KEY, {
        baselineAt: baselineAt ?? persisted?.baselineAt ?? null,
        cursors,
        lastPollAt: now(),
      });
    } catch (error) {
      logger.warn?.(`VibeTrace 适配器：保存游标失败 ${error.message}`);
    }
  }

  async function emit(rawEvents) {
    if (!rawEvents.length) return;
    try {
      const result = await onEvents(rawEvents);
      state.emitted += result?.inserted ?? rawEvents.length;
    } catch (error) {
      state.lastError = `写入事件失败：${error.message}`;
      logger.warn?.(`VibeTrace 适配器：${state.lastError}`);
    }
  }

  function eventTime(day, entry) {
    if (entry.lastAt) return entry.lastAt;
    if (entry.firstAt) return entry.firstAt;
    const noon = Date.parse(`${day}T12:00:00`);
    return Number.isFinite(noon) ? noon : now();
  }

  function dayEvent(day, entry) {
    return {
      app,
      session: 'desktop',
      source: 'system',
      kind: 'system.usage',
      domain: 'device',
      target: entry.app || entry.exe,
      occurredAt: eventTime(day, entry),
      payload: {
        adapter: 'vibetrace',
        day,
        exe: entry.exe,
        app: entry.app,
        category: entry.category,
        subcategory: entry.subcategory,
        browserCategory: entry.browserCategory,
        aiTool: entry.aiTool,
        seconds: entry.seconds,
        sessions: entry.sessions,
      },
      dedupeKey: `vibetrace:day:${day}:${entry.exe}`,
    };
  }

  function batchEvent(day, entry, offset) {
    return {
      ...dayEvent(day, entry),
      dedupeKey: `vibetrace:batch:${day}:${offset}:${entry.exe}`,
      payload: { ...dayEvent(day, entry).payload, incremental: true },
    };
  }

  async function backfill(cursors) {
    const days = listDayFolders(dir).slice(-Math.max(1, Math.min(60, backfillDays)));
    let sessions = 0;
    let lastDay = null;
    const events = [];
    for (const day of days) {
      const file = path.join(dir, day, 'usage.jsonl');
      const read = readUsageLines(file, { offset: 0 });
      if (!read.ok) {
        if (read.missing) continue;
        continue;
      }
      const rows = read.lines;
      cursors[day] = { offset: read.offset, remainder: read.remainder };
      const apps = aggregateSessions(rows).slice(0, 8);
      sessions += rows.length;
      if (rows.length) lastDay = day;
      for (const entry of apps) {
        if (entry.seconds < minTotalSeconds) continue;
        events.push(dayEvent(day, entry));
      }
    }
    if (events.length) await emit(events);
    state.days = days.length;
    state.lastDay = lastDay;
    await emit([{
      app,
      session: 'desktop',
      source: 'engine',
      kind: 'engine.baseline',
      domain: 'system',
      target: 'VibeTrace 数据基线',
      occurredAt: now(),
      payload: { adapter: 'vibetrace', dir, days: days.length, sessions, lastDay },
      dedupeKey: null,
    }]);
    state.backfilledAt = now();
    return { cursors, sessions };
  }

  async function poll() {
    if (running) return;
    running = true;
    try {
      state.exists = fs.existsSync(dir);
      if (!state.exists) {
        state.lastError = 'VibeTrace 数据目录不存在';
        state.lastPollAt = now();
        return;
      }
      const allDays = listDayFolders(dir);
      state.days = allDays.length;
      const cursors = { ...(persisted?.cursors ?? {}) };
      if (!persisted?.cursors) {
        const result = await backfill(cursors);
        persisted = { cursors: result.cursors, baselineAt: now() };
        save(cursors, persisted.baselineAt);
        state.lastPollAt = now();
        return;
      }
      // 只检查最近 backfillDays 天（旧目录不会再变），加上今天可能新建的目录。
      const watched = new Set(allDays.slice(-Math.max(1, Math.min(60, backfillDays))));
      const today = localDateKey(now());
      if (allDays.includes(today)) watched.add(today);
      const events = [];
      for (const day of watched) {
        const file = path.join(dir, day, 'usage.jsonl');
        if (!fs.existsSync(file)) continue;
        const cursor = cursors[day] ?? { offset: 0, remainder: '' };
        const read = readUsageLines(file, cursor);
        if (!read.ok || !read.lines.length) continue;
        cursors[day] = { offset: read.offset, remainder: read.remainder };
        const apps = aggregateSessions(read.lines).slice(0, maxEventsPerPoll);
        for (const entry of apps) {
          if (entry.seconds < minTotalSeconds) continue;
          events.push(batchEvent(day, entry, read.offset));
        }
        if (read.lines.length) state.lastDay = day;
      }
      if (events.length) await emit(events);
      save(cursors);
      persisted = { ...(persisted ?? {}), cursors };
      state.lastPollAt = now();
      state.lastError = null;
    } catch (error) {
      state.lastError = error.message;
      logger.warn?.(`VibeTrace 适配器本轮失败：${error.message}`);
    } finally {
      running = false;
    }
  }

  return {
    start() {
      if (timer) return;
      poll().catch(() => {});
      timer = setInterval(() => { poll().catch(() => {}); }, pollMs);
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
    },
    poll,
    status() {
      return {
        name: state.name,
        enabled: state.enabled,
        dir: state.dir,
        exists: state.exists,
        days: state.days,
        lastDay: state.lastDay,
        emitted: state.emitted,
        lastPollAt: state.lastPollAt,
        lastError: state.lastError,
        backfilledAt: state.backfilledAt,
        backfillDays,
      };
    },
  };
}
