import { open, readFile, readdir, stat } from 'node:fs/promises';
import path from 'node:path';

const HOME_DIR = process.env.HOME;
const CACHE_TTL_MS = 60_000;
const LOG_TAIL_BYTES = 256 * 1024;
let cache = null;
let cachedAt = 0;
let pending = null;
const readTail = async file => {
  const fd = await open(file, 'r');
  try {
    const size = (await fd.stat()).size;
    const length = Math.min(size, LOG_TAIL_BYTES);
    const buffer = Buffer.alloc(length);
    await fd.read(buffer, 0, length, size - length);
    return buffer.toString('utf8');
  } finally { await fd.close(); }
};
const readJson = async file => { try { return JSON.parse(await readFile(file, 'utf8')); } catch { return null; } };
const latestWorkBuddyModel = async () => {
  if (!HOME_DIR) return null;
  try {
    const days = (await readdir(path.join(HOME_DIR, '.codebuddy', 'logs'), { withFileTypes: true })).filter(d => d.isDirectory() && /^\d{4}-\d{2}-\d{2}$/.test(d.name)).map(d => path.join(HOME_DIR, '.codebuddy', 'logs', d.name));
    const entries = [];
    for (const day of days) for (const name of await readdir(day)) {
      const file = path.join(day, name);
      entries.push({ file, mtime: (await stat(file)).mtimeMs });
    }
    const files = entries.sort((a, b) => b.mtime - a.mtime).slice(0, 20);
    for (const { file } of files) {
      const text = await readTail(file);
      const matches = [...text.matchAll(/"model":"([^"]+)"/g)].map(m => m[1]).filter(name => !['gpt-5.6-luna'].includes(name));
      if (matches.length) return matches.at(-1);
    }
  } catch {}
  return null;
};
const firstModel = (value) => {
  if (!value || typeof value !== 'object') return null;
  if (typeof value.modelId === 'string' && value.modelId) return value.modelId;
  if (typeof value.model === 'string' && value.model) return value.model;
  for (const item of Object.values(value)) { const found = firstModel(item); if (found) return found; }
  return null;
};
export async function modelLabels() {
  if (!HOME_DIR) return { codex: '未配置', workbuddy: '未配置', claude: '未配置' };
  const now = Date.now();
  if (cache && now - cachedAt < CACHE_TTL_MS) return cache;
  if (pending) return pending;
  pending = (async () => {
    let codex = null;
    try {
      const config = await readFile(path.join(HOME_DIR, '.codex', 'config.toml'), 'utf8');
      codex = config.match(/^model\s*=\s*"([^"]+)"/m)?.[1] ?? null;
    } catch {}
    const workbuddy = await latestWorkBuddyModel() || firstModel(await readJson(path.join(HOME_DIR, '.codebuddy', 'settings.json')));
    const claude = firstModel(await readJson(path.join(HOME_DIR, '.claude', 'settings.json')));
    cache = { codex: codex || '未配置', workbuddy: workbuddy || '未配置', claude: claude || '未配置' };
    cachedAt = Date.now();
    return cache;
  })();
  try { return await pending; }
  finally { pending = null; }
}
