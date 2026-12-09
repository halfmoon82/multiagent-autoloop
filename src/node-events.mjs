// 节点完成事件来源（无模型、只读）：只在节点真正完成（review 通过、PR 合并，控制器 state='accepted'）时产出事件。
// 依据是根 run（nodeId=__root__）的 prs[] 里 state='merged' 的条目：控制器在 markPrMerged 之后才把节点置为 accepted。
// 子 run 的 done 回执只代表某一轮 dev/review 交付，重试、换打法、被取代的 PR 都会产生，不能当作节点完成。
// 转成通知契约要求的事件形状（type=dag.node.advance），供 CardNotifier.fetchNodeEvents 使用。
// 目录里有数百个 run 文件，按 mtime 缓存解析结果，轮询时只重新读有变化的文件。
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { ROOT_NODE } from './dag-run.mjs';

const text = value => String(value ?? '').trim();

export function nodeDoneEventsFromRoot(root) {
  if (!root || typeof root !== 'object' || Array.isArray(root)) return [];
  if (root.nodeId !== ROOT_NODE) return [];
  const runId = text(root.runId);
  if (!runId) return [];
  // 整链完成（#446）：根 run 进入 done 即产出 dag.chain.complete 事件——事件生产者由控制器状态派生，
  // 不再依赖调度会话按提示词手工投递（此前生产里没有任何代码发出该类型事件）。
  const chainDone = text(root.status) === 'done' ? [{
    type: 'dag.chain.complete',
    id: `dag.chain.complete:${runId}`,
    runId,
    planId: text(root.planId) || null,
    project: root.project ?? null,
    summary: `整条链已完成：${text(root.planId) || runId}`,
    detail: { nodes: (Array.isArray(root.nodes) ? root.nodes : []).filter(node => node?.state === 'accepted').length, prs: (Array.isArray(root.prs) ? root.prs : []).filter(pr => pr?.state === 'merged').length },
    completedAt: text(root.finishedAt) || text(root.updatedAt) || null,
    at: text(root.finishedAt) || text(root.updatedAt) || null,
  }] : [];
  if (!Array.isArray(root.prs)) return chainDone;
  const titles = new Map((Array.isArray(root.nodes) ? root.nodes : []).map(node => [text(node?.id), text(node?.title)]));
  const events = [];
  for (const pr of root.prs) {
    if (!pr || typeof pr !== 'object' || pr.state !== 'merged') continue;
    const nodeId = text(pr.nodeId);
    const prUrl = text(pr.prUrl);
    if (!nodeId || !prUrl) continue;
    const advanceId = `${runId}:${nodeId}:accepted:${text(pr.mergeCommit) || prUrl}`;
    const title = titles.get(nodeId);
    events.push({
      type: 'dag.node.advance',
      id: advanceId,
      advanceId,
      runId,
      nodeId,
      project: root.project ?? null,
      outcome: 'done',
      summary: title ? `节点 ${nodeId} 已完成：${title}` : `节点 ${nodeId} 已完成`,
      detail: { prUrl, commit: text(pr.mergeCommit) },
      at: pr.mergedAt ?? null,
    });
  }
  return [...events, ...chainDone];
}

export function createNodeEventSource({ directory } = {}) {
  const cache = new Map(); // file -> { mtimeMs, events }
  return async function fetchNodeEvents() {
    let names;
    try { names = readdirSync(directory).filter(name => name.endsWith('.json')); }
    catch { return []; }
    const live = new Set(names);
    for (const name of cache.keys()) if (!live.has(name)) cache.delete(name);
    const events = [];
    for (const name of names) {
      const file = path.join(directory, name);
      let mtimeMs;
      try { mtimeMs = statSync(file).mtimeMs; } catch { continue; }
      let entry = cache.get(name);
      if (!entry || entry.mtimeMs !== mtimeMs) {
        let found = [];
        try { found = nodeDoneEventsFromRoot(JSON.parse(readFileSync(file, 'utf8'))); } catch { /* 写入中或损坏的文件跳过，下轮重试 */ }
        entry = { mtimeMs, events: found };
        cache.set(name, entry);
      }
      events.push(...entry.events);
    }
    return events;
  };
}
