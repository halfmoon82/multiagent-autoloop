// 节点完成事件来源（无模型、只读）：从 dag-runs/*.json 取「节点回执已应用且 outcome=done」的 run，
// 转成通知契约要求的事件形状（type=dag.node.advance），供 CardNotifier.fetchNodeEvents 使用。
// Hub /v1/state 不返回 nodeEvents，所以这里是节点完成通知唯一的生产数据源。
// 目录里有数百个 run 文件，按 mtime 缓存解析结果，轮询时只重新读有变化的文件。
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { ROOT_NODE } from './dag-run.mjs';

export function nodeDoneEventFromRun(run) {
  if (!run || typeof run !== 'object' || Array.isArray(run)) return null;
  if (!run.nodeId || run.nodeId === ROOT_NODE) return null;
  const applied = run.appliedAdvance;
  const result = applied && typeof applied === 'object' ? applied.result : null;
  if (!result || result.outcome !== 'done') return null;
  const advanceId = String(applied.advanceId ?? '').trim();
  if (!advanceId) return null;
  const detail = result.detail && typeof result.detail === 'object' && !Array.isArray(result.detail) ? result.detail : {};
  const role = String(run.role ?? '').trim();
  return {
    type: 'dag.node.advance',
    id: advanceId,
    advanceId,
    runId: String(run.runId ?? '').trim(),
    nodeId: String(run.nodeId),
    role,
    project: run.project ?? null,
    outcome: 'done',
    summary: `节点 ${run.nodeId}${role ? `（${role}）` : ''} 已完成`,
    detail,
    at: result.receivedAt ?? run.updatedAt ?? null,
  };
}

export function createNodeEventSource({ directory } = {}) {
  const cache = new Map(); // file -> { mtimeMs, event }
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
        let event = null;
        try { event = nodeDoneEventFromRun(JSON.parse(readFileSync(file, 'utf8'))); } catch { /* 写入中或损坏的文件跳过，下轮重试 */ }
        entry = { mtimeMs, event };
        cache.set(name, entry);
      }
      if (entry.event) events.push(entry.event);
    }
    return events;
  };
}
