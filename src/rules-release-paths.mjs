// issue #1604：控制台升级后 rules.json 里内置代理的命令仍指向旧 release 目录（如 .../releases/multiagent-autoloop-2.4.2/scripts/pr-review-sweep.mjs）。
// 启动时只把「指向 releases/multiagent-autoloop-<任意版本>/ 的绝对路径」改写为当前代码目录下的同一相对路径；
// 当前版本里不存在该文件时不改写（fail closed），并留一份 rules.json 备份与审计日志。
import { existsSync, mkdirSync, readFileSync, writeFileSync, copyFileSync, renameSync, unlinkSync } from 'node:fs';
import path from 'node:path';

// 匹配形如 /.../releases/multiagent-autoloop-2.4.2/scripts/pr-review-sweep.mjs 的路径 token（含 sh -c 字符串里的内嵌路径）。
const RELEASE_PATH = /(\/[^\s"'`]*\/releases\/multiagent-autoloop-[^/\s"'`]+\/)([^\s"'`;]+)/g;

export function rewriteReleasePaths(text, { currentDir, exists = existsSync } = {}) {
  if (typeof text !== 'string' || !currentDir) return { text, rewrites: [] };
  const rewrites = [];
  const next = text.replace(RELEASE_PATH, (whole, _prefix, tail) => {
    const target = path.join(currentDir, tail);
    if (target === whole || !exists(target)) return whole;
    rewrites.push({ from: whole, to: target });
    return target;
  });
  return { text: next, rewrites };
}

// 就地改写 agents 里所有字符串字段（command 数组、sh -c 脚本、program 等），返回改写清单。
export function alignAgentReleasePaths(rawAgents, { currentDir, exists = existsSync } = {}) {
  const rewrites = [];
  const walk = (value, agentId) => {
    if (typeof value === 'string') {
      const result = rewriteReleasePaths(value, { currentDir, exists });
      for (const item of result.rewrites) rewrites.push({ agent: agentId, ...item });
      return result.text;
    }
    if (Array.isArray(value)) return value.map(item => walk(item, agentId));
    if (value && typeof value === 'object') {
      for (const key of Object.keys(value)) value[key] = walk(value[key], agentId);
    }
    return value;
  };
  for (const [agentId, agent] of Object.entries(rawAgents || {})) walk(agent, agentId);
  return rewrites;
}

// 启动/手动对齐入口：读取 rulesFile，改写有变化才写回；先备份、再原子替换、并追加审计日志。
export function alignRulesReleasePaths({ rulesFile, currentDir, exists = existsSync, now = () => new Date() } = {}) {
  if (!rulesFile || !existsSync(rulesFile)) return { changed: false, rewrites: [], backup: null };
  let raw;
  try { raw = JSON.parse(readFileSync(rulesFile, 'utf8')); } catch { return { changed: false, rewrites: [], backup: null, error: 'rules.json 解析失败' }; }
  const rewrites = alignAgentReleasePaths(raw.agents, { currentDir, exists });
  if (!rewrites.length) return { changed: false, rewrites: [] };
  const stamp = now().toISOString().replace(/[-:.]/g, '').slice(0, 15);
  const backup = `${rulesFile}.bak-align-${stamp}`;
  copyFileSync(rulesFile, backup);
  const draft = path.join(path.dirname(rulesFile), `.console-align-${process.pid}-${Date.now()}.json`);
  try {
    writeFileSync(draft, JSON.stringify(raw, null, 2) + '\n', { mode: 0o600 });
    renameSync(draft, rulesFile);
  } finally { try { unlinkSync(draft); } catch { /* 已重命名 */ } }
  const auditFile = path.join(path.dirname(rulesFile), 'logs', 'rules-release-path-align.jsonl');
  try {
    mkdirSync(path.dirname(auditFile), { recursive: true });
    writeFileSync(auditFile, JSON.stringify({ at: now().toISOString(), rulesFile, backup, currentDir, rewrites }) + '\n', { flag: 'a', mode: 0o600 });
  } catch { /* 审计日志写失败不影响已完成的改写 */ }
  return { changed: true, rewrites, backup };
}
