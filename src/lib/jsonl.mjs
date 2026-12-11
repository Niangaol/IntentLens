import fs from 'node:fs';

/**
 * 计算缓冲区末尾是否截断了多字节 UTF-8 字符，返回需要退回的字节数（0..3）。
 * 这样在分块或跨轮次增量读取时不会把中文字符拆坏。
 */
function incompleteUtf8TailBytes(buffer) {
  const len = buffer.length;
  if (!len) return 0;
  let cont = 0;
  for (let i = len - 1; i >= Math.max(0, len - 4); i -= 1) {
    const byte = buffer[i];
    if ((byte & 0xc0) === 0x80) {
      cont += 1;
      continue;
    }
    if ((byte & 0x80) === 0) return 0;
    const expected = (byte & 0xe0) === 0xc0 ? 2
      : (byte & 0xf0) === 0xe0 ? 3
      : (byte & 0xf8) === 0xf0 ? 4
      : 1;
    const actual = cont + 1;
    return actual < expected ? actual : 0;
  }
  return 0;
}

/**
 * 从指定字节偏移增量读取 JSONL 文件：
 * - 自动处理文件截断/重建
 * - 安全处理末尾不完整的 UTF-8 字符与半行
 * - 跳过损坏 JSON 行并统计 badLines
 */
export function readJsonlIncremental(file, { offset = 0, remainder = '', maxChunkBytes = 4 * 1024 * 1024 } = {}) {
  let stat;
  try {
    stat = fs.statSync(file);
  } catch {
    return {
      ok: false,
      missing: true,
      offset,
      remainder,
      lines: [],
      badLines: 0,
      lastError: null,
    };
  }

  const size = stat.size;
  const start = size < offset ? 0 : offset;
  const carry = size < offset ? '' : remainder;

  if (size === start) {
    return {
      ok: true,
      missing: false,
      offset: start,
      remainder: carry,
      lines: [],
      badLines: 0,
      lastError: null,
      size,
      mtimeMs: stat.mtimeMs,
    };
  }

  const length = Math.min(size - start, maxChunkBytes);
  const raw = Buffer.allocUnsafe(length);
  const fd = fs.openSync(file, 'r');
  let bytesRead = 0;
  try {
    while (bytesRead < length) {
      const read = fs.readSync(fd, raw, bytesRead, length - bytesRead, start + bytesRead);
      if (read <= 0) break;
      bytesRead += read;
    }
  } finally {
    fs.closeSync(fd);
  }

  const slice = raw.subarray(0, bytesRead);
  const tail = incompleteUtf8TailBytes(slice);
  const validBytes = bytesRead - tail;
  const decoded = slice.subarray(0, validBytes).toString('utf8');
  const nextOffset = start + validBytes;

  const text = carry + decoded;
  const parts = text.split('\n');
  const nextRemainder = parts.pop() ?? '';
  const lines = [];
  let badLines = 0;
  let lastError = null;

  for (let index = 0; index < parts.length; index += 1) {
    const trimmed = parts[index].trim();
    if (!trimmed) continue;
    try {
      const value = JSON.parse(trimmed);
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        lines.push(value);
      } else {
        badLines += 1;
        if (!lastError) lastError = '行内容不是 JSON 对象';
      }
    } catch (error) {
      badLines += 1;
      if (!lastError) lastError = `第 ${index + 1} 行不是合法 JSON：${error.message}`;
    }
  }

  return {
    ok: true,
    missing: false,
    offset: nextOffset,
    remainder: nextRemainder,
    lines,
    badLines,
    lastError,
    size,
    mtimeMs: stat.mtimeMs,
  };
}
