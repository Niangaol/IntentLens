import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const projectRoot = path.resolve(fileURLToPath(new URL('..', import.meta.url)));

/** 测试用临时目录统一放在项目内，避开系统 TEMP 的权限限制。 */
export function tempDir(prefix = 'tmp') {
  const base = path.join(projectRoot, '.tmp-tests');
  fs.mkdirSync(base, { recursive: true });
  return fs.mkdtempSync(path.join(base, `${prefix}-`));
}

export function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2));
}

export function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}
