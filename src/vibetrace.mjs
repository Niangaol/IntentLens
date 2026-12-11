import fs from 'node:fs';
import path from 'node:path';

export const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

/** 列出 VibeTrace 数据根下的日期目录，按日期升序。 */
export function listDayFolders(dir) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((entry) => entry.isDirectory() && DAY_RE.test(entry.name))
    .map((entry) => entry.name)
    .sort();
}

export function parseLocalTime(value) {
  if (typeof value !== 'string') return null;
  const stamp = Date.parse(value);
  return Number.isFinite(stamp) ? stamp : null;
}

/**
 * 从指定偏移读 usage.jsonl 的新增行；返回新的偏移与未完成的行尾。
 * 只读打开，文件不存在时安静返回 missing。
 */
export function readUsageLines(file, { offset = 0, remainder = '' } = {}) {
  let stat;
  try {
    stat = fs.statSync(file);
  } catch {
    return { ok: false, missing: true, offset, remainder, lines: [] };
  }
  const size = stat.size;
  const start = size < offset ? 0 : offset;
  if (size === start) {
    return { ok: true, offset: start, remainder, lines: [], size, mtimeMs: stat.mtimeMs };
  }
  const buffer = Buffer.alloc(size - start);
  const fd = fs.openSync(file, 'r');
  try {
    fs.readSync(fd, buffer, 0, buffer.length, start);
  } finally {
    fs.closeSync(fd);
  }
  const text = remainder + buffer.toString('utf8');
  const parts = text.split('\n');
  const nextRemainder = parts.pop() ?? '';
  const lines = [];
  for (const raw of parts) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    try {
      const value = JSON.parse(trimmed);
      if (value && typeof value === 'object') lines.push(value);
    } catch {
      /* 坏行跳过，不影响后续。 */
    }
  }
  return { ok: true, offset: size, remainder: nextRemainder, lines, size, mtimeMs: stat.mtimeMs };
}

export function sessionSeconds(row) {
  const duration = Number(row?.duration_ms);
  return Number.isFinite(duration) && duration > 0 ? duration / 1000 : 0;
}

/** 把一批会话按 exe 聚合成「应用 × 时长」，按秒数降序。 */
export function aggregateSessions(rows) {
  const map = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    const exe = String(row.exe ?? '').trim();
    const appName = String(row.app ?? '').trim();
    const key = exe || appName;
    if (!key) continue;
    const start = parseLocalTime(row.start);
    const end = parseLocalTime(row.end);
    const entry = map.get(key) ?? {
      exe,
      app: appName || exe,
      category: String(row.category ?? '').trim(),
      subcategory: String(row.subcategory ?? '').trim(),
      browserCategory: String(row.browser_category ?? '').trim(),
      aiTool: String(row.ai_tool ?? '').trim(),
      seconds: 0,
      sessions: 0,
      firstAt: start,
      lastAt: end,
    };
    entry.seconds += sessionSeconds(row);
    entry.sessions += 1;
    if (start && (!entry.firstAt || start < entry.firstAt)) entry.firstAt = start;
    if (end && (!entry.lastAt || end > entry.lastAt)) entry.lastAt = end;
    map.set(key, entry);
  }
  return [...map.values()]
    .map((entry) => ({
      ...entry,
      seconds: Math.round(entry.seconds),
    }))
    .sort((left, right) => right.seconds - left.seconds);
}

/**
 * 给面板/接口用的「最近若干天」汇总：每天总时长 + 时长最高的几个应用。
 */
export function summarizeDays(dir, { limit = 7, maxApps = 5 } = {}) {
  const days = listDayFolders(dir).slice(-Math.max(1, Math.min(60, limit)));
  return days.map((day) => {
    const file = path.join(dir, day, 'usage.jsonl');
    const read = readUsageLines(file, { offset: 0 });
    const rows = read.ok ? read.lines : [];
    const apps = aggregateSessions(rows);
    const totalSeconds = apps.reduce((sum, item) => sum + item.seconds, 0);
    return {
      day,
      sessions: rows.length,
      totalSeconds,
      apps: apps.slice(0, maxApps).map((item) => ({
        app: item.app,
        exe: item.exe,
        category: item.category,
        seconds: item.seconds,
        sessions: item.sessions,
      })),
    };
  }).reverse();
}
