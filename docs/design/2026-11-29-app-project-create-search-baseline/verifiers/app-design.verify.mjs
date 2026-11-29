// App「新建项目 + 会话搜索 + 回前台刷新修复」设计 verifier（主）。导出：smoke、verify。
// 口径：①App 会话页「＋」入口新建项目（本地 + GitHub 私有远端，复用 POST /api/projects）；
// ②App 会话搜索对齐网页口径（进行中/已归档分组、命中来源、归档只读视图）；
// 实现核对为静态判定：interaction 要求在写范围内出现约定标记（any 任一命中）。
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';

const MARKERS = {
  'open-create-entry': { file: 'mobile/app/www/pages/sessions.mjs', any: ['新建项目', 'new-project', 'project-create'] },
  'path-preview': { file: 'mobile/app/www/pages/sessions.mjs', any: ['Projects', 'pathPreview', '将创建', 'previewPath', '本地：'] },
  'submit-create': { file: 'src/project-create.mjs', any: ['createProject', '初始提交', 'initial'] },
  'remote-repo-link': { file: 'src/project-create.mjs', any: ['gh repo create', 'remote add', 'origin', 'push'] },
  'keyword-search': { file: 'mobile/app/www/pages/sessions.mjs', any: ['searchQuery', 'sessionQuery', '搜索', 'keyword'] },
  'grouped-active-archived': { file: 'mobile/app/www/pages/sessions.mjs', any: ['已归档', '进行中', 'archived'] },
  'open-archived-result': { file: 'mobile/app/www/pages/sessions.mjs', any: ['archived', '只读', '归档'] },
  'resume-refresh': { file: 'mobile/app/www/pages/sessions.mjs', any: ['visibilitychange', 'resume', 'refresh', 'poll'] },
  // 2026-11-29 调度修复：初版漏配 cold-start-load 标记，verify() 对无标记交互恒 false，检查必然失败（验证器缺陷，非实现缺陷）。
  // 标记词对照 PR #407 head（8b008a7）实测命中，基线 commit 69adcb9 不命中。
  'cold-start-load': { file: 'mobile/app/www/shell.mjs', any: ['createStartupTimeline', '启动计时线'] },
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
