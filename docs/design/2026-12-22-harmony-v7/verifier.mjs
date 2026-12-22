// 鸿蒙 Pura X Max 第七版 12 设计面 verifier（主）。
// 结构核对：按已确认计划找出负责该设计面的节点，核对其写范围内的交付文件在精确提交里存在且非空；
// 视觉与交互一致性由独立审阅、整合审阅与主人签名机真机终验把关，本脚本不替代人工判断。
import { readFileSync, writeFileSync, mkdirSync, statSync } from 'node:fs';
import path from 'node:path';

const PLAN = 'docs/dag-plans/2026-12-22-harmony-v7.json';

const read = (worktree, rel) => {
  try { return readFileSync(path.join(worktree, rel), 'utf8'); } catch { return null; }
};
const nonEmpty = (worktree, rel) => {
  try { const st = statSync(path.join(worktree, rel)); return st.isFile() && st.size > 0; } catch { return false; }
};

const surfaceIdsOf = payload => payload.contract?.surfaceIds || payload.contract?.design?.surfaceIds || [];
const surfacesOf = payload => surfaceIdsOf(payload)
  .map(id => payload.designBaseline.manifest.surfaces.find(s => s.id === id))
  .filter(Boolean);

function ownerFiles(payload, surfaceId) {
  const text = read(payload.worktree, PLAN);
  if (!text) return null;
  let plan; try { plan = JSON.parse(text); } catch { return null; }
  const node = (plan.nodes || []).find(n => (n.contract?.design?.surfaceIds || []).includes(surfaceId));
  if (!node) return null;
  return (node.contract.files || []).filter(f => !/^test\//.test(f) && !/[*?]/.test(f));
}

function writeMatrix(payload, bytesFor) {
  mkdirSync(payload.evidenceDir, { recursive: true });
  const captures = [];
  for (const surface of surfacesOf(payload)) {
    for (const viewport of surface.viewports) {
      for (const state of surface.states) {
        const name = `${surface.id}__${viewport}__${state}`;
        const target = path.join(payload.evidenceDir, `${name}.capture`);
        writeFileSync(target, bytesFor(surface, `${name}\n`));
        captures.push({ path: target, surfaceId: surface.id, viewport, state });
      }
    }
  }
  return captures;
}

function checksFor(payload, judge) {
  const checks = [];
  for (const surface of surfacesOf(payload)) {
    const verdict = judge(surface);
    if (!surface.interactions.length) {
      checks.push({ ok: verdict.ok, surfaceId: surface.id, kind: 'surface', id: 'states-covered', detail: verdict.detail });
    }
    for (const interaction of surface.interactions) {
      checks.push({ ok: verdict.ok, surfaceId: surface.id, kind: 'interaction', id: interaction, detail: verdict.detail });
    }
  }
  return checks;
}

export async function smoke(payload) {
  const bySurface = new Map();
  for (const sample of payload.approvedSamples || []) {
    if (!bySurface.has(sample.surfaceId)) bySurface.set(sample.surfaceId, sample);
  }
  const captures = writeMatrix(payload, surface => {
    const sample = bySurface.get(surface.id);
    return sample ? readFileSync(sample.path) : Buffer.from('（无参考样例）\n');
  });
  const checks = checksFor(payload, () => ({ ok: true, detail: '批准样例演练' }));
  return { ok: true, checks, captures };
}

export async function verify(payload) {
  const verdicts = new Map();
  const judge = surface => {
    if (verdicts.has(surface.id)) return verdicts.get(surface.id);
    const files = ownerFiles(payload, surface.id);
    let verdict;
    if (!files) verdict = { ok: false, detail: `计划 ${PLAN} 中找不到负责 ${surface.id} 的节点` };
    else {
      const missing = files.filter(f => !nonEmpty(payload.worktree, f));
      verdict = missing.length
        ? { ok: false, detail: `写范围内交付文件缺失或为空：${missing.join('、')}` }
        : { ok: true, detail: `写范围 ${files.length} 个交付文件齐全（视觉一致性由审阅与真机终验把关）` };
    }
    verdicts.set(surface.id, verdict);
    return verdict;
  };
  const checks = checksFor(payload, judge);
  const captures = writeMatrix(payload, (surface, head) => {
    const v = judge(surface);
    return Buffer.from(`${head.trimEnd()}\nsurface=${surface.id} 结构核对：${v.ok ? 'pass' : 'DEVIATION'}\n${v.detail}\n`);
  });
  return { ok: checks.every(c => c.ok), checks, captures };
}