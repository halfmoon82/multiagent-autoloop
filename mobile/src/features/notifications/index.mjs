// 系统通知与锁屏直复（Spec §7）统一出口：纯逻辑，供 src/notifier.mjs 事件分发与移动端打包器共用。
export * from './contract.mjs';
export * from './reply.mjs';
export * from './bridge.mjs';

// ---- 整条链完成（chain-done）：主人可读完成报告，复用同一去重/分发，不占角标 ----
import { NOTIFICATION_KINDS, notificationKey, clean, projectLabel } from './contract.mjs';

export const CHAIN_DONE_KIND = 'chain-done';
export const CHAIN_DONE_EVENT_TYPE = 'dag.chain.complete';

export function isChainDoneEvent(event) {
  return !!event && typeof event === 'object' && !Array.isArray(event)
    && String(event.type ?? '').trim() === CHAIN_DONE_EVENT_TYPE;
}

const list = value => (Array.isArray(value) ? value.filter(item => item && typeof item === 'object') : []);
const known = value => clean(value) || '未知';

// 报告只取白名单字段；缺失一律如实写「未知/无产物/费用未上报」，不编造。
export function formatCompletionReport(event = {}) {
  const src = event && typeof event === 'object' ? event : {};
  const nodes = list(src.nodes);
  const artifacts = list(src.artifacts);
  const rework = list(src.rework);
  const lines = [`计划：${known(src.planName ?? src.planId)}（run ${known(src.runId)}）`];
  lines.push('节点与 PR：');
  if (nodes.length) for (const n of nodes) lines.push(`- ${known(n.nodeId)} · PR ${known(n.prUrl)} · 测试 ${known(n.tests)}`);
  else lines.push('- 未知');
  lines.push('产物：');
  if (artifacts.length) for (const a of artifacts) lines.push(`- ${known(a.path)} · sha256 ${known(a.sha256)}`);
  else lines.push('- 无产物');
  lines.push('失败与返工：');
  if (rework.length) for (const r of rework) lines.push(`- ${known(r.nodeId)}：${known(r.note)}`);
  else lines.push('- 无');
  lines.push(`费用：${src.cost == null || src.cost === '' ? '费用未上报' : clean(src.cost)}`);
  return lines.join('\n');
}

export function buildChainDoneNotification(event) {
  if (!isChainDoneEvent(event)) return null;
  const runId = String(event.runId ?? '').trim() || null;
  const project = projectLabel(event.project ?? event.cwd);
  const plan = known(event.planName ?? event.planId);
  const report = formatCompletionReport(event);
  const summary = `整条链已完成：${plan}`;
  return {
    kind: CHAIN_DONE_KIND,
    id: `chain-done:${runId}`,
    key: notificationKey(CHAIN_DONE_KIND, runId, String(event.completedAt ?? event.id ?? '').trim()),
    title: 'Autoloop 整条链已完成',
    body: `${plan} · 项目 ${project}`,
    project, runId, summary, report,
    detail: report,
    lockScreen: { project, summary, detail: report },
    click: { page: 'node-delivery', runId },
    reply: null,
    badgeKey: null,
  };
}
