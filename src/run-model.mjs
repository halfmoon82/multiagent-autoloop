// 真实执行模型采集（2026-11-30 主人定）：真值来自执行证据，不维护静态别名映射——
// 别名（如 opus）指向随 CLI 升级漂移，写死的映射会变成谎言，而模型版本直接关系质量与费用归因。
// 来源（全部只读、fail-open，解析不到 = null，界面如实标注实采缺失）：
//   claude    worker stdout（stream-json）自带 "model":"claude-opus-5-5"
//   codex     stdout 的 thread_id → ~/.codex/sessions/**/rollout-*<thread_id>.jsonl 里的 "model"
//   workbuddy ACP stdout 不含 model（v1 返回 null，待后续按 session 归属 ~/.codebuddy/logs）
// 终态轮次的真实模型不可变，结果永久缓存；在途轮次短 TTL。
import { closeSync, existsSync, fstatSync, openSync, readdirSync, readSync, statSync } from 'node:fs';
import path from 'node:path';

const TAIL_BYTES = 256 * 1024;
const RUNNING_TTL_MS = 15000;
const THREAD_MISS_TTL_MS = 15000;
const SESSION_SEARCH_DAYS = 14;

const terminalCache = new Map();   // runId → model|null
const runningCache = new Map();    // runId → { at, model }
const threadCache = new Map();     // threadId → { model, at }；命中模型稳定，未找到文件短 TTL

const readTail = file => {
  const fd = openSync(file, 'r');
  try {
    const size = fstatSync(fd).size;
    const length = Math.min(size, TAIL_BYTES);
    const buffer = Buffer.alloc(length);
    readSync(fd, buffer, 0, length, size - length);
    return buffer.toString('utf8');
  } finally { closeSync(fd); }
};
const lastMatch = (text, pattern) => {
  let found = null;
  for (const match of text.matchAll(pattern)) found = match[1];
  return found;
};

// 在 ~/.codex/sessions 下按 thread_id 找 rollout 文件（按日期目录组织，只翻最近 N 天）。
export function resolveCodexThreadModel(homeDir, threadId, { now = () => Date.now() } = {}) {
  const cached = threadCache.get(threadId);
  if (cached?.model) return cached.model;
  if (cached && now() - cached.at < THREAD_MISS_TTL_MS) return null;
  let model = null;
  try {
    const base = path.join(homeDir, '.codex', 'sessions');
    const files = [];
    for (const year of readdirSync(base)) {
      for (const month of readdirSync(path.join(base, year))) {
        for (const day of readdirSync(path.join(base, year, month))) {
          const dir = path.join(base, year, month, day);
          try { if (Date.now() - statSync(dir).mtimeMs > SESSION_SEARCH_DAYS * 86400000) continue; } catch { continue; }
          for (const name of readdirSync(dir)) if (name.includes(threadId)) files.push(path.join(dir, name));
        }
      }
    }
    for (const file of files.sort()) model = lastMatch(readTail(file), /"model":"([^"]+)"/g) || model;
  } catch { /* 会话目录不可读：如实未采集 */ }
  threadCache.set(threadId, { model, at: now() });
  return model;
}

// 单轮次真实模型：runId = Hub 轮次号；worker 目录为 <root>/worker/runs/<runId>-<attempt>/stdout-*.log。
export function resolveRunModel({ root, homeDir = process.env.HOME, runId, terminal = true, now = () => Date.now() } = {}) {
  const id = Number(runId);
  if (!root || !Number.isInteger(id)) return null;
  if (terminalCache.has(id)) return terminalCache.get(id);
  const hit = runningCache.get(id);
  if (!terminal && hit && now() - hit.at < RUNNING_TTL_MS) return hit.model;
  let model = null;
  try {
    const runsDir = path.join(root, 'worker', 'runs');
    const dirs = readdirSync(runsDir).filter(name => name.startsWith(`${id}-`));
    for (const dir of dirs.sort()) {
      const full = path.join(runsDir, dir);
      let logs = [];
      try { logs = readdirSync(full).filter(name => /^stdout-\d+\.log$/.test(name)).sort(); } catch { continue; }
      for (const name of logs) {
        const text = readTail(path.join(full, name));
        const direct = lastMatch(text, /"model":"(?! <)([^"<]+)"/g);   // claude stream-json；排除 <synthetic>
        if (direct) { model = direct; continue; }
        const threadId = lastMatch(text, /"thread_id":"([0-9a-f-]{36})"/g);
        if (threadId && homeDir) model = resolveCodexThreadModel(homeDir, threadId) || model;
      }
    }
  } catch { /* worker 目录不可读：如实未采集 */ }
  if (terminal) terminalCache.set(id, model);
  else runningCache.set(id, { at: now(), model });
  return model;
}

// /api/state 透传时给每个 run 附加 actualModel（终态按 finishedAt 判定）。
export function attachActualModels({ root, homeDir, runs = [] } = {}) {
  return (runs || []).map(run => {
    const terminal = Boolean(run?.finishedAt) || !['queued', 'claimed'].includes(String(run?.state || ''));
    const actualModel = resolveRunModel({ root, homeDir, runId: run?.id, terminal });
    return actualModel ? { ...run, actualModel } : run;
  });
}
