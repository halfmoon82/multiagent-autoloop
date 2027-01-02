// 总览 DAG 进度聚合：只读 <AGENT_AUTOLOOP_HOME>/dag-runs/*.json 里的根 run，
// 转成与 public/progress-view.mjs 的 buildDagView 同构的 view（kind:'dag'），并入 /api/serial-progress。
// 只在途 run 进进度区；已完结 run 由 /api/archive 收进「已归档」（2026-11-30 主人定，两端一致）。
// 白名单字段出服务端：不带运行目录路径、授权快照、远端地址等原始 run 字段；损坏文件跳过并计数。
import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { buildDagNodes, groupWaves, donutModel, dagRunSummary, segmentColor } from '../public/dag-model.mjs';
import { isTerminal, ROOT_NODE } from './dag-run.mjs';

const MAX_FILE_BYTES = 1024 * 1024;
const CACHE_TTL_MS = 1000;
const BATCH_SIZE = 16;

const text = (value, max = 300) => String(value ?? '').slice(0, max);
const httpUrl = value => (/^https?:\/\//.test(String(value || '')) ? text(value, 300) : '');
const projectBase = cwd => text(cwd, 500).trim().replace(/\/+$/, '').split('/').filter(Boolean).pop() || '未识别';

function runStatus(run, nodes) {
  if (run.status === 'blocked_unknown') return { kind: 'blocked', label: '状态未知，已阻塞' };
  if (run.status === 'cancelled' || run.status === 'abandoned') return { kind: 'pending', label: run.status === 'cancelled' ? '已取消' : '已放弃' };
  if (run.status === 'done' || (nodes.length && nodes.every(node => node.status.kind === 'done'))) return { kind: 'done', label: '已完成' };
  if (nodes.some(node => node.status.kind === 'blocked')) return { kind: 'blocked', label: '有节点阻塞' };
  return { kind: 'active', label: '进行中' };
}

export function buildDagProgressView(run) {
  const detail = { run, nodeRuns: [] };
  const raw = buildDagNodes(detail);
  const runtime = run?.publish?.nodes || {};
  const nodes = raw.map(node => {
    const saved = runtime[node.id] || {};
    const gateReason = node.state === 'gated' ? text(node.gateReason, 200).trim() : '';
    const summaryInfo = !saved.warnings && node.state !== 'waiting' && !(node.state === 'blocked' && saved.blockedReason) && !gateReason
      ? (node.contract?.output ? { kind: 'output', value: text(node.contract.output, 300 - '产出契约：'.length) } : { kind: 'empty' }) : null;
    const contractOutput = text(node.contract?.output, 300 - '产出契约：'.length);
    const blockedReason = node.state === 'blocked' ? text(saved.blockedReason, 200) : '';
    const waiting = node.state === 'waiting' && saved.waiting && typeof saved.waiting === 'object'
      ? {
          ...(typeof saved.waiting.dueAt === 'string' && saved.waiting.dueAt ? { dueAt: text(saved.waiting.dueAt, 40) } : {}),
          ...(typeof saved.waiting.reason === 'string' && saved.waiting.reason ? { reason: text(saved.waiting.reason, 200) } : {}),
          ...(saved.waiting.escalated ? { escalated: true } : {}),
        }
      : null;
    const warnings = node.warnings && typeof node.warnings === 'object' && !Array.isArray(node.warnings)
      ? Object.fromEntries(
          Object.entries(node.warnings).map(([kind, value]) => [
            text(kind, 40),
            Array.isArray(value) ? value.slice(0, 20).map(item => text(item, 120)) : text(value, 200),
          ]),
        )
      : null;
    return {
      id: text(node.id, 80), title: text(node.title, 120), state: text(node.state, 40), status: node.status,
      ...(summaryInfo ? { summaryInfo } : {}),
      ...(gateReason ? { gateReason } : {}),
      ...(contractOutput ? { contractOutput } : {}),
      ...(blockedReason ? { blockedReason } : {}),
      ...(waiting ? { waiting } : {}),
      ...(warnings ? { warnings } : {}),
      wave: node.wave, groupOrder: node.wave, group: `第 ${node.wave} 波`, dependsOn: (node.dependsOn || []).map(id => text(id, 80)),
      slot: node.slot ?? null, branch: text(node.branch, 200), prUrl: httpUrl(node.prUrl),
      summary: text(node.summary, 300), percent: Math.round(donutModel([node]).percent), color: segmentColor(node),
    };
  });
  const sum = dagRunSummary(detail, raw);
  const current = nodes.find(node => ['active', 'review'].includes(node.status.kind)) || nodes.find(node => node.status.kind !== 'done') || null;
  const groups = groupWaves(nodes).map(wave => ({ label: `第 ${wave.wave} 波`, nodes: wave.nodes.map(node => node.id) }));
  const status = runStatus(run, nodes);
  return {
    key: `dag:${text(run.runId, 120)}`, kind: 'dag', id: text(run.runId, 120), runId: text(run.runId, 120),
    project: text(run.project, 500), planId: text(run.planId, 120), title: projectBase(run.project),
    subtitle: `${text(run.planId || run.runId, 120)} · ${nodes.length} 个节点 · 第 ${sum.currentWave}/${sum.totalWaves} 波`,
    percent: donutModel(raw).percent, status, nodes, groups,
    createdAt: text(run.createdAt, 40) || null, updatedAt: text(run.updatedAt, 40) || null,
    extra: {
      current: current ? { id: current.id, title: current.title, status: current.status } : null,
      currentWave: sum.currentWave, totalWaves: sum.totalWaves, nodeCount: sum.nodeCount, doneCount: sum.doneCount,
    },
  };
}

const cache = new Map();

export function loadDagProgress({ directory, now = () => Date.now() } = {}) {
  if (!directory) return Promise.resolve({ runs: [], skipped: 0, degraded: true, reason: 'DAG 运行目录未配置' });
  const hit = cache.get(directory);
  if (hit?.pending) return hit.pending;
  if (hit && now() - hit.at < CACHE_TTL_MS) return Promise.resolve(hit.result);
  const pending = scanDagProgress(directory).then(result => {
    cache.set(directory, { at: now(), result });
    return result;
  }, error => {
    cache.delete(directory);
    throw error;
  });
  cache.set(directory, { pending });
  return pending;
}

// 目录不可读时仍返回串行链，单文件损坏只增加 skipped。
async function scanDagProgress(directory) {
  let names;
  try { names = (await readdir(directory)).filter(name => name.endsWith('.json') && !name.startsWith('.')); }
  catch {
    return { runs: [], skipped: 0, degraded: true, reason: 'DAG 运行目录缺失或不可读' };
  }
  const roots = [];
  let skipped = 0;
  for (let offset = 0; offset < names.length; offset += BATCH_SIZE) {
    const batch = await Promise.all(names.slice(offset, offset + BATCH_SIZE).map(async name => {
      try {
        const file = path.join(directory, name);
        if ((await stat(file)).size > MAX_FILE_BYTES) return null;
        const data = JSON.parse(await readFile(file, 'utf8'));
        return data && typeof data === 'object' && !Array.isArray(data) && text(data.runId).trim() ? data : null;
      } catch { return null; }
    }));
    for (const data of batch) {
      if (!data) skipped += 1;
      else if (data.nodeId === ROOT_NODE) roots.push(data);
    }
  }
  const stamp = run => Date.parse(run.updatedAt || run.createdAt || '') || 0;
  const views = roots.sort((a, b) => stamp(b) - stamp(a)).map(run => {
    try { return { run, view: buildDagProgressView(run) }; } catch { skipped += 1; return null; }
  }).filter(Boolean);
  // 2026-11-30 主人定：已完结 run 收进「已归档」（/api/archive 全量列出），不再滞留项目任务进度区——
  // 与 App 端 2026-11-25 口径一致（活跃项直接展示环，完成的收进已归档）。进度区只留在途 run。
  const active = views.filter(item => !isTerminal(item.run.status));
  return { runs: active.map(item => item.view), skipped, degraded: false };
}

// 并入 /api/serial-progress：串行链字段原样保留，只追加 dagRuns 与 dagRunsMeta；任何异常降级为仅串行链。
export async function mergeDagProgress(serial, options = {}) {
  let result;
  try { result = await loadDagProgress(options); }
  catch { result = { runs: [], skipped: 0, degraded: true, reason: 'DAG 进度读取失败' }; }
  return { ...serial, dagRuns: result.runs, dagRunsMeta: { skipped: result.skipped, degraded: result.degraded, reason: result.reason || null } };
}
