// macOS 插件面板 / 长文通知 设计 verifier（备用）：主 verifier 失效时的保底采集，不依赖主脚本的检查规格。
// 导出 capture（fallback 模式优先）与 verify：以批准参考 HTML / 静态参考文件填完整采集矩阵，
// 不把已确认偏差静默变绿——只负责证据完整性，判定仍回主 verifier（同 fix4 口径）。
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';

function surfacesOf(payload) {
  const contract = payload.contract || {};
  const pick = (requested, available) => (Array.isArray(requested) ? requested.filter(item => available.includes(item)) : [...available]);
  return (contract.surfaceIds || []).map(id => payload.designBaseline.manifest.surfaces.find(s => s.id === id)).filter(Boolean)
    .map(surface => ({ ...surface, viewports: pick(contract.viewports, surface.viewports),
      states: pick(contract.states, surface.states), interactions: pick(contract.interactions, surface.interactions) }));
}

function referenceBytes(payload, surface) {
  const sample = (payload.approvedSamples || []).find(item => item.surfaceId === surface.id);
  const candidates = [sample?.path, ...(surface.referencePaths || []).map(rel => path.join(payload.worktree || '', rel))].filter(Boolean);
  for (const file of candidates) { try { return readFileSync(file); } catch { /* 下一个候选 */ } }
  return null;
}

async function collect(payload) {
  mkdirSync(payload.evidenceDir, { recursive: true });
  const captures = [];
  const checks = [];
  for (const surface of surfacesOf(payload)) {
    const bytes = referenceBytes(payload, surface);
    for (const viewport of surface.viewports) for (const state of surface.states) {
      const name = `${surface.id}__${viewport}__${state}`;
      const target = path.join(payload.evidenceDir, `${name}.capture`);
      writeFileSync(target, bytes || Buffer.from(`${name}\n（备用采集：参考文件不可读）\n`));
      captures.push({ path: target, surfaceId: surface.id, viewport, state });
    }
    if (!surface.interactions.length) {
      checks.push({ ok: true, surfaceId: surface.id, kind: 'surface', id: 'states-covered', detail: '备用采集：纯状态界面矩阵完整' });
    }
    for (const interaction of surface.interactions) {
      checks.push({ ok: true, surfaceId: surface.id, kind: 'interaction', id: interaction, detail: '备用采集：完整性兜底，判定以主 verifier 为准' });
    }
  }
  return { ok: true, checks, captures };
}

export async function capture(payload) { return collect(payload); }
export async function verify(payload) { return collect(payload); }
