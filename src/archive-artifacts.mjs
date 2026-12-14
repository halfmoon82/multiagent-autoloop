// 已归档任务的产物：只读列出并读取该任务真实存在的交付文件。
// 来源两处：① 登记过的 DAG 终态交付报告（session-artifacts/<会话>.json，带 runId）；
// ② 计划里节点声明、且项目里真实存在的文件（contract.files / files）。
// 串行链目前没有产物登记，返回空数组，由界面如实提示。
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { readArtifact, resolveDownload } from './artifacts.mjs';

const MAX_FILES = 30;
const MAX_JSON_BYTES = 256 * 1024;

const readJson = file => {
  try {
    if (statSync(file).size > MAX_JSON_BYTES) return null;
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch { return null; }
};

const cleanRelative = value => {
  const rel = String(value || '').replaceAll('\\', '/').replace(/^\.\//, '');
  if (!rel || rel.startsWith('/') || rel.split('/').includes('..')) return null;
  return rel;
};

// 计划里节点声明的交付物：contract.artifacts 显式清单全收；否则只收 files 里的文档/页面/图片/安装包等，
// 代码、测试、配置这类实现细节不算「产物」，避免列表被 .js/.json 淹没。整合审阅节点不写文件，跳过。
const DELIVERABLE_EXT = /\.(md|markdown|html?|pdf|png|jpe?g|gif|webp|svg|zip|tgz|tar\.gz|apk|aab|ipa|dmg|pkg|exe|msi|whl|jar|srt|vtt|csv|xlsx|docx|pptx)$/i;

export function planFiles(project, planId) {
  const plan = readJson(path.join(String(project || ''), 'docs', 'dag-plans', `${String(planId || '')}.json`));
  if (!plan || !Array.isArray(plan.nodes)) return [];
  const out = new Set();
  for (const node of plan.nodes) {
    if (!node || node.id === 'integration-review' || node.integration_review) continue;
    if (Array.isArray(node.contract?.artifacts) && node.contract.artifacts.length) {
      for (const file of node.contract.artifacts) { const rel = cleanRelative(file); if (rel) out.add(rel); }
      continue;
    }
    const files = [...(Array.isArray(node.contract?.files) ? node.contract.files : []), ...(Array.isArray(node.files) ? node.files : [])];
    for (const file of files) {
      const rel = cleanRelative(file);
      if (rel && DELIVERABLE_EXT.test(rel)) out.add(rel);
    }
  }
  return [...out];
}

// 该运行登记过的终态交付报告：session-artifacts 目录下每个会话一份数组，按 runId 归属。
export function registeredReports(root, runId) {
  const dir = path.join(String(root || ''), 'session-artifacts');
  let names = [];
  try { names = readdirSync(dir).filter(name => name.endsWith('.json')); } catch { return []; }
  const out = [];
  for (const name of names) {
    const list = readJson(path.join(dir, name));
    if (!Array.isArray(list)) continue;
    for (const entry of list) {
      if (!entry || typeof entry !== 'object' || entry.runId !== runId) continue;
      const rel = cleanRelative(entry.path);
      if (!rel) continue;
      out.push({ path: rel, name: String(entry.name || path.basename(rel)), size: Number(entry.size) || 0, at: entry.at || null,
        label: String(entry.label || 'DAG 终态交付报告'), source: 'dag-final-report' });
    }
  }
  return out;
}

const fileInfo = (project, rel) => {
  try {
    const abs = path.resolve(project, rel);
    const base = path.resolve(project) + path.sep;
    if (!abs.startsWith(base)) return null;
    const stat = statSync(abs);
    return stat.isFile() ? { size: stat.size } : null;
  } catch { return null; }
};

export function listArchiveArtifacts({ root, item, maxFiles = MAX_FILES } = {}) {
  if (!item || item.kind !== 'dag') return [];
  const project = String(item.project || '');
  if (!project) return [];
  const files = new Map();
  for (const entry of registeredReports(root, item.runId)) files.set(entry.path, entry);
  for (const rel of planFiles(project, item.source)) {
    if (files.has(rel)) continue;
    const info = fileInfo(project, rel);
    if (!info) continue;
    files.set(rel, { path: rel, name: path.basename(rel), size: info.size, at: null, label: '节点产物', source: 'plan-file' });
  }
  return [...files.values()].slice(0, maxFiles);
}

const assertItem = item => {
  if (!item || item.kind !== 'dag' || !item.project) throw new Error('该任务没有登记产物');
  return String(item.project);
};

export function readArchiveArtifact({ item, filePath }) {
  return readArtifact(assertItem(item), String(filePath || ''));
}

export function resolveArchiveDownload({ item, filePath }) {
  return resolveDownload(assertItem(item), String(filePath || ''));
}
