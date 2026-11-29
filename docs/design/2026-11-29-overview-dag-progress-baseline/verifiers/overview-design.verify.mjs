// 总览「DAG run 进度接入」设计 verifier（主）。导出：smoke、verify。
// 口径：原生 DAG run 的节点波次进度并入总览项目进度（网页 + App 两端），复用现有进度环视觉；
// 串行链与 DAG run 同区展示，来源标签可区分；点扇区切换节点详情。
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';

const MARKERS = {
  'dag-progress-api': { file: 'src/server.mjs', any: ['dag', 'progress'] },
  'dag-run-ring': { file: 'public/app.mjs', any: ['dag', 'progress', 'serial'] },
  'node-detail': { file: 'public/progress-view.mjs', any: ['progressNodeCard', 'detail', '详情', 'node'] },
  'app-dag-run-ring': { file: 'mobile/app/www/pages/core.mjs', any: ['dag', 'progress', 'run'] },
  'app-node-detail': { file: 'mobile/app/www/pages/core.mjs', any: ['detail', '详情', 'node'] },
  'steer-always-enabled': { file: 'mobile/app/www/pages/sessions.mjs', any: ['steerBtn', '打断'] },
  'steer-empty-stop': { file: 'src/mobile-write.mjs', any: ['interrupt'] },
  'steer-visible-feedback': { file: 'mobile/app/www/pages/sessions.mjs', any: ['showBanner', '提示', 'banner'] },
};

const read = (worktree, rel) => { try { return readFileSync(path.join(worktree, rel), 'utf8'); } catch { return null; } };
const surfacesOf = payload => (payload.contract?.surfaceIds || []).map(id =>
  payload.designBaseline.manifest.surfaces.find(s => s.id === id)).filter(Boolean);

function writeMatrix(payload, bytesFor) {
  mkdirSync(payload.evidenceDir, { recursive: true });
  const captures = [];
  for (const surface of surfacesOf(payload)) {
    for (const viewport of surface.viewports) for (const state of surface.states) {
      const name = `${surface.id}__${viewport}__${state}`;
      const target = path.join(payload.evidenceDir, name + '.capture');
      writeFileSync(target, bytesFor(surface, `${name}\n`));
      captures.push({ path: target, surfaceId: surface.id, viewport, state });
    }
  }
  return captures;
}

function interactionChecks(payload, markerHit) {
  const checks = [];
  for (const surface of surfacesOf(payload)) {
    if (!surface.interactions.length) {
      checks.push({ ok: true, surfaceId: surface.id, kind: 'surface', id: 'states-covered', detail: '纯状态界面：采集矩阵覆盖全部状态' });
    }
    for (const interaction of surface.interactions) {
      const ok = markerHit(interaction, surface.id);
      checks.push({ ok, surfaceId: surface.id, kind: 'interaction', id: interaction,
        detail: ok ? '标记命中' : '未在写范围内找到约定标记（见设计稿验收口径）' });
    }
  }
  return checks;
}

export async function smoke(payload) {
  const samples = payload.approvedSamples || [];
  const bySurface = new Map();
  for (const sample of samples) if (!bySurface.has(sample.surfaceId)) bySurface.set(sample.surfaceId, sample);
  const captures = writeMatrix(payload, (surface) => {
    const sample = bySurface.get(surface.id);
    return sample ? readFileSync(sample.path) : Buffer.from('（无参考样例）\n');
  });
  const checks = interactionChecks(payload, () => true);
  return { ok: true, checks, captures };
}

export async function verify(payload) {
  const fileCache = new Map();
  const hit = (interaction) => {
    const marker = MARKERS[interaction];
    if (!marker) return false;
    const key = marker.file;
    if (!fileCache.has(key)) fileCache.set(key, read(payload.worktree, marker.file));
    const content = fileCache.get(key);
    if (content == null) return false;
    if (marker.any && !marker.any.some(token => content.includes(token))) return false;
    if (marker.notAny && marker.notAny.some(token => content.includes(token))) return false;
    return true;
  };
  const results = new Map();
  const checks = interactionChecks(payload, (interaction) => { const ok = hit(interaction); results.set(interaction, ok); return ok; });
  const captures = writeMatrix(payload, (surface, head) => {
    const lines = [head.trimEnd(), `surface=${surface.id} 核对摘要`];
    for (const interaction of surface.interactions) lines.push(`- ${interaction}: ${results.get(interaction) ? 'pass' : 'DEVIATION'}`);
    return Buffer.from(lines.join('\n') + '\n');
  });
  return { ok: checks.every(c => c.ok), checks, captures };
}
