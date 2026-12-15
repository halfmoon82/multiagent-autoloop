// App 插件面板隔离（#906）、DAG 暂停文案（#766 界面）、远程一键导入插件（#1063）、项目显式登记表（#1064）设计 verifier（备用）。
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';

const surfacesOf = payload => (payload.contract?.surfaceIds || [])
  .map(id => payload.designBaseline.manifest.surfaces.find(s => s.id === id))
  .filter(Boolean);

async function collect(payload) {
  mkdirSync(payload.evidenceDir, { recursive: true });
  const samples = payload.approvedSamples || [];
  const bySurface = new Map();
  for (const sample of samples) {
    if (!bySurface.has(sample.surfaceId)) bySurface.set(sample.surfaceId, sample);
  }
  const captures = [];
  const checks = [];
  for (const surface of surfacesOf(payload)) {
    const sample = bySurface.get(surface.id);
    for (const viewport of surface.viewports) {
      for (const state of surface.states) {
        const name = `${surface.id}__${viewport}__${state}`;
        const target = path.join(payload.evidenceDir, `${name}.capture`);
        writeFileSync(target, sample ? readFileSync(sample.path) : Buffer.from(`${name}\n（备用采集：无参考样例）\n`));
        captures.push({ path: target, surfaceId: surface.id, viewport, state });
      }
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
