// 节点完成事件来源（无模型、只读）：只在节点真正完成（review 通过、PR 合并，控制器 state='accepted'）时产出事件。
// 依据是根 run（nodeId=__root__）的 prs[] 里 state='merged' 的条目：控制器在 markPrMerged 之后才把节点置为 accepted。
// 子 run 的 done 回执只代表某一轮 dev/review 交付，重试、换打法、被取代的 PR 都会产生，不能当作节点完成。
// 转成通知契约要求的事件形状（type=dag.node.advance），供 CardNotifier.fetchNodeEvents 使用。
// 目录里有数百个 run 文件，按 mtime 缓存解析结果，轮询时只重新读有变化的文件。
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { ROOT_NODE, isTerminal } from './dag-run.mjs';

const text = value => String(value ?? '').trim();
export const TERMINAL_STATUS_LABELS = Object.freeze({
  done: '已完成',
  cancelled: '已取消',
  abandoned: '已终止',
  blocked_unknown: '阻塞待处理',
});

function buildTerminalReportPayload(root) {
  const runId = text(root.runId);
  const planId = text(root.planId) || null;
  const fr = root.publish?.finalReport && typeof root.publish.finalReport === 'object' && root.publish.finalReport.runId === runId
    ? root.publish.finalReport
    : null;
  const prs = Array.isArray(root.prs) ? root.prs : [];
  const pubNodes = root.publish?.nodes && typeof root.publish.nodes === 'object' ? root.publish.nodes : {};
  const nodes = Array.isArray(fr?.nodes) && fr.nodes.length
    ? fr.nodes.map(node => ({
      nodeId: text(node.nodeId || node.id),
      title: text(node.title) || text(node.nodeId || node.id),
      state: text(node.state) || 'unknown',
      prUrl: text(node.prUrl) || null,
      reviewSha: text(node.reviewSha) || null,
      tests: text(node.tests) || '未记录',
    }))
    : (Array.isArray(root.nodes) ? root.nodes : [])
      .filter(node => node && text(node.id) !== ROOT_NODE)
      .map(node => {
        const nodeId = text(node.id);
        const pr = prs.find(item => item && text(item.nodeId) === nodeId && item.state === 'merged')
          || prs.find(item => item && text(item.nodeId) === nodeId)
          || null;
        const pub = pubNodes[nodeId] || {};
        return {
          nodeId,
          title: text(node.title) || nodeId,
          state: text(pub.state || node.state) || (pr?.state === 'merged' ? 'accepted' : 'unknown'),
          prUrl: text(pr?.prUrl) || null,
          reviewSha: text(pr?.mergeCommit) || null,
          tests: text(pub.verifyResult?.summary) || '未记录',
        };
      });
  const artifacts = [];
  if (text(fr?.reportPath)) {
    artifacts.push({
      path: text(fr.reportPath),
      sha256: text(fr.reportSha256) || null,
      label: 'DAG 终态交付报告',
    });
  }
  for (const item of Array.isArray(fr?.deliverables) ? fr.deliverables : []) {
    if (!item || !text(item.path)) continue;
    artifacts.push({
      path: text(item.path),
      sha256: text(item.sha256) || null,
      purpose: text(item.purpose) || '约定交付物',
      status: text(item.status) || null,
    });
  }
  const rework = Array.isArray(fr?.rework) && fr.rework.length
    ? fr.rework
    : (Array.isArray(root.publish?.approachChanges) ? root.publish.approachChanges : []).map(change => ({
      nodeId: text(change?.nodeId) || ROOT_NODE,
      note: [text(change?.reason), text(change?.action), text(change?.result)].filter(Boolean).join(' → ') || '触发换打法',
    }));
  const completedAt = text(root.finishedAt) || text(fr?.finishedAt) || text(root.updatedAt) || null;
  const sessionId = text(fr?.sessionId || root.publish?.authorizationBasis?.sessionId) || null;
  const status = text(root.status);
  return {
    runId,
    planId,
    planName: text(fr?.planTitle || root.planTitle) || planId || runId,
    project: root.project ?? null,
    status,
    statusLabel: TERMINAL_STATUS_LABELS[status] || status,
    startedAt: text(fr?.startedAt || root.createdAt) || null,
    finishedAt: completedAt,
    completedAt,
    reportPath: text(fr?.reportPath) || null,
    reportSha256: text(fr?.reportSha256) || null,
    sessionId,
    nodes,
    artifacts,
    rework,
    selfHealActions: Array.isArray(fr?.selfHealActions) ? fr.selfHealActions : [],
    incompleteNodes: Array.isArray(fr?.incompleteNodes) ? fr.incompleteNodes : nodes.filter(node => node.state !== 'accepted'),
    failureReason: text(fr?.failureReason || root.cancelReason) || null,
    cost: fr?.cost ?? null,
    usageText: text(fr?.usageText) || null,
    delivered: Boolean(fr?.reportWritten && fr?.artifactsRegistered && fr?.messageDelivered),
  };
}

// 所有真实终态（done / cancelled / abandoned / blocked_unknown）的只读终态报告事件投影。
export function terminalReportEventFromRoot(root) {
  if (!root || typeof root !== 'object' || Array.isArray(root)) return null;
  if (root.nodeId !== ROOT_NODE) return null;
  const runId = text(root.runId);
  if (!runId || !isTerminal(text(root.status))) return null;
  const payload = buildTerminalReportPayload(root);
  return {
    type: 'dag.final.report',
    id: `dag.final.report:${runId}`,
    ...payload,
    summary: `任务链已收口（${payload.statusLabel}）：${payload.planId || runId}`,
    at: payload.completedAt,
  };
}

export function nodeDoneEventsFromRoot(root) {
  if (!root || typeof root !== 'object' || Array.isArray(root)) return [];
  if (root.nodeId !== ROOT_NODE) return [];
  const runId = text(root.runId);
  if (!runId) return [];
  // 整链完成（#446 / #864）：根 run 进入 done 即产出 dag.chain.complete 事件——由控制器状态与终态报告派生，
  // 携带完整节点/PR/产物 .sha256/自愈返工/费用要素；completedAt 优先取冻结终态时间，避免补写报告元信息触发重复通知。
  const chainDone = text(root.status) === 'done' ? (() => {
    const payload = buildTerminalReportPayload(root);
    return [{
      type: 'dag.chain.complete',
      id: `dag.chain.complete:${runId}`,
      runId,
      planId: payload.planId,
      planName: payload.planName,
      project: payload.project,
      summary: `整条链已完成：${payload.planId || runId}`,
      reportPath: payload.reportPath,
      reportSha256: payload.reportSha256,
      sessionId: payload.sessionId,
      nodes: payload.nodes,
      artifacts: payload.artifacts,
      rework: payload.rework,
      selfHealActions: payload.selfHealActions,
      cost: payload.cost,
      detail: {
        nodes: (Array.isArray(root.nodes) ? root.nodes : []).filter(node => node?.state === 'accepted' || root.publish?.nodes?.[node?.id]?.state === 'accepted').length,
        prs: (Array.isArray(root.prs) ? root.prs : []).filter(pr => pr?.state === 'merged').length,
        ...(payload.reportPath ? { reportPath: payload.reportPath, reportSha256: payload.reportSha256 } : {}),
        ...(payload.sessionId ? { sessionId: payload.sessionId } : {}),
      },
      completedAt: payload.completedAt,
      at: payload.completedAt,
    }];
  })() : [];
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
