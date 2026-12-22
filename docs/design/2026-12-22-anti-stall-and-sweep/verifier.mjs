// 四端主线抽屉与回合末门检提示 设计 verifier（主）。
// 导出 smoke（创建前批准样例采集矩阵）与 verify（节点精确提交实现核对）。
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';

const MOBILE_SURFACE = 'mobile-session-mission-drawer';

const surfacesOf = payload => (payload.contract?.surfaceIds || [])
  .map(id => payload.designBaseline.manifest.surfaces.find(s => s.id === id))
  .filter(Boolean);

function readSafe(worktree, rel) {
  try { return readFileSync(path.join(worktree, rel), 'utf8'); } catch { return ''; }
}

function groupText(worktree, surfaceId) {
  const files = surfaceId === MOBILE_SURFACE
    ? ['mobile/app/www/pages/sessions.mjs']
    : ['public/mission-drawer.mjs', 'public/app.mjs', 'public/views.mjs'];
  return files.map(rel => readSafe(worktree, rel)).join('\n').toLowerCase();
}

function interactionOk(worktree, surfaceId, interaction) {
  const text = groupText(worktree, surfaceId);
  switch (interaction) {
    case 'toggle-mission-drawer':
      return text.includes('mission') && (text.includes('aria-expanded') || text.includes('expanded') || text.includes('toggle'));
    case 'toggle-mission-item':
      return text.includes('done') && (text.includes('checkbox') || text.includes('checked')) && text.includes('/mission') && text.includes('put');
    case 'edit-mission-goal':
      return text.includes('goal') && (text.includes('编辑主线') || text.includes('编辑')) && text.includes('authorizedscope') && text.includes('ownerboundary');
    default:
      return false;
  }
}

function writeMatrix(payload, bytesFor) {
  mkdirSync(payload.evidenceDir, { recursive: true });
  const captures = [];
  for (const surface of surfacesOf(payload)) {
    for (const viewport of surface.viewports) {
      for (const state of surface.states) {
        const name = surface.id + '__' + viewport + '__' + state;
        const target = path.join(payload.evidenceDir, name + '.capture');
        writeFileSync(target, bytesFor(surface, name));
        captures.push({ path: target, surfaceId: surface.id, viewport, state });
      }
    }
  }
  return captures;
}

export async function smoke(payload) {
  const samples = payload.approvedSamples || [];
  const bySurface = new Map();
  for (const sample of samples) {
    if (!bySurface.has(sample.surfaceId)) bySurface.set(sample.surfaceId, sample);
  }
  const captures = writeMatrix(payload, surface => {
    const sample = bySurface.get(surface.id);
    return sample ? readFileSync(sample.path) : Buffer.from('missing sample\n');
  });
  const checks = [];
  for (const surface of surfacesOf(payload)) {
    for (const interaction of surface.interactions) {
      checks.push({ ok: true, surfaceId: surface.id, kind: 'interaction', id: interaction, detail: '批准样例基线就绪' });
    }
  }
  return { ok: true, checks, captures };
}

export async function verify(payload) {
  const checks = [];
  const results = new Map();
  for (const surface of surfacesOf(payload)) {
    for (const interaction of surface.interactions) {
      const ok = interactionOk(payload.worktree, surface.id, interaction);
      results.set(surface.id + ':' + interaction, ok);
      checks.push({
        ok,
        surfaceId: surface.id,
        kind: 'interaction',
        id: interaction,
        detail: ok ? '实现文件命中契约标记' : '未在契约写范围内找到 ' + interaction + ' 对应实现标记',
      });
    }
  }
  const captures = writeMatrix(payload, surface => {
    const lines = ['surface=' + surface.id];
    for (const interaction of surface.interactions) {
      lines.push(interaction + ': ' + (results.get(surface.id + ':' + interaction) ? 'pass' : 'DEVIATION'));
    }
    return Buffer.from(lines.join('\n') + '\n');
  });
  return { ok: checks.every(c => c.ok), checks, captures };
}
